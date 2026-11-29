/**
 * Planning Studio — Validità per corsa + eccezioni date.
 *
 * Endpoints:
 *   PATCH  /projects/:id/trips/:tripId        (campi validità + base)
 *   GET    /projects/:id/trips/:tripId/exceptions
 *   POST   /projects/:id/trips/:tripId/exceptions
 *   DELETE /projects/:id/trips/:tripId/exceptions/:date
 *   POST   /projects/:id/trips/:tripId/shift  (trasla tutti gli orari di ±N minuti — orario grafico)
 *   POST   /projects/:id/trips/batch-create   (crea N corse con stop_times — cadenzamento orario grafico)
 *
 * exception_type (semantica GTFS-like):
 *   1 = aggiunta (corsa attiva quel giorno anche se calendar non lo prevede)
 *   2 = soppressione (corsa NON attiva quel giorno anche se calendar lo prevede)
 */
import type { Request, Response } from "express";
import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { lunghezzePercorsi, corseConKm, corseConPeriodoDiUnGiorno, togliPeriodoDiUnGiorno } from "./km-programmati";
import { gestoreDellaLinea, raggruppaPerGestore } from "./gestori";
import { gestoriDalDatabase } from "./gestori-store";
import { withVia } from "./agent-context";
import { conContesto } from "@workspace/db/contesto";
import { corseDallaTabella, riepilogoTabella, hms, type RigaTabella, type FermataDelPercorso, type PercorsoDelProgetto, type OrarioModello } from "./orario-da-tabella";
import { erroreLeggibile } from "../middlewares/errori-interni";
import { getLatestFeedId } from "../routes/gtfs-helpers";
import { leggiParametri, calcolaAcquisizione, scriviAcquisizione, MAX_CORSE_AMBITO } from "./percorrenze-acquisizione-db";

const router: IRouter = Router();

const UUID_RE = /^[0-9a-f-]{36}$/i;

// Chiavi jsonb scrivibili via attributesMerge: solo flag business noti, tipizzati.
// Evita che un client inietti chiavi arbitrarie (o sovrascriva flag interpretati
// dal sistema con tipi sbagliati) nel campo attributes della corsa.
function sanitizeAttrMerge(input: any): Record<string, any> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out: Record<string, any> = {};
  if ("prototype" in input) out.prototype = !!input.prototype;
  // prototypeReady: il prototipo ha orari reali inseriti a mano → "Corsa MADRE",
  // lo step successivo in attesa di essere moltiplicato a cadenza.
  if ("prototypeReady" in input) out.prototypeReady = !!input.prototypeReady;
  if ("onDemand" in input) out.onDemand = !!input.onDemand;
  // flexMin: tolleranza di spostamento della corsa per il cervello
  // Pianificazione<->TM<->TG — minuti (0..30) che l'ottimizzatore integrato
  // può usare per proporre traslazioni. 0 = corsa inchiodata (default).
  if ("flexMin" in input) {
    const v = Math.round(Number(input.flexMin));
    out.flexMin = Number.isFinite(v) ? Math.max(0, Math.min(30, v)) : 0;
  }
  if ("weekdays" in input && Array.isArray(input.weekdays) && input.weekdays.length === 7) {
    out.weekdays = input.weekdays.map((x: any) => x !== false);
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function loadProject(projectId: string, userId: string, needWrite: boolean): Promise<any | null> {
  const r = await db.execute(sql`
    SELECT p.*,
           CASE WHEN p.owner_user_id = ${userId}::uuid THEN 'owner'
                ELSE pm.role END AS my_role
      FROM ps_projects p
      LEFT JOIN ps_project_members pm
             ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.id = ${projectId}::uuid
       AND (
         p.owner_user_id = ${userId}::uuid
         OR pm.user_id IS NOT NULL
         OR (p.materialized_feed_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM gtfs_feeds gf
                          WHERE gf.id = p.materialized_feed_id AND gf.is_active = true))
       )
     LIMIT 1
  `);
  const row: any = (r as any).rows?.[0] ?? null;
  if (!row) return null;
  if (needWrite && row.my_role !== "owner" && row.my_role !== "editor") return null;
  return row;
}

function getUserId(req: Request): string | null {
  return (req as any).session?.userId ?? (req as any).user?.id ?? null;
}

async function logActivity(
  projectId: string, userId: string, action: string,
  targetType: string | null, targetId: string | null, payload: Record<string, any> = {},
): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO ps_project_activity_log (project_id, user_id, action, target_type, target_id, payload)
      VALUES (${projectId}::uuid, ${userId}::uuid, ${action}, ${targetType}, ${targetId}, ${JSON.stringify(withVia(payload))}::jsonb)
    `);
  } catch (e: any) {
    console.warn("[ps-trips-ext] activity log error:", e?.message || e);
  }
}

/* ─── Contatore km del progetto (badge toolbar Planner Studio) ───
 * km totali = Σ per corsa della lunghezza del SUO percorso, una volta (vetture·km
 * di un giro di tutte le corse). La lunghezza è quella di lib/km-programmati.ts
 * (PR 3.5): dalla geometria, calcolata dal server. */

router.get("/planning-studio/projects/:id/trips-count", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, false);
  if (!proj) { res.status(403).json({ error: "no access" }); return; }
  const r = await db.execute(sql`
    SELECT t.variant_id, COALESCE(t.is_active, true) AS attiva,
           COALESCE((t.attributes->>'prototype')::boolean, false) AS proto
      FROM ps_trips t
     WHERE t.project_id = ${req.params.id}::uuid
  `);
  const lunghezze = await lunghezzePercorsi(req.params.id);
  let total = 0, active = 0, prototypes = 0, kmM = 0, kmMActive = 0;
  for (const t of ((r as any).rows ?? []) as any[]) {
    if (t.proto) { prototypes++; continue; } // corse ZERO: non generano km
    const m = lunghezze.get(t.variant_id) ?? 0;
    total++; kmM += m;
    if (t.attiva) { active++; kmMActive += m; }
  }
  res.json({
    count: total,
    active,
    prototypes,
    km: Math.round((kmM / 1000) * 10) / 10,
    kmActive: Math.round((kmMActive / 1000) * 10) / 10,
  });
});

/* ─── KM ANNUI per LINEA e per CATEGORIA di validità (stampa elenco corse) ───
 * Per ogni giorno classificato dal CALENDARIO AZIENDALE (categoria per data)
 * conta i km delle corse che circolano quel giorno e li attribuisce alla
 * categoria del giorno. Dalla PR 3.5 la circolazione è quella vera
 * (lib/km-programmati.ts, la stessa del GTFS in esercizio e delle UDP): con la
 * matrice di validità contano anche eccezioni e periodo della corsa, che prima
 * si ignoravano. La risposta dice quante corse hanno un periodo di un giorno
 * solo (succede con alcuni GTFS importati).
 * ──────────────────────────────────────────────────────────────────────── */
router.get("/planning-studio/projects/:id/corse-km", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const projId = String(req.params.id);
  const proj = await loadProject(projId, userId, false);
  if (!proj) { res.status(403).json({ error: "no access" }); return; }
  const routeIdsParam = typeof req.query.routeIds === "string" && req.query.routeIds.trim()
    ? req.query.routeIds.split(",").map(s => s.trim()).filter(s => UUID_RE.test(s)) : null;

  // aggiorna le categorie del calendario aziendale prima del calcolo
  try { const { ensureCategoriesFresh } = await import("./planning-studio-validity"); await ensureCategoriesFresh(projId); } catch { /* non bloccante */ }

  // 1) calendario categorie (data → categoria) + meta categorie.
  // Merged PROJECT > GLOBAL (5B) in SUBQUERY: prima si aggregava TUTTA la
  // tabella cross-progetto (i km di A calcolati sui giorni classificati
  // dall'ultimo progetto sincronizzato). Il DISTINCT ON evita anche il
  // doppio conteggio quando una data ha sia la riga di progetto che la
  // globale legacy (un WHERE piatto darebbe 2 righe per data → km doppi).
  const ccR = await db.execute<any>(sql`
    SELECT to_char(m.date, 'YYYY-MM-DD') AS date, c.code, c.name, c.color, c.sort_order,
           to_char(min(m.date) OVER (), 'YYYY-MM-DD') AS dmin, to_char(max(m.date) OVER (), 'YYYY-MM-DD') AS dmax
      FROM (SELECT DISTINCT ON (date) date, category_id
              FROM ps_validity_category_calendar
             WHERE project_id = ${projId}::uuid OR project_id IS NULL
             ORDER BY date, project_id ASC NULLS LAST) m
      JOIN ps_validity_categories c ON c.id = m.category_id`);
  const catMeta = new Map<string, { name: string; color: string | null; sort: number }>();
  const catByDate = new Map<string, string>();
  let dmin: string | null = null, dmax: string | null = null;
  for (const r of ccR.rows ?? []) {
    dmin = r.dmin; dmax = r.dmax;
    if (!catMeta.has(r.code)) catMeta.set(r.code, { name: r.name, color: r.color, sort: Number(r.sort_order) || 0 });
    catByDate.set(r.date, r.code);
  }

  // 2) le corse con i giorni in cui circolano davvero nel periodo del
  //    calendario aziendale, e la lunghezza del loro percorso (PR 3.5,
  //    lib/km-programmati.ts: la stessa circolazione del GTFS in esercizio e
  //    delle UDP). Ogni giorno va alla categoria che il calendario gli dà.
  const corse = dmin && dmax ? await corseConKm({ progettoId: projId, dal: dmin, al: dmax, linee: routeIdsParam }) : [];
  const lineeR = await db.execute<any>(sql`
    SELECT id, short_name, long_name, color, agency_id FROM ps_routes WHERE project_id = ${projId}::uuid`);
  const lineaDi = new Map<string, any>((lineeR.rows ?? []).map((r: any) => [r.id, r]));
  /* i gestori (tappa 6.13): i km di ogni linea vanno anche al suo gestore, lo stesso dei GTFS */
  const gestori = await gestoriDalDatabase();

  // 3) aggrega — km "programmati" e km "potenziali a chiamata" (onDemand) separati
  const allCats = [...catMeta.keys()];
  type LineAgg = {
    routeId: string; shortName: string; longName: string | null; color: string | null;
    kmByCat: Record<string, number>; kmTotal: number;
    odByCat: Record<string, number>; odTotal: number;
  };
  const lineMap = new Map<string, LineAgg>();
  const totalsByCat: Record<string, number> = {};
  const odTotalsByCat: Record<string, number> = {};
  let grandTotal = 0, odGrandTotal = 0;
  for (const t of corse) {
    const lenKm = t.metri / 1000;
    if (lenKm <= 0 || t.giorni.length === 0) continue;
    const l = lineaDi.get(t.routeId);
    const line = lineMap.get(t.routeId) ?? { routeId: t.routeId, shortName: l?.short_name ?? "", longName: l?.long_name ?? null, color: l?.color ?? null, kmByCat: {} as Record<string, number>, kmTotal: 0, odByCat: {} as Record<string, number>, odTotal: 0 };
    for (const giorno of t.giorni) {
      const catCode = catByDate.get(giorno);
      if (!catCode) continue;
      if (t.onDemand) {
        line.odByCat[catCode] = (line.odByCat[catCode] || 0) + lenKm;
        line.odTotal += lenKm;
        odTotalsByCat[catCode] = (odTotalsByCat[catCode] || 0) + lenKm;
        odGrandTotal += lenKm;
      } else {
        line.kmByCat[catCode] = (line.kmByCat[catCode] || 0) + lenKm;
        line.kmTotal += lenKm;
        totalsByCat[catCode] = (totalsByCat[catCode] || 0) + lenKm;
        grandTotal += lenKm;
      }
    }
    lineMap.set(t.routeId, line);
  }

  const round = (x: number) => Math.round(x * 10) / 10;
  const roundMap = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round(v)]));
  const categories = allCats
    .map(code => ({ code, name: catMeta.get(code)!.name, color: catMeta.get(code)!.color, sort: catMeta.get(code)!.sort }))
    .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name, "it"));
  const lines = [...lineMap.values()]
    .filter(l => l.kmTotal > 0 || l.odTotal > 0)
    .map(l => ({
      routeId: l.routeId, shortName: l.shortName, longName: l.longName, color: l.color,
      kmByCategory: roundMap(l.kmByCat), kmTotal: round(l.kmTotal),
      onDemandByCategory: roundMap(l.odByCat), onDemandTotal: round(l.odTotal),
    })).sort((a, b) => a.shortName.localeCompare(b.shortName, "it", { numeric: true }));

  /* per gestore: le somme delle sue linee, prima degli arrotondamenti. Nell'ordine dell'elenco;
   * vuoto se l'azienda non ha gestori. La somma dei gestori è il totale, come quella delle linee. */
  const conKm = [...lineMap.values()].filter(l => l.kmTotal > 0 || l.odTotal > 0);
  const somma = (righe: LineAgg[], campo: "kmByCat" | "odByCat") => {
    const out: Record<string, number> = {};
    for (const l of righe) for (const [k, v] of Object.entries(l[campo])) out[k] = (out[k] || 0) + v;
    return out;
  };
  const perGestore = raggruppaPerGestore(conKm, gestori, l => lineaDi.get(l.routeId)?.agency_id).map(({ gestore: g, righe }) => ({
    gestore: g.gestore, nome: g.nome, predefinito: g.predefinito, linee: righe.length,
    kmByCategory: roundMap(somma(righe, "kmByCat")), kmTotal: round(righe.reduce((s, l) => s + l.kmTotal, 0)),
    onDemandByCategory: roundMap(somma(righe, "odByCat")), onDemandTotal: round(righe.reduce((s, l) => s + l.odTotal, 0)),
  }));
  const gestoreDi = new Map(lines.map(l => [l.routeId, gestoreDellaLinea(lineaDi.get(l.routeId)?.agency_id, gestori)?.gestore.gestore ?? null]));

  const periodoCorto = await corseConPeriodoDiUnGiorno(projId);
  res.json({
    from: dmin, to: dmax,
    hasCalendar: catMeta.size > 0,
    // corse con un periodo di un giorno solo: con la circolazione vera fanno i km di quel giorno (PR 3.5)
    periodoDiUnGiorno: periodoCorto,
    hasOnDemand: odGrandTotal > 0,
    categories,
    lines: lines.map(l => ({ ...l, gestore: gestoreDi.get(l.routeId) ?? null })),
    /* i km per gestore (tappa 6.13): vuoto se l'azienda non ha gestori */
    gestori: perGestore,
    totalsByCategory: roundMap(totalsByCat),
    grandTotal: round(grandTotal),
    onDemandTotalsByCategory: roundMap(odTotalsByCat),
    onDemandGrandTotal: round(odGrandTotal),
  });
});

/* ─── Validità di UNA corsa: giorni (tipi giorno) + categorie ───
 * Alimenta la sezione "Giorni validità" del dettaglio corsa. */

router.get("/planning-studio/projects/:id/trips/:tripId/validity", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, false);
  if (!proj) { res.status(403).json({ error: "no access" }); return; }
  if (!UUID_RE.test(req.params.tripId)) { res.status(400).json({ error: "tripId invalid" }); return; }
  const own = await db.execute(sql`
    SELECT 1 FROM ps_trips WHERE id = ${req.params.tripId}::uuid AND project_id = ${req.params.id}::uuid
  `);
  if (!((own as any).rows ?? []).length) { res.status(404).json({ error: "trip not found" }); return; }
  const dvR = await db.execute(sql`
    SELECT day_type_id, is_valid FROM ps_trip_day_validity WHERE trip_id = ${req.params.tripId}::uuid
  `);
  const dayValidity: Record<string, boolean> = {};
  for (const r of (dvR as any).rows ?? []) dayValidity[r.day_type_id] = !!r.is_valid;
  const tcR = await db.execute(sql`
    SELECT category_id FROM ps_trip_category_validity WHERE trip_id = ${req.params.tripId}::uuid
  `);
  const categoryIds = ((tcR as any).rows ?? []).map((r: any) => r.category_id);
  res.json({ dayValidity, categoryIds });
});

/* ─── Validità BULK: giorni + categorie di N corse in una chiamata ───
 * Alimenta le colonne "Giorni" e "Categorie" della tabella Corse. */

router.post("/planning-studio/projects/:id/trips/validity-bulk", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, false);
  if (!proj) { res.status(403).json({ error: "no access" }); return; }
  const tripIds: string[] = (Array.isArray(req.body?.tripIds) ? req.body.tripIds : [])
    .filter((x: any) => typeof x === "string" && UUID_RE.test(x))
    .slice(0, 1000);
  if (tripIds.length === 0) { res.json({ dayValidity: {}, categories: {} }); return; }
  const idsLit = `{${tripIds.join(",")}}`;
  const dvR = await db.execute(sql`
    SELECT v.trip_id, v.day_type_id, v.is_valid
      FROM ps_trip_day_validity v
      JOIN ps_trips t ON t.id = v.trip_id
     WHERE v.trip_id = ANY(${idsLit}::uuid[]) AND t.project_id = ${req.params.id}::uuid
  `);
  const dayValidity: Record<string, Record<string, boolean>> = {};
  for (const r of (dvR as any).rows ?? []) {
    (dayValidity[r.trip_id] ??= {})[r.day_type_id] = !!r.is_valid;
  }
  const tcR = await db.execute(sql`
    SELECT c.trip_id, c.category_id
      FROM ps_trip_category_validity c
      JOIN ps_trips t ON t.id = c.trip_id
     WHERE c.trip_id = ANY(${idsLit}::uuid[]) AND t.project_id = ${req.params.id}::uuid
  `);
  const categories: Record<string, string[]> = {};
  for (const r of (tcR as any).rows ?? []) {
    (categories[r.trip_id] ??= []).push(r.category_id);
  }
  res.json({ dayValidity, categories });
});

/* ─── PATCH trip (estensione: validità, attivo, label, headsign, calendar) ─── */

router.patch("/planning-studio/projects/:id/trips/:tripId", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  if (!UUID_RE.test(req.params.tripId)) { res.status(400).json({ error: "tripId invalid" }); return; }

  const fields: string[] = [];
  const vals: any[] = [];
  const map: Record<string, string> = {
    headsign: "headsign",
    shortName: "short_name",
    direction: "direction",
    blockId: "block_id",
    calendarId: "calendar_id",
    validFrom: "valid_from",
    validTo: "valid_to",
    isActive: "is_active",
    serviceLabel: "service_label",
  };
  for (const [k, col] of Object.entries(map)) {
    if (k in req.body) { fields.push(col); vals.push(req.body[k]); }
  }
  // Merge di attributi jsonb (es. { onDemand: true } per le corse "a chiamata"):
  // NON sostituisce l'intero oggetto, aggiorna solo le chiavi indicate.
  const attrMerge = sanitizeAttrMerge(req.body.attributesMerge);
  if (fields.length === 0 && !attrMerge) { res.status(400).json({ error: "no fields to update" }); return; }

  // valid_from <= valid_to (se entrambi forniti)
  if (req.body.validFrom && req.body.validTo && new Date(req.body.validFrom) > new Date(req.body.validTo)) {
    res.status(400).json({ error: "validFrom must be ≤ validTo" }); return;
  }

  const parts = fields.map((f, i) => sql`${sql.raw(f)} = ${vals[i]}`);
  if (attrMerge) parts.push(sql`attributes = COALESCE(attributes, '{}'::jsonb) || ${JSON.stringify(attrMerge)}::jsonb`);
  // updated_at è letto SOLO dall'auto-refresh delle categorie del calendario
  // aziendale (risincronizza le corse "toccate" dopo l'ultimo sync). Va bumpato
  // SOLO quando cambia qualcosa che sposta i GIORNI di circolazione → calendario
  // o periodo di validità. NON per modifiche ininfluenti sui giorni (a chiamata,
  // etichetta, headsign, attivo…), altrimenti il re-sync sovrascriverebbe le
  // categorie curate a mano (era il bug: spuntando "A chiamata" spariva una
  // categoria di validità).
  const catRelevant = "calendarId" in req.body || "validFrom" in req.body || "validTo" in req.body;
  if (catRelevant) parts.push(sql`updated_at = now()`);
  const setSql = sql.join(parts, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_trips
       SET ${setSql}
     WHERE id = ${req.params.tripId}::uuid
       AND project_id = ${req.params.id}::uuid
     RETURNING *
  `);
  const row: any = (r as any).rows?.[0];
  if (!row) { res.status(404).json({ error: "trip not found" }); return; }
  await logActivity(req.params.id, userId, "trip.update", "trip", row.id, { fields });
  res.json({ trip: {
    id: row.id, projectId: row.project_id, routeId: row.route_id, variantId: row.variant_id,
    calendarId: row.calendar_id, headsign: row.headsign, shortName: row.short_name,
    direction: row.direction, blockId: row.block_id, attributes: row.attributes ?? {},
    validFrom: row.valid_from, validTo: row.valid_to,
    isActive: row.is_active, serviceLabel: row.service_label,
    createdAt: row.created_at,
  }});
});

/* ─── PATCH bulk (operazioni di massa per filtro variant/calendar) ─── */

router.post("/planning-studio/projects/:id/trips/bulk-update", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }

  const tripIds: string[] = Array.isArray(req.body?.tripIds) ? req.body.tripIds : [];
  if (tripIds.length === 0) { res.status(400).json({ error: "tripIds required" }); return; }
  if (tripIds.length > 500) { res.status(400).json({ error: "max 500 corse per richiesta" }); return; }
  if (tripIds.some(id => !UUID_RE.test(String(id)))) { res.status(400).json({ error: "tripIds invalid" }); return; }

  const patch = req.body?.patch ?? {};
  const fields: string[] = [];
  const vals: any[] = [];
  const map: Record<string, string> = {
    calendarId: "calendar_id",
    validFrom: "valid_from",
    validTo: "valid_to",
    isActive: "is_active",
    serviceLabel: "service_label",
  };
  for (const [k, col] of Object.entries(map)) {
    if (k in patch) { fields.push(col); vals.push(patch[k]); }
  }
  const attrMerge = sanitizeAttrMerge(patch.attributesMerge);
  if (fields.length === 0 && !attrMerge) { res.status(400).json({ error: "no fields to update" }); return; }

  const idsSql = sql.join(tripIds.map(id => sql`${id}::uuid`), sql`, `);
  const parts = fields.map((f, i) => sql`${sql.raw(f)} = ${vals[i]}`);
  if (attrMerge) parts.push(sql`attributes = COALESCE(attributes, '{}'::jsonb) || ${JSON.stringify(attrMerge)}::jsonb`);
  // updated_at solo per modifiche che spostano i GIORNI di circolazione
  // (calendario/periodo): così l'auto-refresh categorie non sovrascrive le
  // categorie curate a mano quando cambi solo "a chiamata"/etichetta/attivo.
  const catRelevant = "calendarId" in patch || "validFrom" in patch || "validTo" in patch;
  if (catRelevant) parts.push(sql`updated_at = now()`);
  const setSql = sql.join(parts, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_trips
       SET ${setSql}
     WHERE project_id = ${req.params.id}::uuid
       AND id IN (${idsSql})
     RETURNING id
  `);
  const count = ((r as any).rows ?? []).length;
  await logActivity(req.params.id, userId, "trip.bulk_update", "trip", null, { count, fields });
  res.json({ ok: true, count });
});

/* ─── DELETE bulk (elimina N corse selezionate; stop_times/validità in cascata) ─── */

router.post("/planning-studio/projects/:id/trips/bulk-delete", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }

  const tripIds: string[] = Array.isArray(req.body?.tripIds) ? req.body.tripIds : [];
  if (tripIds.length === 0) { res.status(400).json({ error: "tripIds required" }); return; }
  if (tripIds.length > 5000) { res.status(400).json({ error: "max 5000 corse per richiesta" }); return; }
  if (tripIds.some(id => !UUID_RE.test(String(id)))) { res.status(400).json({ error: "tripIds invalid" }); return; }

  const idsSql = sql.join(tripIds.map(id => sql`${id}::uuid`), sql`, `);
  const r = await db.execute(sql`
    DELETE FROM ps_trips
     WHERE project_id = ${req.params.id}::uuid
       AND id IN (${idsSql})
     RETURNING id
  `);
  const deleted: string[] = ((r as any).rows ?? []).map((row: any) => row.id);
  // Dalla migrazione 0010 la chiave esterna su trip_id porta via queste righe
  // insieme alla corsa: la pulizia esplicita resta, e non trova più niente.
  if (deleted.length > 0) {
    const delSql = sql.join(deleted.map(id => sql`${id}::uuid`), sql`, `);
    await db.execute(sql`DELETE FROM ps_trip_category_validity WHERE trip_id IN (${delSql})`);
  }
  const count = deleted.length;
  await logActivity(req.params.id, userId, "trip.bulk_delete", "trip", null, { count });
  res.json({ ok: true, count });
});

/* ─── Helper orari HH:MM:SS (consente >24:00 per corse dopo mezzanotte) ─── */

const HHMMSS_RE = /^\d{1,2}:[0-5]\d:[0-5]\d$/;

function hmsToSec(t: string): number {
  const [h, m, s] = t.split(":").map(Number);
  return (h || 0) * 3600 + (m || 0) * 60 + (s || 0);
}
function secToHms(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/* ─── SHIFT corsa: trasla tutti gli orari del trip di ±N minuti ───
 * Usato dall'orario grafico (drag orizzontale di una corsa nel diagramma
 * tempo-distanza). Aggiorna in blocco tutti i ps_stop_times del trip. */

router.post("/planning-studio/projects/:id/trips/:tripId/shift", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  if (!UUID_RE.test(req.params.tripId)) { res.status(400).json({ error: "tripId invalid" }); return; }

  const deltaMinutes = Number(req.body?.deltaMinutes);
  if (!Number.isInteger(deltaMinutes) || deltaMinutes === 0 || Math.abs(deltaMinutes) > 1440) {
    res.status(400).json({ error: "deltaMinutes deve essere un intero non nullo tra -1440 e 1440" }); return;
  }

  // Verifica che il trip appartenga al progetto
  const tr = await db.execute(sql`
    SELECT id FROM ps_trips
     WHERE id = ${req.params.tripId}::uuid AND project_id = ${req.params.id}::uuid
  `);
  if (!((tr as any).rows ?? []).length) { res.status(404).json({ error: "trip not found" }); return; }

  const r = await db.execute(sql`
    SELECT stop_seq, arrival_time, departure_time
      FROM ps_stop_times
     WHERE trip_id = ${req.params.tripId}::uuid
     ORDER BY stop_seq ASC
  `);
  const rows: any[] = (r as any).rows ?? [];
  if (rows.length === 0) { res.status(400).json({ error: "il trip non ha stop_times" }); return; }

  const deltaSec = deltaMinutes * 60;
  // Calcola i nuovi orari e rifiuta se uno scenderebbe sotto 00:00:00
  const updated = rows.map(row => ({
    stopSeq: row.stop_seq,
    arrivalTime: hmsToSec(row.arrival_time) + deltaSec,
    departureTime: hmsToSec(row.departure_time) + deltaSec,
  }));
  if (updated.some(u => u.arrivalTime < 0 || u.departureTime < 0)) {
    res.status(400).json({ error: "lo shift porterebbe orari negativi (prima di 00:00)" }); return;
  }

  // Transazione: uno shift parziale lascerebbe la corsa con orari misti
  // (metà traslati e metà no) senza che l'operatore possa accorgersene.
  await db.transaction(async (tx) => {
    for (const u of updated) {
      await tx.execute(sql`
        UPDATE ps_stop_times
           SET arrival_time = ${secToHms(u.arrivalTime)},
               departure_time = ${secToHms(u.departureTime)}
         WHERE trip_id = ${req.params.tripId}::uuid AND stop_seq = ${u.stopSeq}
      `);
    }
  });
  await logActivity(req.params.id, userId, "trip.shift", "trip", req.params.tripId, { deltaMinutes, count: updated.length });
  res.json({ ok: true, count: updated.length, deltaMinutes });
});

/* ─── BATCH CREATE corse: crea N trip con i rispettivi stop_times ───
 * Usato dall'orario grafico per il cadenzamento ("moltiplica corsa"):
 * il client genera N corse traslando il profilo tempi di una corsa base. */

router.post("/planning-studio/projects/:id/trips/batch-create", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }

  const trips: any[] = Array.isArray(req.body?.trips) ? req.body.trips : [];
  if (trips.length === 0) { res.status(400).json({ error: "trips required" }); return; }
  if (trips.length > 200) { res.status(400).json({ error: "massimo 200 corse per batch" }); return; }

  // Validazione preventiva di tutto il batch (o tutto o niente)
  const routeIds = new Set<string>(), variantIds = new Set<string>(), stopIds = new Set<string>(), calendarIds = new Set<string>();
  for (const t of trips) {
    if (!UUID_RE.test(String(t?.routeId ?? "")) || !UUID_RE.test(String(t?.variantId ?? ""))) {
      res.status(400).json({ error: "routeId e variantId obbligatori per ogni corsa" }); return;
    }
    routeIds.add(t.routeId); variantIds.add(t.variantId);
    if (t.calendarId != null) {
      if (!UUID_RE.test(String(t.calendarId))) { res.status(400).json({ error: "calendarId non valido" }); return; }
      calendarIds.add(t.calendarId);
    }
    const sts: any[] = Array.isArray(t?.stopTimes) ? t.stopTimes : [];
    if (sts.length < 2) { res.status(400).json({ error: "ogni corsa richiede almeno 2 stopTimes" }); return; }
    for (const st of sts) {
      if (!UUID_RE.test(String(st?.stopId ?? ""))) {
        res.status(400).json({ error: "stopId non valido negli stopTimes" }); return;
      }
      stopIds.add(st.stopId);
      if (!HHMMSS_RE.test(String(st?.arrivalTime ?? "")) || !HHMMSS_RE.test(String(st?.departureTime ?? ""))) {
        res.status(400).json({ error: "arrivalTime/departureTime devono essere HH:MM:SS" }); return;
      }
    }
  }

  // IDOR fix (cross-project FK): tutte le entità referenziate DEVONO appartenere
  // a QUESTO progetto. Senza, un editor potrebbe legare le sue corse alle
  // route/variant/stop private di un altro progetto (FK globali single-column).
  const projId = req.params.id;
  const belongCheck = async (table: string, ids: Set<string>): Promise<boolean> => {
    if (ids.size === 0) return true;
    const lit = `{${[...ids].join(",")}}`;
    const r = await db.execute(sql`SELECT count(*)::int AS c FROM ${sql.raw(table)} WHERE id = ANY(${lit}::uuid[]) AND project_id = ${projId}::uuid`);
    return Number((r as any).rows?.[0]?.c) === ids.size;
  };
  if (!(await belongCheck("ps_routes", routeIds))
      || !(await belongCheck("ps_route_variants", variantIds))
      || !(await belongCheck("ps_stops", stopIds))
      || !(await belongCheck("ps_calendars", calendarIds))) {
    res.status(400).json({ error: "Riferimenti (linea/percorso/fermata/calendario) non appartenenti al progetto" }); return;
  }

  // Transazione: o tutte le corse+orari o nessuna (niente corse orfane su errore).
  const tripIds: string[] = [];
  await db.transaction(async (tx) => {
    for (const t of trips) {
      const ins = await tx.execute(sql`
        INSERT INTO ps_trips (project_id, route_id, variant_id, calendar_id,
                              headsign, short_name, direction, block_id, attributes, service_label)
        VALUES (${projId}::uuid, ${t.routeId}::uuid, ${t.variantId}::uuid,
                ${t.calendarId ?? null}, ${t.headsign ?? null}, ${t.shortName ?? null},
                ${t.direction ?? 0}, ${t.blockId ?? null},
                ${JSON.stringify(t.attributes ?? {})}::jsonb, ${t.serviceLabel ?? null})
        RETURNING id
      `);
      const tripId: string = ((ins as any).rows?.[0])?.id;
      let seq = 1;
      for (const st of t.stopTimes) {
        await tx.execute(sql`
          INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time,
                                     pickup_type, drop_off_type, timepoint, shape_dist_traveled)
          VALUES (${tripId}::uuid, ${seq}, ${String(st.stopId)}::uuid,
                  ${st.arrivalTime}, ${st.departureTime},
                  ${st.pickupType ?? 0}, ${st.dropOffType ?? 0},
                  ${st.timepoint ?? 1}, ${st.shapeDistTraveled ?? null})
        `);
        seq++;
      }
      tripIds.push(tripId);
    }
  });

  // EREDITÀ VALIDITÀ: le corse generate dal grafico (copia/cadenzamento)
  // ereditano day-type (feriale/sabato/festivo) e macro-categorie del
  // calendario aziendale dalla corsa base — altrimenti nascono "senza
  // validità" e spariscono da tutte le viste filtrate (Corse, TTD, stampe).
  // Best-effort fuori transazione: le tabelle possono non esistere ancora.
  for (let i = 0; i < trips.length; i++) {
    const baseId = String(trips[i]?.baseTripId ?? "");
    if (!UUID_RE.test(baseId)) continue;
    try {
      const own = await db.execute(sql`
        SELECT 1 FROM ps_trips WHERE id = ${baseId}::uuid AND project_id = ${projId}::uuid LIMIT 1`);
      if (!((own as any).rows?.length)) continue;
      await db.execute(sql`
        INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid)
        SELECT ${tripIds[i]}::uuid, day_type_id, is_valid
          FROM ps_trip_day_validity WHERE trip_id = ${baseId}::uuid
        ON CONFLICT DO NOTHING`);
      await db.execute(sql`
        INSERT INTO ps_trip_category_validity (trip_id, category_id)
        SELECT ${tripIds[i]}::uuid, category_id
          FROM ps_trip_category_validity WHERE trip_id = ${baseId}::uuid
        ON CONFLICT DO NOTHING`);
    } catch { /* validità non configurata sul progetto: nessuna eredità */ }
  }

  await logActivity(req.params.id, userId, "trip.batch_create", "trip", null, { count: tripIds.length });
  res.status(201).json({ ok: true, count: tripIds.length, tripIds });
});

/* ─── BLOCCHI ← VSP: riporta le vetturizzazioni del solver in PS ────────────
 * Il block_id era un passante buttato via: importato dal GTFS, mai riempito
 * dal risultato del VSP. Qui il round-trip si chiude: dato uno scenario turni
 * macchina (service_program_scenarios.result.shifts, con tripId = uuid ps),
 * ogni corsa riceve il codice blocco della vettura che la esegue. Da lì il
 * blocco fluisce nel feed materializzato e nell'export GTFS (block_id).
 *
 * Body: { scenarioId, reset? } — reset=true azzera prima i block_id di TUTTE
 * le corse del progetto (default: aggiorna solo le corse coperte). */
router.post("/planning-studio/projects/:id/blocks/from-scenario", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;

  const scenarioId = String(req.body?.scenarioId ?? "");
  if (!UUID_RE.test(scenarioId)) { res.status(400).json({ error: "scenarioId non valido" }); return; }
  const reset = req.body?.reset === true;

  // Lo scenario deve appartenere a un progetto di scheduling COLLEGATO a
  // questo progetto PS (via scheduling_projects.planning_studio_project_id).
  const scR = await db.execute<any>(sql`
    SELECT s.id, s.name, s.result
      FROM service_program_scenarios s
      JOIN scheduling_projects sp ON sp.id = s.project_id
     WHERE s.id = ${scenarioId}::uuid
       AND sp.planning_studio_project_id = ${projId}::uuid
     LIMIT 1`);
  const scenario = scR.rows?.[0];
  if (!scenario) { res.status(404).json({ error: "Scenario non trovato o non collegato a questo progetto PS" }); return; }

  const shifts: any[] = Array.isArray(scenario.result?.shifts) ? scenario.result.shifts : [];
  if (shifts.length === 0) { res.status(400).json({ error: "Lo scenario non contiene turni macchina (shifts)" }); return; }

  // (tripId ps, blockCode) — il codice blocco è il vehicleId dello shift
  const pairs: Array<{ id: string; block_id: string }> = [];
  const blockCodes = new Set<string>();
  for (const sh of shifts) {
    const code = String(sh?.vehicleId ?? "").trim();
    if (!code) continue;
    blockCodes.add(code);
    for (const t of (Array.isArray(sh?.trips) ? sh.trips : [])) {
      if (t?.type !== "trip") continue;
      const tid = String(t?.tripId ?? "");
      if (UUID_RE.test(tid)) pairs.push({ id: tid, block_id: code });
    }
  }
  if (pairs.length === 0) { res.status(400).json({ error: "Nessuna corsa (uuid PS) nei turni dello scenario — lo scenario è nato da un feed non PS?" }); return; }

  let updated = 0;
  await db.transaction(async (tx) => {
    if (reset) {
      await tx.execute(sql`
        UPDATE ps_trips SET block_id = NULL, updated_at = now()
         WHERE project_id = ${projId}::uuid AND block_id IS NOT NULL`);
    }
    for (let i = 0; i < pairs.length; i += 2000) {
      const slice = pairs.slice(i, i + 2000);
      const r = await tx.execute<any>(sql`
        UPDATE ps_trips t
           SET block_id = d.block_id, updated_at = now()
          FROM jsonb_to_recordset(${JSON.stringify(slice)}::jsonb) AS d(id uuid, block_id text)
         WHERE t.id = d.id AND t.project_id = ${projId}::uuid
      `);
      updated += (r as any).rowCount ?? 0;
    }
  });

  await logActivity(projId, userId, "trip.blocks_from_scenario", "scenario", scenarioId,
    { updated, blocks: blockCodes.size, reset, scenarioName: scenario.name });
  res.json({ ok: true, updated, blocks: blockCodes.size, scenarioName: scenario.name });
});

/* ─── GENERA A CADENZA (server-side, transazione unica) ────────────────────
 * Prima il client calcolava gli N profili traslati e orchestrava 4 chiamate
 * separate (batch-create + validità giorni + categorie + delete prototipo):
 * un fallimento a metà lasciava corse senza validità o il prototipo residuo
 * (i toast di warning lo ammettevano). Qui il SERVER fa tutto in UNA
 * transazione: partenze t_k = t0 + k·H (even headway, Ceder §4.3), archi
 * scalati per il coefficiente di traffico della fascia oraria d'ingresso,
 * validità (giorni + categorie, o eredità dal template), rimozione del
 * prototipo. O tutto o niente.
 *
 * Body: { baseTripId, from: "HH:MM", to: "HH:MM", headwayMin,
 *         applyTraffic?, coeffByHour?: { [hour]: number },
 *         dayTypeIds?: uuid[], categoryIds?: uuid[], removeTemplate? } */
router.post("/planning-studio/projects/:id/trips/generate", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;

  const b = req.body ?? {};
  const baseTripId = String(b.baseTripId ?? "");
  if (!UUID_RE.test(baseTripId)) { res.status(400).json({ error: "baseTripId non valido" }); return; }
  const H = Math.round(Number(b.headwayMin));
  if (!Number.isFinite(H) || H < 1 || H > 720) { res.status(400).json({ error: "headwayMin deve essere un intero 1–720" }); return; }
  const HHMM_RE = /^\d{1,2}:\d{2}$/;
  if (!HHMM_RE.test(String(b.from ?? "")) || !HHMM_RE.test(String(b.to ?? ""))) {
    res.status(400).json({ error: "from/to devono essere HH:MM" }); return;
  }
  const winFrom = hmsToSec(`${b.from}:00`);
  const winTo = hmsToSec(`${b.to}:00`);
  if (winTo <= winFrom) { res.status(400).json({ error: "Fascia oraria non valida (fine dopo inizio)" }); return; }
  const applyTraffic = b.applyTraffic === true;
  const coeffByHour: Record<number, number> = {};
  if (applyTraffic && b.coeffByHour && typeof b.coeffByHour === "object") {
    for (const [h, c] of Object.entries(b.coeffByHour)) {
      const hh = Number(h), cc = Number(c);
      if (Number.isInteger(hh) && hh >= 0 && hh <= 30 && Number.isFinite(cc) && cc > 0.2 && cc < 5) coeffByHour[hh] = cc;
    }
  }
  const dayTypeIds: string[] = (Array.isArray(b.dayTypeIds) ? b.dayTypeIds : [])
    .filter((x: any) => typeof x === "string" && UUID_RE.test(x));
  // categoryIds ASSENTE = eredita dal template; [] ESPLICITO = nessuna categoria
  // (corsa valida in tutte le date del suo giorno-tipo, curatela manuale).
  // La distinzione conta: il template può appartenere al VECCHIO programma
  // stagionale, e la sua categoria ereditata strozzerebbe il nuovo servizio.
  const categoriesExplicit = Array.isArray(b.categoryIds);
  const categoryIds: string[] = (categoriesExplicit ? b.categoryIds : [])
    .filter((x: any) => typeof x === "string" && UUID_RE.test(x));
  /* una categoria che non esiste più non si scrive sulle corse nuove (migrazione 0013: la rifiuta anche il database) */
  if (categoryIds.length > 0) {
    const catR = await db.execute<any>(sql`
      SELECT count(*)::int AS c FROM ps_validity_categories WHERE id = ANY(${`{${[...new Set(categoryIds)].join(",")}}`}::uuid[])`);
    if (Number(catR.rows?.[0]?.c) !== new Set(categoryIds).size) {
      res.status(400).json({ error: "Una delle categorie scelte non esiste più: ricarica la pagina" }); return;
    }
  }

  // Template: corsa del progetto con almeno 2 stop_times
  const tplR = await db.execute<any>(sql`
    SELECT * FROM ps_trips WHERE id = ${baseTripId}::uuid AND project_id = ${projId}::uuid LIMIT 1`);
  const tpl = tplR.rows?.[0];
  if (!tpl) { res.status(404).json({ error: "Corsa template non trovata nel progetto" }); return; }
  const stR = await db.execute<any>(sql`
    SELECT stop_seq, stop_id, arrival_time, departure_time, pickup_type, drop_off_type, timepoint
      FROM ps_stop_times WHERE trip_id = ${baseTripId}::uuid ORDER BY stop_seq ASC`);
  const sts: any[] = stR.rows ?? [];
  if (sts.length < 2) { res.status(400).json({ error: "La corsa template non ha orari alle fermate (stop_times)" }); return; }

  // Profilo relativo del template + partenze nella fascia
  const baseDep = hmsToSec(sts[0].departure_time);
  const relArr = sts.map((st) => hmsToSec(st.arrival_time) - baseDep);
  const relDep = sts.map((st) => hmsToSec(st.departure_time) - baseDep);
  const minOff = Math.min(...relArr);
  const deps: number[] = [];
  for (let t = winFrom; t <= winTo; t += H * 60) {
    if (Math.abs(t - baseDep) < 30) continue; // non duplicare il template
    if (t + minOff < 0) continue;
    deps.push(t);
  }
  if (deps.length === 0) { res.status(400).json({ error: "Nessuna partenza da generare nella fascia" }); return; }
  if (deps.length > 200) {
    res.status(400).json({ error: `${deps.length} corse superano il limite di 200: restringi la fascia o allunga la cadenza` }); return;
  }

  // Orari finali: arco scalato per il coefficiente della fascia d'ingresso
  const runTimes = (dep: number): { arr: number[]; dep: number[] } => {
    const n = relArr.length;
    const arr: number[] = new Array(n), depT: number[] = new Array(n);
    arr[0] = dep + relArr[0];
    depT[0] = dep + relDep[0];
    for (let i = 1; i < n; i++) {
      const arcSec = relArr[i] - relDep[i - 1];
      const dwell = relDep[i] - relArr[i];
      const c = applyTraffic ? (coeffByHour[Math.floor(depT[i - 1] / 3600)] ?? 1) : 1;
      arr[i] = depT[i - 1] + Math.round(arcSec * c);
      depT[i] = arr[i] + dwell;
    }
    return { arr, dep: depT };
  };

  const isPrototype = String(tpl.attributes?.prototype ?? "") === "true" || tpl.attributes?.prototype === true;
  const removeTemplate = b.removeTemplate === true && isPrototype;
  // Modalità "validità dichiarata pura" (categoryIds [] esplicito): la corsa
  // vive di sola matrice, quindi NIENTE calendario legacy ereditato — nei
  // valutatori legacy-first (es. tripsOnDate) il calendario del template, coi
  // flag settimanali a zero e le date del vecchio programma, la ucciderebbe.
  const pureDeclared = categoriesExplicit && categoryIds.length === 0;
  const inheritedCalendarId = pureDeclared ? null : tpl.calendar_id;

  const tripIds: string[] = [];
  let templateRemoved = false;
  try {
    /* molte corse in una volta: nel registro delle modifiche un riepilogo (PR 2.10) */
    await conContesto({ registro: "riepilogo" }, () => db.transaction(async (tx) => {
      for (const dep of deps) {
        const times = runTimes(dep);
        const ins = await tx.execute<any>(sql`
          INSERT INTO ps_trips (project_id, route_id, variant_id, calendar_id,
                                headsign, direction, service_label, attributes)
          VALUES (${projId}::uuid, ${tpl.route_id}::uuid, ${tpl.variant_id}::uuid, ${inheritedCalendarId},
                  ${tpl.headsign}, ${tpl.direction ?? 0}, ${tpl.service_label}, '{}'::jsonb)
          RETURNING id
        `);
        const tripId: string = ins.rows?.[0]?.id;
        for (let i = 0; i < sts.length; i++) {
          await tx.execute(sql`
            INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time,
                                       pickup_type, drop_off_type, timepoint)
            VALUES (${tripId}::uuid, ${i + 1}, ${sts[i].stop_id}::uuid,
                    ${secToHms(times.arr[i])}, ${secToHms(times.dep[i])},
                    ${sts[i].pickup_type ?? 0}, ${sts[i].drop_off_type ?? 0}, ${sts[i].timepoint ?? 1})
          `);
        }
        tripIds.push(tripId);
      }

      const tripsLit = `{${tripIds.join(",")}}`;
      // Validità GIORNI: esplicita dal body, altrimenti eredità dal template
      if (dayTypeIds.length > 0) {
        await tx.execute(sql`
          INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid, updated_at)
          SELECT t.tid, d.dtid, true, now()
            FROM unnest(${tripsLit}::uuid[]) AS t(tid)
           CROSS JOIN unnest(${`{${dayTypeIds.join(",")}}`}::uuid[]) AS d(dtid)
          ON CONFLICT (trip_id, day_type_id) DO UPDATE SET is_valid = true, updated_at = now()
        `);
      } else {
        await tx.execute(sql`
          INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid)
          SELECT t.tid, v.day_type_id, v.is_valid
            FROM unnest(${tripsLit}::uuid[]) AS t(tid)
            JOIN ps_trip_day_validity v ON v.trip_id = ${baseTripId}::uuid
          ON CONFLICT DO NOTHING
        `);
      }
      // CATEGORIE: esplicite (con flag categoriesManual), [] esplicito = nessuna
      // (solo flag, l'auto-sync non deve ri-derivarle), assente = eredità dal template.
      if (categoryIds.length > 0) {
        await tx.execute(sql`
          INSERT INTO ps_trip_category_validity (trip_id, category_id)
          SELECT t.tid, c.cid
            FROM unnest(${tripsLit}::uuid[]) AS t(tid)
           CROSS JOIN unnest(${`{${categoryIds.join(",")}}`}::uuid[]) AS c(cid)
          ON CONFLICT DO NOTHING
        `);
        await tx.execute(sql`
          UPDATE ps_trips
             SET attributes = COALESCE(attributes, '{}'::jsonb) || '{"categoriesManual":true}'::jsonb
           WHERE id = ANY(${tripsLit}::uuid[])
        `);
      } else if (categoriesExplicit) {
        await tx.execute(sql`
          UPDATE ps_trips
             SET attributes = COALESCE(attributes, '{}'::jsonb) || '{"categoriesManual":true}'::jsonb
           WHERE id = ANY(${tripsLit}::uuid[])
        `);
      } else {
        await tx.execute(sql`
          INSERT INTO ps_trip_category_validity (trip_id, category_id)
          SELECT t.tid, v.category_id
            FROM unnest(${tripsLit}::uuid[]) AS t(tid)
            JOIN ps_trip_category_validity v ON v.trip_id = ${baseTripId}::uuid
          ON CONFLICT DO NOTHING
        `);
      }

      // Il PROTOTIPO ha esaurito il suo scopo: rimosso NELLA STESSA transazione
      if (removeTemplate) {
        await tx.execute(sql`DELETE FROM ps_trips WHERE id = ${baseTripId}::uuid AND project_id = ${projId}::uuid`);
        templateRemoved = true;
      }
    }));
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Generazione fallita" });
    return;
  }

  await logActivity(projId, userId, "trip.generate_headway", "trip", baseTripId,
    { count: tripIds.length, headwayMin: H, from: b.from, to: b.to, applyTraffic, templateRemoved });
  res.status(201).json({ ok: true, count: tripIds.length, tripIds, templateRemoved });
});

/* ─── ORARIO DA TABELLA: corse con orari esatti, una per riga ──────────────
 * Ricostruisce in Planning Studio un servizio che esiste solo su carta (fogli
 * turno, un orario in Excel): ogni riga dà linea, codice del percorso,
 * partenza e arrivo. Il percorso si sceglie per codice o per capolinea, gli
 * orari intermedi vengono da una corsa dello stesso percorso di qualunque
 * validità (o dalle distanze fra le fermate). Le corse nascono bollinate sui
 * giorni-tipo indicati, senza categorie (valgono in tutte le date del giorno-
 * tipo). simula=true: l'anteprima, senza scrivere niente.
 *
 * Body: { righe: [{linea, percorso, partenza, arrivo, da?, a?, codice?}],
 *         dayTypeIds: uuid[], simula?: boolean } — al più 1000 righe, tutto o niente. */
router.post("/planning-studio/projects/:id/trips/from-table", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const simula = req.body?.simula === true;
  const proj = await loadProject(req.params.id, userId, !simula);
  if (!proj) { res.status(403).json({ error: simula ? "no access" : "no write access" }); return; }
  const projId = req.params.id;
  const righe: RigaTabella[] = Array.isArray(req.body?.righe) ? req.body.righe : [];
  if (righe.length === 0 || righe.length > 1000) { res.status(400).json({ error: "righe: da 1 a 1000" }); return; }
  const dayTypeIds: string[] = (Array.isArray(req.body?.dayTypeIds) ? req.body.dayTypeIds : [])
    .filter((x: any) => typeof x === "string" && UUID_RE.test(x));
  if (!simula && dayTypeIds.length === 0) { res.status(400).json({ error: "indica i giorni-tipo (dayTypeIds) delle corse" }); return; }

  // linee, percorsi con le fermate, una corsa modello per percorso
  const linee = new Map<string, string>(((await db.execute<any>(sql`
    SELECT id, short_name FROM ps_routes WHERE project_id = ${projId}::uuid`)).rows ?? [])
    .map((r: any) => [String(r.short_name ?? ""), String(r.id)]));
  const vr = (await db.execute<any>(sql`
    SELECT id, route_id, code, direction, name, headsign FROM ps_route_variants WHERE project_id = ${projId}::uuid`)).rows ?? [];
  const fermate = (await db.execute<any>(sql`
    SELECT vs.variant_id, vs.seq, vs.stop_id, s.name, s.lat, s.lon
      FROM ps_variant_stops vs JOIN ps_stops s ON s.id = vs.stop_id
      JOIN ps_route_variants v ON v.id = vs.variant_id
     WHERE v.project_id = ${projId}::uuid
     ORDER BY vs.variant_id, vs.seq`)).rows ?? [];
  const perVariante = new Map<string, FermataDelPercorso[]>();
  for (const f of fermate) {
    const k = String(f.variant_id);
    if (!perVariante.has(k)) perVariante.set(k, []);
    perVariante.get(k)!.push({ stopId: String(f.stop_id), nome: String(f.name ?? ""),
      lat: f.lat == null ? null : Number(f.lat), lon: f.lon == null ? null : Number(f.lon) });
  }
  const percorsi = new Map<string, PercorsoDelProgetto[]>();
  for (const v of vr) {
    const k = String(v.route_id);
    if (!percorsi.has(k)) percorsi.set(k, []);
    percorsi.get(k)!.push({ id: String(v.id), routeId: k, codice: v.code ?? null, direzione: Number(v.direction ?? 0),
      nome: String(v.name ?? ""), headsign: v.headsign ?? null, fermate: perVariante.get(String(v.id)) ?? [] });
  }
  // quante corse ha ogni percorso e quanto durano di solito (mediana): fra più
  // percorsi con gli stessi capolinea decidono la durata della riga e l'uso
  const uso = (await db.execute<any>(sql`
    SELECT variant_id, count(*)::int AS corse,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY durata) AS durata
      FROM (SELECT t.variant_id,
                   EXTRACT(EPOCH FROM max(NULLIF(st.arrival_time, '')::interval)
                                    - min(NULLIF(st.departure_time, '')::interval)) AS durata
              FROM ps_trips t JOIN ps_stop_times st ON st.trip_id = t.id
             WHERE t.project_id = ${projId}::uuid AND t.variant_id IS NOT NULL
               AND COALESCE(t.attributes->>'prototype', 'false') <> 'true'
             GROUP BY t.id, t.variant_id) x
     WHERE durata > 0
     GROUP BY variant_id`)).rows ?? [];
  const usoDi = new Map(uso.map((u: any) => [String(u.variant_id), { corse: Number(u.corse) || 0, durata: u.durata == null ? null : Number(u.durata) }]));
  for (const ps of percorsi.values()) {
    for (const p of ps) { const u = usoDi.get(p.id); p.corse = u?.corse ?? 0; p.durataTipica = u?.durata ?? null; }
  }
  const tm = (await db.execute<any>(sql`
    SELECT DISTINCT ON (t.variant_id) t.id, t.variant_id, t.headsign, t.service_label
      FROM ps_trips t
     WHERE t.project_id = ${projId}::uuid AND t.variant_id IS NOT NULL
       AND COALESCE(t.attributes->>'prototype', 'false') <> 'true'
       AND (SELECT count(*) FROM ps_stop_times st WHERE st.trip_id = t.id) >= 2
     ORDER BY t.variant_id, t.created_at`)).rows ?? [];
  const modelli = new Map<string, OrarioModello>();
  if (tm.length > 0) {
    const ids = `{${tm.map((t: any) => t.id).join(",")}}`;
    const st = (await db.execute<any>(sql`
      SELECT trip_id, stop_id, arrival_time, departure_time, pickup_type, drop_off_type, timepoint
        FROM ps_stop_times WHERE trip_id = ANY(${ids}::uuid[]) ORDER BY trip_id, stop_seq`)).rows ?? [];
    const perCorsa = new Map<string, OrarioModello["fermate"]>();
    for (const x of st) {
      const k = String(x.trip_id);
      if (!perCorsa.has(k)) perCorsa.set(k, []);
      perCorsa.get(k)!.push({ stopId: String(x.stop_id), arrivo: hmsToSec(x.arrival_time), partenza: hmsToSec(x.departure_time),
        pickup: x.pickup_type, dropOff: x.drop_off_type, timepoint: x.timepoint });
    }
    for (const t of tm) modelli.set(String(t.variant_id), { tripId: String(t.id), variantId: String(t.variant_id),
      fermate: perCorsa.get(String(t.id)) ?? [], headsign: t.headsign ?? null, serviceLabel: t.service_label ?? null });
  }

  const esito = corseDallaTabella(righe, linee, percorsi, modelli);
  // i codici chiesti devono essere nuovi nel progetto e non ripetersi
  const chiesti = esito.corse.map((c) => c.codice).filter((c): c is string => !!c);
  const doppi = new Set(chiesti.filter((c, i) => chiesti.indexOf(c) !== i));
  if (chiesti.length > 0) {
    const gia = (await db.execute<any>(sql`
      SELECT codice FROM ps_trips WHERE project_id = ${projId}::uuid AND codice = ANY(${`{${[...new Set(chiesti)].map((c) => `"${c.replace(/"/g, "")}"`).join(",")}}`}::text[])`)).rows ?? [];
    for (const g of gia) doppi.add(String(g.codice));
  }
  if (doppi.size > 0) {
    for (const c of esito.corse.filter((x) => x.codice && doppi.has(x.codice))) {
      esito.errori.push({ riga: c.riga, linea: c.linea, percorso: c.percorso, partenza: hms(c.partenza).slice(0, 5),
        errore: `il codice «${c.codice}» c'è già nel progetto o si ripete nella tabella` });
    }
    esito.corse = esito.corse.filter((x) => !(x.codice && doppi.has(x.codice)));
  }
  const avvisi = esito.corse.filter((c) => c.avvisi.length > 0)
    .map((c) => ({ riga: c.riga, linea: c.linea, percorso: c.percorso, partenza: hms(c.partenza).slice(0, 5), avvisi: c.avvisi }));
  const anteprima = {
    righe: righe.length, daCreare: esito.corse.length, errori: esito.errori, avvisi,
    perPercorso: riepilogoTabella(esito),
    modelloDistanze: esito.corse.filter((c) => c.modello === "distanze").length,
  };
  if (simula) { res.json({ simula: true, ...anteprima }); return; }
  if (esito.errori.length > 0) {
    res.status(422).json({ error: `${esito.errori.length} righe non si possono creare: niente è stato scritto`, ...anteprima }); return;
  }

  const tripIds: string[] = [];
  try {
    await conContesto({ registro: "riepilogo" }, () => db.transaction(async (tx) => {
      for (const c of esito.corse) {
        const attributi = JSON.stringify({ categoriesManual: true, origine: "tabella" });
        const ins = c.codice
          ? await tx.execute<any>(sql`
              INSERT INTO ps_trips (project_id, route_id, variant_id, calendar_id, headsign, direction, service_label, attributes, codice)
              VALUES (${projId}::uuid, ${c.routeId}::uuid, ${c.variantId}::uuid, NULL, ${c.headsign}, ${c.direzione},
                      ${c.serviceLabel}, ${attributi}::jsonb, ${c.codice})
              RETURNING id`)
          : await tx.execute<any>(sql`
              INSERT INTO ps_trips (project_id, route_id, variant_id, calendar_id, headsign, direction, service_label, attributes)
              VALUES (${projId}::uuid, ${c.routeId}::uuid, ${c.variantId}::uuid, NULL, ${c.headsign}, ${c.direzione},
                      ${c.serviceLabel}, ${attributi}::jsonb)
              RETURNING id`);
        const tripId: string = ins.rows?.[0]?.id;
        const valori = c.fermate.map((f, i) => ({ seq: i + 1, stop: f.stopId, arr: hms(f.arrivo), dep: hms(f.partenza),
          pu: f.pickup, dof: f.dropOff, tp: f.timepoint }));
        await tx.execute(sql`
          INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time, pickup_type, drop_off_type, timepoint)
          SELECT ${tripId}::uuid, d.seq, d.stop, d.arr, d.dep, d.pu, d.dof, d.tp
            FROM jsonb_to_recordset(${JSON.stringify(valori)}::jsonb)
              AS d(seq int, stop uuid, arr text, dep text, pu int, dof int, tp int)`);
        tripIds.push(tripId);
      }
      const tripsLit = `{${tripIds.join(",")}}`;
      await tx.execute(sql`
        INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid, updated_at)
        SELECT t.tid, d.dtid, true, now()
          FROM unnest(${tripsLit}::uuid[]) AS t(tid)
         CROSS JOIN unnest(${`{${dayTypeIds.join(",")}}`}::uuid[]) AS d(dtid)
        ON CONFLICT (trip_id, day_type_id) DO UPDATE SET is_valid = true, updated_at = now()`);
    }));
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Creazione delle corse fallita" });
    return;
  }
  await logActivity(projId, userId, "trip.from_table", "trip", null,
    { count: tripIds.length, righe: righe.length, distanze: anteprima.modelloDistanze });
  res.status(201).json({ ok: true, creati: tripIds.length, tripIds, ...anteprima });
});

/* ─── CATEGORIE in blocco: sostituisce le categorie del calendario aziendale
 * di N corse in una transazione. categoryIds VUOTO = nessuna categoria: la
 * corsa vale in TUTTE le date del suo giorno-tipo (il caso tipico è il
 * servizio festivo, che deve circolare ogni domenica dell'anno a prescindere
 * dal periodo scolastico). Le corse vengono marcate categoriesManual così
 * l'auto-sync del calendario non ri-deriva le categorie appena tolte;
 * manual:false rimette la corsa sotto l'auto-sync. */
router.post("/planning-studio/projects/:id/trips/set-categories-bulk", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;

  const tripIds: string[] = (Array.isArray(req.body?.tripIds) ? req.body.tripIds : [])
    .map((x: any) => String(x)).filter((x: string) => UUID_RE.test(x));
  if (tripIds.length === 0 || tripIds.length > 1000) {
    res.status(400).json({ error: "tripIds deve contenere 1–1000 id" }); return;
  }
  if (new Set(tripIds).size !== tripIds.length) {
    res.status(400).json({ error: "tripIds contiene duplicati" }); return;
  }
  if (!Array.isArray(req.body?.categoryIds)) {
    res.status(400).json({ error: "categoryIds obbligatorio (array, anche vuoto = nessuna categoria)" }); return;
  }
  const catIds: string[] = req.body.categoryIds.map((x: any) => String(x)).filter((x: string) => UUID_RE.test(x));
  if (catIds.length !== req.body.categoryIds.length) {
    res.status(400).json({ error: "categoryIds contiene id non validi" }); return;
  }
  const manual = req.body.manual !== false;
  // clearCalendar: stacca anche il calendario legacy (calendar_id = NULL) —
  // per corse la cui validità è SOLO la matrice; i valutatori legacy-first
  // altrimenti le giudicano dai flag/date del calendario del vecchio programma.
  const clearCalendar = req.body.clearCalendar === true;
  // clearTripWindows: azzera i vincoli residui d'import che scavalcano
  // matrice e categorie in TUTTI i valutatori per data — la finestra
  // per-corsa (valid_from/valid_to del vecchio programma) e la maschera
  // settimanale in attributes.weekdays. Senza, una corsa riclassificata
  // resta comunque morta oltre la scadenza del programma importato.
  const clearTripWindows = req.body.clearTripWindows === true;

  const idsLit = `{${tripIds.join(",")}}`;
  const ownR = await db.execute<any>(sql`
    SELECT id FROM ps_trips WHERE project_id = ${projId}::uuid AND id = ANY(${idsLit}::uuid[])`);
  const found = new Set<string>((ownR.rows ?? []).map((r: any) => r.id));
  const missing = tripIds.filter(t => !found.has(t));
  if (missing.length > 0) {
    res.status(404).json({ error: `${missing.length} corse non trovate nel progetto`, missing: missing.slice(0, 20) }); return;
  }
  if (catIds.length > 0) {
    const catR = await db.execute<any>(sql`
      SELECT id FROM ps_validity_categories WHERE id = ANY(${`{${catIds.join(",")}}`}::uuid[])`);
    if ((catR.rows ?? []).length !== new Set(catIds).size) {
      res.status(400).json({ error: "categoryIds contiene categorie inesistenti" }); return;
    }
  }

  let windowsCleared = 0;
  let masksCleared = 0;
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM ps_trip_category_validity WHERE trip_id = ANY(${idsLit}::uuid[])`);
    if (catIds.length > 0) {
      await tx.execute(sql`
        INSERT INTO ps_trip_category_validity (trip_id, category_id)
        SELECT t.tid, c.cid
          FROM unnest(${idsLit}::uuid[]) AS t(tid)
         CROSS JOIN unnest(${`{${catIds.join(",")}}`}::uuid[]) AS c(cid)
        ON CONFLICT DO NOTHING
      `);
    }
    await tx.execute(sql`
      UPDATE ps_trips
         SET attributes = COALESCE(attributes, '{}'::jsonb) || ${JSON.stringify({ categoriesManual: manual })}::jsonb
       WHERE id = ANY(${idsLit}::uuid[])
    `);
    if (clearCalendar) {
      await tx.execute(sql`
        UPDATE ps_trips SET calendar_id = NULL WHERE id = ANY(${idsLit}::uuid[])
      `);
    }
    if (clearTripWindows) {
      // I contatori dicono quante corse avevano davvero il vincolo: sono la
      // diagnosi (quante corse erano tagliate fuori da finestra/maschera).
      const winR = await tx.execute<any>(sql`
        UPDATE ps_trips SET valid_from = NULL, valid_to = NULL
         WHERE id = ANY(${idsLit}::uuid[])
           AND (valid_from IS NOT NULL OR valid_to IS NOT NULL)
        RETURNING id
      `);
      windowsCleared = (winR.rows ?? []).length;
      const maskR = await tx.execute<any>(sql`
        UPDATE ps_trips SET attributes = attributes - 'weekdays'
         WHERE id = ANY(${idsLit}::uuid[])
           AND attributes ? 'weekdays'
        RETURNING id
      `);
      masksCleared = (maskR.rows ?? []).length;
    }
  });

  await logActivity(projId, userId, "trip.set_categories_bulk", "trip", tripIds[0],
    { count: tripIds.length, categories: catIds.length, manual, clearCalendar,
      ...(clearTripWindows ? { clearTripWindows, windowsCleared, masksCleared } : {}) });
  res.json({ ok: true, count: tripIds.length, categories: catIds.length, manual, clearCalendar,
    ...(clearTripWindows ? { clearTripWindows, windowsCleared, masksCleared } : {}) });
});

/* ─── IL PERIODO DI UN GIORNO (tappa 6.46) ──────────────────────────────────
 * Le corse col periodo «dal X al X» circolano solo quel giorno: succede quando i
 * calendari di un GTFS che copriva un giorno solo passano nella matrice di
 * validità. Qui si toglie quel periodo a tutte in un colpo (lo propone il
 * controllo di salute). Solo chi modifica il programma; le versioni in
 * esercizio non si toccano (versioniInSolaLettura). */
router.post("/planning-studio/projects/:id/trips/periodo-di-un-giorno/togli", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  if (!UUID_RE.test(String(req.params.id))) { res.status(400).json({ error: "projectId non valido" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  try {
    const corse = await togliPeriodoDiUnGiorno(req.params.id);
    await logActivity(req.params.id, userId, "trip.period_one_day_cleared", "project", req.params.id, { count: corse });
    res.json({ ok: true, corse });
  } catch (e: any) {
    console.error("[ps-trips-ext] periodo di un giorno:", e?.message || e);
    erroreLeggibile(res, 500, "Periodo non tolto");
  }
});

/* ─── RICALCOLA PERCORRENZE (traffico su cadenza ESISTENTE) ────────────────
 * Le corse di una variante hanno già la loro cadenza: qui si RIFANNO i tempi
 * di percorrenza in base ai dati di traffico, senza toccare le partenze.
 * Il profilo per ARCO viene da una CORSA DI RIFERIMENTO (il profilo neutro);
 * ogni altra corsa resta ancorata alla SUA partenza attuale e gli archi del
 * riferimento sono scalati per il coefficiente della fascia oraria in cui il
 * bus entra nell'arco — la stessa matematica di «genera a cadenza».
 * La corsa di riferimento NON viene toccata: così il ricalcolo è ripetibile
 * con coefficienti diversi senza effetti cumulativi.
 *
 * Body: { variantId, referenceTripId, coeffByHour: { [hour]: number },
 *         tripIds?: uuid[] (sottoinsieme; default tutte le corse della variante) } */
router.post("/planning-studio/projects/:id/trips/retime", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;

  const b = req.body ?? {};
  const variantId = String(b.variantId ?? "");
  const referenceTripId = String(b.referenceTripId ?? "");
  if (!UUID_RE.test(variantId)) { res.status(400).json({ error: "variantId non valido" }); return; }
  if (!UUID_RE.test(referenceTripId)) { res.status(400).json({ error: "referenceTripId non valido" }); return; }
  const coeffByHour: Record<number, number> = {};
  if (b.coeffByHour && typeof b.coeffByHour === "object") {
    for (const [h, c] of Object.entries(b.coeffByHour)) {
      const hh = Number(h), cc = Number(c);
      if (Number.isInteger(hh) && hh >= 0 && hh <= 30 && Number.isFinite(cc) && cc > 0.2 && cc < 5) coeffByHour[hh] = cc;
    }
  }
  const onlyTripIds: string[] = (Array.isArray(b.tripIds) ? b.tripIds : [])
    .filter((x: any) => typeof x === "string" && UUID_RE.test(x));

  // Riferimento: corsa della variante con ≥2 stop_times
  const refTripR = await db.execute<any>(sql`
    SELECT id FROM ps_trips
     WHERE id = ${referenceTripId}::uuid AND project_id = ${projId}::uuid AND variant_id = ${variantId}::uuid
     LIMIT 1`);
  if (!refTripR.rows?.[0]) { res.status(404).json({ error: "Corsa di riferimento non trovata nella variante" }); return; }
  const refR = await db.execute<any>(sql`
    SELECT arrival_time, departure_time
      FROM ps_stop_times WHERE trip_id = ${referenceTripId}::uuid ORDER BY stop_seq ASC`);
  const refSts: any[] = refR.rows ?? [];
  if (refSts.length < 2) { res.status(400).json({ error: "La corsa di riferimento non ha orari alle fermate" }); return; }
  const refDep = hmsToSec(refSts[0].departure_time);
  const relArr = refSts.map((st) => hmsToSec(st.arrival_time) - refDep);
  const relDep = refSts.map((st) => hmsToSec(st.departure_time) - refDep);

  // Corse bersaglio: la variante intera (o il sottoinsieme), MAI il riferimento
  const targetsR = await db.execute<any>(sql`
    SELECT t.id,
           (SELECT count(*) FROM ps_stop_times s WHERE s.trip_id = t.id) AS n_st,
           (SELECT s.departure_time FROM ps_stop_times s WHERE s.trip_id = t.id ORDER BY s.stop_seq ASC LIMIT 1) AS dep0
      FROM ps_trips t
     WHERE t.project_id = ${projId}::uuid AND t.variant_id = ${variantId}::uuid
       AND t.id <> ${referenceTripId}::uuid
     ORDER BY dep0 NULLS LAST`);
  let targets: any[] = targetsR.rows ?? [];
  if (onlyTripIds.length > 0) {
    const wanted = new Set(onlyTripIds);
    targets = targets.filter((t) => wanted.has(t.id));
  }
  if (targets.length === 0) { res.status(400).json({ error: "Nessuna corsa da ricalcolare nella variante" }); return; }
  if (targets.length > 500) {
    res.status(400).json({ error: `${targets.length} corse superano il limite di 500: restringi con tripIds` }); return;
  }

  const runTimes = (dep: number): { arr: number[]; dep: number[] } => {
    const n = relArr.length;
    const arr: number[] = new Array(n), depT: number[] = new Array(n);
    arr[0] = dep + relArr[0];
    depT[0] = dep + relDep[0];
    for (let i = 1; i < n; i++) {
      const arcSec = relArr[i] - relDep[i - 1];
      const dwell = relDep[i] - relArr[i];
      const c = coeffByHour[Math.floor(depT[i - 1] / 3600)] ?? 1;
      arr[i] = depT[i - 1] + Math.round(arcSec * c);
      depT[i] = arr[i] + dwell;
    }
    return { arr, dep: depT };
  };

  const doneIds: string[] = [];
  const skippedIds: string[] = [];
  try {
    await db.transaction(async (tx) => {
      for (const t of targets) {
        // pattern diverso dal riferimento (corsa modificata a mano): non si tocca
        if (Number(t.n_st) !== refSts.length || !t.dep0) { skippedIds.push(t.id); continue; }
        const times = runTimes(hmsToSec(t.dep0));
        for (let i = 0; i < refSts.length; i++) {
          await tx.execute(sql`
            UPDATE ps_stop_times
               SET arrival_time = ${secToHms(times.arr[i])}, departure_time = ${secToHms(times.dep[i])}
             WHERE trip_id = ${t.id}::uuid AND stop_seq = ${i + 1}
          `);
        }
        doneIds.push(t.id);
      }
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Ricalcolo fallito" });
    return;
  }

  await logActivity(projId, userId, "trip.retime_traffic", "variant", variantId,
    { count: doneIds.length, skipped: skippedIds.length, referenceTripId });
  res.json({ ok: true, count: doneIds.length, tripIds: doneIds, skippedTripIds: skippedIds });
});

/* ─── ACQUISIRE I TEMPI REALI (SIRI) ─────────────────────────────────────────
 * Gli orari delle corse dell'ambito (una corsa, un percorso, una o più linee)
 * rifatti sui tempi osservati, ora per ora: lo stesso calcolo dell'anteprima
 * (GET timetables/percorrenze-reali/acquisizione), RIFATTO qui sul server —
 * si scrive quello che il calcolo dà, non quello che manda il browser.
 * Le partenze non cambiano. Si scrivono solo le corse elencate in `applica`
 * (fra quelle dell'ambito) e solo le fermate il cui orario cambia.
 *
 * Body: { ambito, tripIds?, variantId?, routeIds?, dayTypeId, valore?, ripiego?,
 *         giorni?, applica: uuid[] } */
router.post("/planning-studio/projects/:id/trips/retime-reale", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;
  const b = req.body ?? {};
  const par = leggiParametri(b);
  if (!par.ok) { res.status(400).json({ error: par.errore }); return; }
  const applica: string[] = Array.isArray(b.applica) ? b.applica.map((x: any) => String(x)) : [];
  if (applica.length === 0 || applica.length > MAX_CORSE_AMBITO || applica.some(x => !UUID_RE.test(x))) {
    res.status(400).json({ error: `applica: da 1 a ${MAX_CORSE_AMBITO} id di corse` }); return;
  }
  try {
    const esito = await calcolaAcquisizione(projId, par.p, await getLatestFeedId(req));
    if (!esito.ok) { res.status(esito.stato).json({ error: esito.errore }); return; }
    const scritto = await scriviAcquisizione(esito.a, applica);
    await logActivity(projId, userId, "trip.retime_reale", "project", projId, {
      ...scritto, ambito: par.p.ambito, dayTypeId: par.p.dayTypeId, tipoGiorno: esito.a.osservazione.tipoGiorno,
      valore: par.p.valore, ripiego: par.p.ripiego, giorni: par.p.giorni,
      variantId: par.p.variantId ?? undefined, linee: par.p.routeIds.length || undefined,
    });
    res.json({ ok: true, ...scritto });
  } catch (e: any) {
    console.error("[ps-trips-ext] tempi reali:", e?.message || e);
    erroreLeggibile(res, 500, "Tempi reali non scritti");
  }
});

/* ─── PROTOTIPI PER I PERCORSI SENZA CORSE ─────────────────────────────────
 * Caso d'uso: import GTFS con TUTTE le corse poi cancellate (o percorsi
 * disegnati a mano). Le varianti restano senza alcuna corsa: manca il template
 * da cui far partire «Genera a cadenza».
 *
 * Questo endpoint crea automaticamente una CORSA ZERO (prototipo) per OGNI
 * variante del progetto che ha ≥2 fermate e NESSUNA corsa. I tempi per arco
 * sono calcolati dalle distanze (shape_dist_traveled se coerente, altrimenti
 * Haversine da lat/lon) a una velocità commerciale di default; gli orari sono
 * ancorati a 00:00 (è un prototipo: nessun orario reale, non genera km, escluso
 * dalle UDP) e la validità è impostata a feriale. Da qui l'utente genera le
 * corse reali con «Genera a cadenza».
 *
 * Body (tutti opzionali): { variantIds?, speedKmh=18, dwellSec=0, dayTypeCode="feriale" }
 * ──────────────────────────────────────────────────────────────────────── */
router.post("/planning-studio/projects/:id/trips/prototype-missing", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;

  const speedKmh = Math.min(120, Math.max(3, Number(req.body?.speedKmh) || 18));
  const dwellSec = Math.min(600, Math.max(0, Math.round(Number(req.body?.dwellSec) || 0)));
  const dayTypeCode = typeof req.body?.dayTypeCode === "string" && req.body.dayTypeCode.trim()
    ? req.body.dayTypeCode.trim() : "feriale";
  const restrict: string[] | null = Array.isArray(req.body?.variantIds)
    ? req.body.variantIds.filter((x: any) => UUID_RE.test(String(x))) : null;
  const restrictLit = restrict && restrict.length ? `{${restrict.join(",")}}` : null;

  // varianti del progetto con ≥2 fermate e NESSUNA corsa
  const cand = await db.execute(sql`
    SELECT v.id, v.route_id, v.name, v.headsign, v.direction
      FROM ps_route_variants v
     WHERE v.project_id = ${projId}::uuid
       ${restrictLit ? sql`AND v.id = ANY(${restrictLit}::uuid[])` : sql``}
       AND (SELECT count(*) FROM ps_variant_stops vs WHERE vs.variant_id = v.id) >= 2
       AND NOT EXISTS (SELECT 1 FROM ps_trips t WHERE t.variant_id = v.id AND t.project_id = ${projId}::uuid)
     ORDER BY v.name`);
  const variants: any[] = (cand as any).rows ?? [];
  if (variants.length === 0) { res.json({ ok: true, created: 0, tripIds: [], variants: [] }); return; }

  // feriale: day-type custom del progetto se esiste, altrimenti globale
  const dtR = await db.execute(sql`
    SELECT id FROM ps_day_types
     WHERE code = ${dayTypeCode} AND (project_id = ${projId}::uuid OR project_id IS NULL)
     ORDER BY (project_id IS NOT NULL) DESC LIMIT 1`);
  const dayTypeId: string | null = (dtR as any).rows?.[0]?.id ?? null;

  const mps = Math.max(1, speedKmh * 1000 / 3600);
  const hms = (s: number) => {
    const t = Math.max(0, Math.round(s));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), ss = t % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  };
  const R = 6371000, rad = (d: number) => d * Math.PI / 180;

  const createdTripIds: string[] = [];
  const perVariant: { variantId: string; name: string; tripId: string; stops: number; giroMin: number }[] = [];

  await db.transaction(async (tx) => {
    for (const v of variants) {
      const sr = await tx.execute(sql`
        SELECT vs.seq, vs.stop_id, vs.timepoint, vs.shape_dist_traveled AS sdt, s.lat, s.lon
          FROM ps_variant_stops vs JOIN ps_stops s ON s.id = vs.stop_id
         WHERE vs.variant_id = ${v.id}::uuid ORDER BY vs.seq`);
      const st: any[] = (sr as any).rows ?? [];
      if (st.length < 2) continue;

      // distanze cumulate: shape_dist_traveled se valido e monotòno, altrimenti Haversine
      const sdt = st.map(r => (r.sdt == null ? null : Number(r.sdt)));
      const sdtOk = sdt.every(d => d != null && Number.isFinite(d))
        && sdt.every((d, i) => i === 0 || (d as number) >= (sdt[i - 1] as number))
        && (sdt[sdt.length - 1] as number) > (sdt[0] as number);
      const cum: number[] = [0];
      if (sdtOk) {
        const base = sdt[0] as number;
        for (let i = 0; i < st.length; i++) cum[i] = (sdt[i] as number) - base;
      } else {
        for (let i = 1; i < st.length; i++) {
          const a = st[i - 1], b = st[i];
          const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
          const hv = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
          cum[i] = cum[i - 1] + 2 * R * Math.atan2(Math.sqrt(hv), Math.sqrt(1 - hv));
        }
      }
      // tempi ancorati a 00:00 (arco ≥ 30s), sosta solo alle fermate intermedie
      const arr: number[] = [0], dep: number[] = [0];
      for (let i = 1; i < st.length; i++) {
        const arcSec = Math.max(30, Math.round((cum[i] - cum[i - 1]) / mps));
        arr[i] = dep[i - 1] + arcSec;
        dep[i] = (i === st.length - 1) ? arr[i] : arr[i] + dwellSec;
      }

      const ins = await tx.execute(sql`
        INSERT INTO ps_trips (project_id, route_id, variant_id, calendar_id, headsign, direction, attributes)
        VALUES (${projId}::uuid, ${v.route_id}::uuid, ${v.id}::uuid, NULL,
                ${v.headsign ?? null}, ${v.direction ?? 0}, ${JSON.stringify({ prototype: true })}::jsonb)
        RETURNING id`);
      const tripId: string = (ins as any).rows?.[0]?.id;
      let seq = 1;
      for (let i = 0; i < st.length; i++) {
        await tx.execute(sql`
          INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time, timepoint)
          VALUES (${tripId}::uuid, ${seq}, ${String(st[i].stop_id)}::uuid,
                  ${hms(arr[i])}, ${hms(dep[i])}, ${st[i].timepoint ?? 1})`);
        seq++;
      }
      createdTripIds.push(tripId);
      perVariant.push({ variantId: v.id, name: v.name, tripId, stops: st.length, giroMin: Math.round(arr[st.length - 1] / 60) });
    }
  });

  // validità feriale: best-effort FUORI transazione (un errore sulla matrice
  // di validità non deve far abortire la creazione dei prototipi).
  if (dayTypeId && createdTripIds.length) {
    try {
      const lit = `{${createdTripIds.join(",")}}`;
      await db.execute(sql`
        INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid)
        SELECT tid, ${dayTypeId}::uuid, true FROM unnest(${lit}::uuid[]) AS tid
        ON CONFLICT DO NOTHING`);
    } catch { /* matrice validità non ancora inizializzata sul progetto */ }
  }

  await logActivity(projId, userId, "trip.prototype_missing", "trip", null, { created: createdTripIds.length });
  res.status(201).json({ ok: true, created: createdTripIds.length, tripIds: createdTripIds, variants: perVariant });
});

/* ─── UNIFICA CORSE GEMELLE (merge-twins) ─────────────────────────────────
 * Dopo un import GTFS la stessa partenza (stesso percorso, stessi orari a tutte
 * le fermate, stesso headsign) può esistere come PIÙ corse, una per service_id
 * (es. lun-ven + sabato). Sono un artefatto dell'import: nel modello a valle
 * (matrice di validità + UDP) una sola corsa può valere su più giorni, e la
 * UDP la distribuisce da sola sui vari tipi-giorno.
 *
 * Fondere è corretto E sicuro purché la corsa fusa punti a un CALENDARIO
 * UNIONE (lun-ven ∪ sabato = lun-sab): così restano coerenti la
 * materializzazione UDP→feed (service = calendar_id → pattern ps_calendars),
 * la sync categorie (usa il pattern del calendario) e le UDP.
 *
 * ?dryRun=1 (o body.dryRun) → SOLO anteprima, nessuna scrittura.
 * ────────────────────────────────────────────────────────────────────────── */
router.post("/planning-studio/projects/:id/trips/merge-twins", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;
  const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true" || req.body?.dryRun === true;
  const routeId = typeof req.body?.routeId === "string" && UUID_RE.test(req.body.routeId) ? req.body.routeId : null;

  // 1. Corse candidate (attive, non prototipo) + orari
  const tripsR = await db.execute<any>(sql`
    SELECT t.id, t.variant_id, t.calendar_id, t.headsign, t.short_name, t.direction,
           to_char(t.valid_from,'YYYY-MM-DD') AS valid_from,
           to_char(t.valid_to,'YYYY-MM-DD') AS valid_to,
           t.attributes, t.created_at
      FROM ps_trips t
     WHERE t.project_id = ${projId}::uuid
       AND COALESCE(t.is_active, true) = true
       AND COALESCE((t.attributes->>'prototype')::boolean, false) = false
       ${routeId ? sql`AND t.route_id = ${routeId}::uuid` : sql``}
     ORDER BY t.created_at ASC, t.id ASC
  `);
  const trips: any[] = tripsR.rows ?? [];
  if (trips.length === 0) { res.json({ dryRun, groups: [], tripsBefore: 0, tripsAfter: 0, removed: 0 }); return; }

  const tripIds = trips.map(t => t.id);
  const stR = await db.execute<any>(sql`
    SELECT trip_id, stop_seq, stop_id, arrival_time, departure_time
      FROM ps_stop_times
     WHERE trip_id = ANY(${`{${tripIds.join(",")}}`}::uuid[])
     ORDER BY trip_id, stop_seq ASC
  `);
  const stByTrip = new Map<string, string[]>();
  for (const r of stR.rows ?? []) {
    const arr = stByTrip.get(r.trip_id) ?? [];
    arr.push(`${r.stop_id}@${String(r.arrival_time).slice(0, 8)}/${String(r.departure_time).slice(0, 8)}`);
    stByTrip.set(r.trip_id, arr);
  }

  // Categorie di validità (calendario aziendale) per corsa → per mostrare nel
  // preview l'UNIONE che risulterà sulla corsa fusa.
  const catByTrip = new Map<string, Array<{ name: string; code: string; color: string | null }>>();
  {
    const tcR = await db.execute<any>(sql`
      SELECT tc.trip_id, c.name, c.code, c.color
        FROM ps_trip_category_validity tc
        JOIN ps_validity_categories c ON c.id = tc.category_id
       WHERE tc.trip_id = ANY(${`{${tripIds.join(",")}}`}::uuid[])`);
    for (const r of tcR.rows ?? []) {
      const arr = catByTrip.get(r.trip_id) ?? [];
      arr.push({ name: r.name, code: r.code, color: r.color });
      catByTrip.set(r.trip_id, arr);
    }
  }

  // 2. Raggruppa per FIRMA: variante + headsign + orari esatti a tutte le fermate
  const groups = new Map<string, any[]>();
  for (const t of trips) {
    const sts = stByTrip.get(t.id);
    if (!sts || sts.length < 2) continue; // senza orari non è gemella affidabile
    const sig = `${t.variant_id}|${(t.headsign ?? "").trim().toLowerCase()}|${sts.join(">")}`;
    const arr = groups.get(sig) ?? [];
    arr.push(t);
    groups.set(sig, arr);
  }
  const mergeGroups = [...groups.values()].filter(g => g.length >= 2);

  // 3. Calendari sorgente (pattern effettivo per l'unione)
  const calIds = new Set<string>();
  for (const g of mergeGroups) for (const t of g) if (t.calendar_id) calIds.add(t.calendar_id);
  const calById = new Map<string, any>();
  if (calIds.size > 0) {
    const cR = await db.execute<any>(sql`
      SELECT id, monday, tuesday, wednesday, thursday, friday, saturday, sunday,
             to_char(start_date,'YYYY-MM-DD') AS start_date, to_char(end_date,'YYYY-MM-DD') AS end_date
        FROM ps_calendars WHERE id = ANY(${`{${[...calIds].join(",")}}`}::uuid[])
    `);
    for (const c of cR.rows ?? []) calById.set(c.id, c);
  }
  // giorni-settimana EFFETTIVI dei calendari "solo date" (flag tutti false ma
  // con calendar_dates): senza questo la maschera unione uscirebbe vuota per i
  // feed GTFS a date → la corsa fusa perderebbe TUTTI i giorni.
  const dowByCal = new Map<string, boolean[]>();
  if (calIds.size > 0) {
    const dR = await db.execute<any>(sql`
      SELECT calendar_id, EXTRACT(ISODOW FROM date)::int AS isodow
        FROM ps_calendar_dates
       WHERE calendar_id = ANY(${`{${[...calIds].join(",")}}`}::uuid[]) AND exception_type = 1
       GROUP BY calendar_id, EXTRACT(ISODOW FROM date)
    `);
    for (const r of dR.rows ?? []) {
      const arr = dowByCal.get(r.calendar_id) ?? [false, false, false, false, false, false, false];
      arr[(Number(r.isodow) - 1) % 7] = true; // ISODOW 1=Lun … 7=Dom → idx 0..6
      dowByCal.set(r.calendar_id, arr);
    }
  }
  const DOW = ["monday","tuesday","wednesday","thursday","friday","saturday","sunday"] as const;
  const WD_LABEL = ["Lun","Mar","Mer","Gio","Ven","Sab","Dom"];
  /** copertura settimanale EFFETTIVA di una corsa: maschera esplicita, oppure
   *  flag del calendario, oppure giorni dei calendar_dates, oppure tutti. */
  const effWeekdaysOf = (t: any): boolean[] => {
    const m = (t.attributes as any)?.weekdays;
    if (Array.isArray(m) && m.length === 7) return m.map((x: any) => x !== false);
    const c = t.calendar_id ? calById.get(t.calendar_id) : null;
    if (c) {
      const flags = DOW.map(d => !!c[d]);
      if (flags.some(Boolean)) return flags;
      const dow = dowByCal.get(t.calendar_id);
      if (dow && dow.some(Boolean)) return dow;
    }
    return [true, true, true, true, true, true, true]; // nessuna info → non restringere
  };

  // costruisce la descrizione del gruppo + il piano di unione
  const plans = mergeGroups.map(g => {
    const primary = g[0]; // già ordinato per created_at, id
    const others = g.slice(1);
    // effWd = copertura settimanale EFFETTIVA unione (per la maschera della
    // corsa fusa; mai tutta spenta). calFlags = solo FLAG dei calendari (per il
    // calendario-unione, così i feed a date restano a date, non diventano
    // settimanali). minStart/maxEnd/anyCal per il calendario-unione.
    const effWd = [false, false, false, false, false, false, false];
    const calFlags = [false, false, false, false, false, false, false];
    let minStart: string | null = null, maxEnd: string | null = null;
    let anyCal = false;
    const srcCalIds = new Set<string>();
    for (const t of g) {
      effWeekdaysOf(t).forEach((on, i) => { if (on) effWd[i] = true; });
      const c = t.calendar_id ? calById.get(t.calendar_id) : null;
      if (!c) continue;
      anyCal = true;
      srcCalIds.add(t.calendar_id);
      DOW.forEach((d, i) => { if (c[d]) calFlags[i] = true; });
      if (c.start_date && (!minStart || c.start_date < minStart)) minStart = c.start_date;
      if (c.end_date && (!maxEnd || c.end_date > maxEnd)) maxEnd = c.end_date;
    }
    // periodo di validità corsa (valid_from/to): null in QUALSIASI sorgente = illimitato
    const anyNullFrom = g.some(t => !t.valid_from);
    const anyNullTo = g.some(t => !t.valid_to);
    const vFrom = anyNullFrom ? null : g.map(t => t.valid_from).sort()[0];
    const vTo = anyNullTo ? null : g.map(t => t.valid_to).sort().slice(-1)[0];
    const st0 = stByTrip.get(primary.id)![0];
    const dep = st0.split("@")[1]?.split("/")[1]?.slice(0, 5) ?? "";
    // unione categorie di validità di tutte le corse del gruppo (dedup per codice)
    const catMap = new Map<string, { name: string; code: string; color: string | null }>();
    for (const t of g) for (const c of catByTrip.get(t.id) ?? []) if (!catMap.has(c.code)) catMap.set(c.code, c);
    const unionCategories = [...catMap.values()].sort((a, b) => a.name.localeCompare(b.name, "it"));
    return {
      primaryId: primary.id,
      unionCategories,
      removeIds: others.map(t => t.id),
      variantId: primary.variant_id,
      headsign: primary.headsign,
      departure: dep,
      count: g.length,
      unionWeekdays: effWd,
      calFlags,
      srcCalIds: [...srcCalIds].sort(),
      unionWeekdaysLabel: effWd.map((on, i) => on ? WD_LABEL[i] : null).filter(Boolean).join(" "),
      unionStart: minStart, unionEnd: maxEnd, anyCal,
      validFrom: vFrom, validTo: vTo,
    };
  });

  if (dryRun) {
    res.json({
      dryRun: true,
      groups: plans,
      tripsBefore: trips.length,
      tripsAfter: trips.length - plans.reduce((s, p) => s + p.removeIds.length, 0),
      removed: plans.reduce((s, p) => s + p.removeIds.length, 0),
    });
    return;
  }

  // 4. APPLICA in transazione
  let removed = 0;
  const unionCalCache = new Map<string, string>(); // firma pattern+range → calendarId
  await db.transaction(async (tx) => {
    for (const p of plans) {
      const srcCalIds = p.srcCalIds;
      let unionCalId: string | null = null;

      if (p.anyCal) {
        // riusa lo stesso calendario-unione per gruppi con gli STESSI calendari
        // sorgente (evita di crearne uno per ogni gruppo)
        const sigCal = srcCalIds.join(",");
        unionCalId = unionCalCache.get(sigCal) ?? null;
        if (!unionCalId) {
          const ins = await tx.execute<any>(sql`
            INSERT INTO ps_calendars (project_id, code, name, monday, tuesday, wednesday,
                                      thursday, friday, saturday, sunday, start_date, end_date)
            VALUES (${projId}::uuid, ${`U-${p.calFlags.map(b => b ? 1 : 0).join("")}-${p.departure.replace(":", "")}`}, ${"Unione corse gemelle"},
                    ${p.calFlags[0]}, ${p.calFlags[1]}, ${p.calFlags[2]}, ${p.calFlags[3]},
                    ${p.calFlags[4]}, ${p.calFlags[5]}, ${p.calFlags[6]},
                    ${p.unionStart ?? p.validFrom ?? "2020-01-01"}::date, ${p.unionEnd ?? p.validTo ?? "2030-12-31"}::date)
            RETURNING id
          `);
          unionCalId = ins.rows[0].id;
          unionCalCache.set(sigCal, unionCalId!);
          // union delle eccezioni-calendario (calendar_dates) delle sorgenti
          if (srcCalIds.length > 0) {
            await tx.execute(sql`
              INSERT INTO ps_calendar_dates (calendar_id, date, exception_type)
              SELECT ${unionCalId}::uuid, date, MIN(exception_type)
                FROM ps_calendar_dates
               WHERE calendar_id = ANY(${`{${srcCalIds.join(",")}}`}::uuid[])
               GROUP BY date
              ON CONFLICT (calendar_id, date) DO NOTHING
            `);
          }
        }
      }

      const removeLit = `{${p.removeIds.join(",")}}`;
      // union ps_trip_day_validity (is_valid=true da QUALSIASI sorgente)
      await tx.execute(sql`
        INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid)
        SELECT ${p.primaryId}::uuid, day_type_id, true
          FROM ps_trip_day_validity
         WHERE trip_id = ANY(${removeLit}::uuid[]) AND is_valid = true
         GROUP BY day_type_id
        ON CONFLICT (trip_id, day_type_id) DO UPDATE SET is_valid = true
      `);
      // union ps_trip_category_validity
      await tx.execute(sql`
        INSERT INTO ps_trip_category_validity (trip_id, category_id)
        SELECT ${p.primaryId}::uuid, category_id
          FROM ps_trip_category_validity
         WHERE trip_id = ANY(${removeLit}::uuid[])
         GROUP BY category_id
        ON CONFLICT (trip_id, category_id) DO NOTHING
      `);
      // union eccezioni corsa (add vince: MIN(exception_type) → 1 se presente)
      await tx.execute(sql`
        INSERT INTO ps_trip_exceptions (trip_id, date, exception_type, reason)
        SELECT ${p.primaryId}::uuid, date, MIN(exception_type), NULL
          FROM ps_trip_exceptions
         WHERE trip_id = ANY(${removeLit}::uuid[])
         GROUP BY date
        ON CONFLICT (trip_id, date) DO NOTHING
      `);
      // aggiorna la primaria: calendario-unione, periodo più ampio, maschera
      // settimanale = copertura EFFETTIVA unione. Se (caso degenere) fosse
      // tutta spenta, RIMUOVE la chiave weekdays così la corsa NON perde i
      // giorni (ricade su calendario + validità per tipo-giorno).
      const maskOk = p.unionWeekdays.some(Boolean);
      const attrExpr = maskOk
        ? sql`COALESCE(attributes, '{}'::jsonb) || ${JSON.stringify({ weekdays: p.unionWeekdays })}::jsonb`
        : sql`COALESCE(attributes, '{}'::jsonb) - 'weekdays'`;
      await tx.execute(sql`
        UPDATE ps_trips
           SET calendar_id = COALESCE(${unionCalId}::uuid, calendar_id),
               valid_from = ${p.validFrom}::date,
               valid_to = ${p.validTo}::date,
               attributes = ${attrExpr},
               updated_at = now()
         WHERE id = ${p.primaryId}::uuid
      `);
      // elimina le corse fuse (dalla 0010 le loro categorie le porta via la chiave esterna; la pulizia esplicita resta)
      await tx.execute(sql`DELETE FROM ps_trip_category_validity WHERE trip_id = ANY(${removeLit}::uuid[])`);
      await tx.execute(sql`DELETE FROM ps_trips WHERE id = ANY(${removeLit}::uuid[]) AND project_id = ${projId}::uuid`);
      removed += p.removeIds.length;
    }
  });

  await logActivity(projId, userId, "trip.merge_twins", "trip", null, { groups: plans.length, removed });
  res.json({
    dryRun: false,
    groups: plans,
    tripsBefore: trips.length,
    tripsAfter: trips.length - removed,
    removed,
  });
});

/* ─── SDOPPIA PER VALIDITÀ (split-categories) ──────────────────────────────
 * Una corsa valida in più categorie (es. Scuole Aperte + Scuole Chiuse) non può
 * avere due orari diversi. Per spostare l'orario SOLO in una delle validità va
 * SDOPPIATA: si crea una copia identica (stesso orario) a cui si assegnano le
 * categorie scelte, togliendole all'originale. Da lì, nel TTD, si sposta la
 * copia a un altro orario in modo indipendente.
 *
 * Body: { categoryIds: string[] } — le categorie da spostare sulla NUOVA corsa.
 * Vincolo: 1 ≤ scelte < totali (spostarle TUTTE lascerebbe l'originale senza
 * validità = "vale in ogni periodo", che non è ciò che si vuole).
 * ──────────────────────────────────────────────────────────────────────── */
router.post("/planning-studio/projects/:id/trips/:tripId/split-categories", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }
  const projId = req.params.id;
  const tripId = String(req.params.tripId || "");
  if (!UUID_RE.test(tripId)) { res.status(400).json({ error: "tripId non valido" }); return; }
  const catIds: string[] = Array.isArray(req.body?.categoryIds)
    ? req.body.categoryIds.map((x: any) => String(x)).filter((x: string) => UUID_RE.test(x)) : [];
  if (catIds.length === 0) { res.status(400).json({ error: "categoryIds obbligatorio" }); return; }

  const own = await db.execute<any>(sql`SELECT 1 FROM ps_trips WHERE id = ${tripId}::uuid AND project_id = ${projId}::uuid LIMIT 1`);
  if (!own.rows?.length) { res.status(404).json({ error: "corsa non trovata nel progetto" }); return; }

  const curR = await db.execute<any>(sql`SELECT category_id FROM ps_trip_category_validity WHERE trip_id = ${tripId}::uuid`);
  const cur = new Set<string>((curR.rows ?? []).map((r: any) => r.category_id));
  const move = catIds.filter(c => cur.has(c));
  if (move.length === 0) { res.status(400).json({ error: "Le categorie scelte non sono assegnate a questa corsa" }); return; }
  if (move.length >= cur.size) { res.status(400).json({ error: "Non puoi spostare TUTTE le categorie: la corsa originale resterebbe senza validità" }); return; }

  const moveLit = `{${move.join(",")}}`;
  let newTripId = "";
  await db.transaction(async (tx) => {
    // copia riga corsa (tutte le colonne tranne id/created_at → prese da schema).
    // Nemmeno il codice stabile (PR 3.1): è unico nel progetto, e la copia è
    // un'altra corsa: ne riceve uno nuovo dal default della colonna. gtfs_id
    // invece si copia: dice da quale corsa del file vengono tutte e due.
    const colsR = await tx.execute<any>(sql`
      SELECT column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name='ps_trips'
         AND column_name NOT IN ('id','created_at','codice') ORDER BY ordinal_position`);
    const cols: string[] = colsR.rows.map((r: any) => r.column_name);
    const ins = await tx.execute<any>(sql`
      INSERT INTO ps_trips (id, ${sql.raw(cols.join(", "))})
      SELECT gen_random_uuid(), ${sql.raw(cols.join(", "))} FROM ps_trips WHERE id = ${tripId}::uuid
      RETURNING id`);
    newTripId = ins.rows[0].id;
    await tx.execute(sql`
      INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time, pickup_type, drop_off_type, timepoint, shape_dist_traveled)
      SELECT ${newTripId}::uuid, stop_seq, stop_id, arrival_time, departure_time, pickup_type, drop_off_type, timepoint, shape_dist_traveled
        FROM ps_stop_times WHERE trip_id = ${tripId}::uuid`);
    await tx.execute(sql`
      INSERT INTO ps_trip_day_validity (trip_id, day_type_id, is_valid)
      SELECT ${newTripId}::uuid, day_type_id, is_valid FROM ps_trip_day_validity WHERE trip_id = ${tripId}::uuid
      ON CONFLICT DO NOTHING`);
    // eccezioni della corsa (best-effort: la copia eredita le stesse date)
    await tx.execute(sql`
      INSERT INTO ps_trip_exceptions (trip_id, date, exception_type, reason)
      SELECT ${newTripId}::uuid, date, exception_type, reason FROM ps_trip_exceptions WHERE trip_id = ${tripId}::uuid
      ON CONFLICT DO NOTHING`);
    // categorie: le scelte vanno alla NUOVA corsa e si tolgono dall'originale
    await tx.execute(sql`
      INSERT INTO ps_trip_category_validity (trip_id, category_id)
      SELECT ${newTripId}::uuid, tid FROM unnest(${moveLit}::uuid[]) AS tid
      ON CONFLICT DO NOTHING`);
    await tx.execute(sql`
      DELETE FROM ps_trip_category_validity WHERE trip_id = ${tripId}::uuid AND category_id = ANY(${moveLit}::uuid[])`);
    // Sdoppiare è una curatela manuale: proteggi entrambe le corse dall'auto-sync
    // del calendario, altrimenti le categorie verrebbero ri-derivate e rifuse.
    await tx.execute(sql`
      UPDATE ps_trips
         SET attributes = COALESCE(attributes, '{}'::jsonb) || '{"categoriesManual":true}'::jsonb
       WHERE id IN (${tripId}::uuid, ${newTripId}::uuid)`);
  });

  await logActivity(projId, userId, "trip.split_categories", "trip", tripId, { newTripId, moved: move.length });
  res.status(201).json({ ok: true, newTripId, moved: move.length });
});

/* ─── Eccezioni date ─── */

router.get("/planning-studio/projects/:id/trips/:tripId/exceptions", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, false);
  if (!proj) { res.status(404).json({ error: "project not found" }); return; }

  const r = await db.execute(sql`
    SELECT trip_id, date, exception_type, reason
      FROM ps_trip_exceptions
     WHERE trip_id = ${req.params.tripId}::uuid
     ORDER BY date ASC
  `);
  const rows: any[] = (r as any).rows ?? [];
  res.json({
    exceptions: rows.map(e => ({
      tripId: e.trip_id,
      date: e.date,
      exceptionType: e.exception_type,
      reason: e.reason,
    })),
  });
});

router.post("/planning-studio/projects/:id/trips/:tripId/exceptions", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }

  const { date, exceptionType = 2, reason = null } = req.body ?? {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "date YYYY-MM-DD required" }); return;
  }
  if (exceptionType !== 1 && exceptionType !== 2) {
    res.status(400).json({ error: "exceptionType must be 1 (added) or 2 (removed)" }); return;
  }

  await db.execute(sql`
    INSERT INTO ps_trip_exceptions (trip_id, date, exception_type, reason)
    VALUES (${req.params.tripId}::uuid, ${date}, ${exceptionType}, ${reason})
    ON CONFLICT (trip_id, date) DO UPDATE
      SET exception_type = EXCLUDED.exception_type,
          reason = EXCLUDED.reason
  `);
  // le eccezioni cambiano i giorni di circolazione → categorie da risincronizzare
  await db.execute(sql`UPDATE ps_trips SET updated_at = now() WHERE id = ${req.params.tripId}::uuid`);
  await logActivity(req.params.id, userId, "trip.exception.add", "trip", req.params.tripId, { date, exceptionType });
  res.status(201).json({ ok: true });
});

router.delete("/planning-studio/projects/:id/trips/:tripId/exceptions/:date", async (req, res): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const proj = await loadProject(req.params.id, userId, true);
  if (!proj) { res.status(403).json({ error: "no write access" }); return; }

  const date = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "date YYYY-MM-DD required" }); return;
  }
  await db.execute(sql`
    DELETE FROM ps_trip_exceptions
     WHERE trip_id = ${req.params.tripId}::uuid AND date = ${date}
  `);
  await db.execute(sql`UPDATE ps_trips SET updated_at = now() WHERE id = ${req.params.tripId}::uuid`);
  await logActivity(req.params.id, userId, "trip.exception.remove", "trip", req.params.tripId, { date });
  res.json({ ok: true });
});

export default router;
