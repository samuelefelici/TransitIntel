/**
 * PlannerStudio — DB master del servizio (L1-L5).
 *
 * A differenza di /planning (simulazione di scenari sopra un feed GTFS read-only),
 * PlannerStudio è il database canonico del servizio: fermate, percorsi (shapes),
 * linee + varianti, orari, calendari di validità.
 *
 * Architettura:
 *   - tabelle ps_*  (planning studio) e la vista ps_variants: le fanno le
 *     migrazioni (lib/db/migrations).
 *   - condivisione progetti: stesso pattern di scheduling_projects
 *     (owner + ps_project_members + ps_project_activity_log).
 *   - snap routing stile Google Maps via OSRM pubblico, con cache server-side
 *     (tabella ps_route_snap_cache) per evitare di sbattere sul rate limit.
 *   - tutto il routing è montato sotto /api/planning-studio/*.
 *
 * Tutte le rotte sono protette da requireAuth (montato globalmente in routes/index.ts).
 */
import type { Request, Response } from "express";
import { lunghezzaDellaGeometria } from "./km-programmati";
import { Router, type IRouter } from "express";
import { createHash } from "node:crypto";
import { db } from "@workspace/db";
import { AssegnaGestore, assegnaGestore, erroreGestore, gestoriDelProgramma, RifiutoGestori } from "./gestori-store";
import { conContesto, contestoDb, inSistema } from "@workspace/db/contesto";
import { sql } from "drizzle-orm";
import { withVia, viaDelGiro } from "./agent-context";
import { mettiInEsercizio, AttivazioneRifiutata } from "./esercizio-porta";
import { copiaProgetto, cancellaProgetto } from "./progetto-copie";
import { creaVersione, cancellaVersioneDelFeed } from "./versioni-pubblicate";
import { richiedeDiritto } from "./auth";
import { realignStopTimes, type SeqStop, type StopTimeRow } from "./variant-stop-times-sync";
import { normalizzaWaypoints } from "./waypoints-tracciato";
import { ricalcaTratto, elencaRicalchi, coordinateValide, verificaTracciato, type TracciatoCandidato } from "./ricalca-tratto";
import { ancoraAllAsse, trattePerTappe, type LngLat } from "./asse-fermate";
import { erroreLeggibile } from "../middlewares/errori-interni";
import { normalizzaColore } from "./colore-linea";
import {
  verificaAllineamento, raggioValido, senzaToken, vettore, MAX_FERMATE, SPOSTAMENTO_MAX_M,
  type EsitoFermata, type FermataProgetto,
} from "./allineamento-fermate";

/* ════════════════════════════════════════════════════════════
 *  Helpers
 * ════════════════════════════════════════════════════════════ */
const UUID_RE = /^[0-9a-f-]{36}$/i;
const HHMMSS_RE = /^\d{1,2}:[0-5]\d:[0-5]\d$/;

function badId(res: Response, what = "ID") {
  res.status(400).json({ error: `${what} non valido` });
}

function rowToProject(r: any) {
  return {
    id: r.id,
    ownerUserId: r.owner_user_id,
    name: r.name,
    description: r.description,
    isShared: !!r.is_shared,
    sourceFeedId: r.source_feed_id,
    sourceFeedLabel: r.source_feed_label,
    agencyName: r.agency_name,
    agencyUrl: r.agency_url,
    agencyTimezone: r.agency_timezone,
    defaultLang: r.default_lang,
    schedulingProjectId: r.scheduling_project_id,
    status: r.status,
    lastOpenedAt: r.last_opened_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ownerEmail: r.owner_email ?? undefined,
    ownerFullName: r.owner_full_name ?? undefined,
    memberCount: r.member_count != null ? Number(r.member_count) : undefined,
    // Se my_role è null l'accesso è di sola lettura (es. programma operativo
    // visibile a tutti): mai assumere "owner" come fallback.
    myRole: r.my_role ?? "viewer",
    counts: r.counts ?? undefined,
    unitCount: r.unit_count != null ? Number(r.unit_count) : undefined,
    materializedFeedId: r.materialized_feed_id ?? null,
    materializedAt: r.materialized_at ?? null,
    // "Programma di esercizio operativo": il feed materializzato è quello attivo
    isOperational: r.is_operational != null ? !!r.is_operational : undefined,
  };
}

function rowToStop(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    // il codice stabile (PR 3.1): lo stesso nelle copie del programma, quello del GTFS esportato
    codice: r.codice,
    code: r.code,
    name: r.name,
    description: r.description,
    lat: Number(r.lat),
    lon: Number(r.lon),
    zoneId: r.zone_id,
    locationType: r.location_type,
    parentStation: r.parent_station,
    wheelchairBoarding: r.wheelchair_boarding,
    platformCode: r.platform_code,
    attributes: r.attributes ?? {},
    clusterId: r.cluster_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToRoute(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    codice: r.codice,
    code: r.code,
    shortName: r.short_name,
    longName: r.long_name,
    description: r.description,
    routeType: r.route_type,
    color: r.color,
    textColor: r.text_color,
    agencyId: r.agency_id,
    sortOrder: r.sort_order,
    attributes: r.attributes ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    variantCount: r.variant_count != null ? Number(r.variant_count) : undefined,
  };
}

function rowToVariant(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    routeId: r.route_id,
    name: r.name,
    code: r.code ?? null,
    direction: r.direction,
    headsign: r.headsign,
    isDefault: !!r.is_default,
    attributes: r.attributes ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    stopCount: r.stop_count != null ? Number(r.stop_count) : undefined,
    hasShape: r.has_shape != null ? !!r.has_shape : undefined,
  };
}

function rowToShape(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    variantId: r.variant_id,
    mode: r.mode,
    geometry: r.geometry,
    waypoints: normalizzaWaypoints(r.waypoints),
    distanceM: r.distance_m != null ? Number(r.distance_m) : null,
    durationS: r.duration_s != null ? Number(r.duration_s) : null,
    updatedAt: r.updated_at,
  };
}

function rowToCalendar(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    code: r.code,
    name: r.name,
    monday: r.monday, tuesday: r.tuesday, wednesday: r.wednesday,
    thursday: r.thursday, friday: r.friday,
    saturday: r.saturday, sunday: r.sunday,
    startDate: r.start_date,
    endDate: r.end_date,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToTrip(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    codice: r.codice,
    routeId: r.route_id,
    variantId: r.variant_id,
    calendarId: r.calendar_id,
    // headsign della corsa, con fallback a quello del percorso (dopo import
    // GTFS spesso vive solo sulla variante) — così la colonna non resta vuota
    headsign: r.headsign ?? r.variant_headsign ?? null,
    // orario di partenza (primo stop_time) quando la query lo seleziona
    firstDeparture: r.first_departure ?? null,
    shortName: r.short_name,
    direction: r.direction,
    blockId: r.block_id,
    attributes: r.attributes ?? {},
    validFrom: r.valid_from ?? null,
    validTo: r.valid_to ?? null,
    isActive: r.is_active === undefined ? true : !!r.is_active,
    serviceLabel: r.service_label ?? null,
    createdAt: r.created_at,
  };
}

/** Carica progetto se l'utente è owner o membro. Espone `my_role`. */
async function loadProjectAccessible(id: string, userId: string): Promise<any | null> {
  const r = await db.execute(sql`
    SELECT p.*,
           CASE WHEN p.owner_user_id = ${userId}::uuid THEN 'owner'
                ELSE pm.role END AS my_role
      FROM ps_projects p
      LEFT JOIN ps_project_members pm
             ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.id = ${id}::uuid
       AND (
         p.owner_user_id = ${userId}::uuid
         OR pm.user_id IS NOT NULL
         OR (p.materialized_feed_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM gtfs_feeds gf
                          WHERE gf.id = p.materialized_feed_id AND gf.is_active = true))
       )
     LIMIT 1
  `);
  return (r as any).rows?.[0] ?? (r as any)[0] ?? null;
}

function isOwner(row: any, userId: string): boolean {
  return row?.owner_user_id === userId;
}

function canWrite(row: any): boolean {
  return row?.my_role === "owner" || row?.my_role === "editor";
}

async function logActivity(
  projectId: string,
  userId: string,
  action: string,
  opts: { targetType?: string; targetId?: string; payload?: any } = {}
): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO ps_project_activity_log (project_id, user_id, action, target_type, target_id, payload)
      VALUES (${projectId}::uuid, ${userId}::uuid, ${action},
              ${opts.targetType ?? null}, ${opts.targetId ?? null},
              ${JSON.stringify(withVia(opts.payload))}::jsonb)
    `);
  } catch (e: any) {
    console.warn("[ps activity-log] insert failed:", e?.message || e);
  }
}

/** Middleware-like: risolve :id e mette req._project + verifica accesso. */
async function requireProject(req: Request, res: Response): Promise<any | null> {
  const id = String(req.params.id || "");
  if (!UUID_RE.test(id)) { badId(res, "ID progetto"); return null; }
  const proj = await loadProjectAccessible(id, req.user!.id);
  if (!proj) { res.status(404).json({ error: "Progetto non trovato o non accessibile" }); return null; }
  return proj;
}

/** Anti-IDOR: verifica che il record figlio (:variantId/:tripId/:calId) appartenga
 * DAVVERO al progetto dell'URL. requireProject autorizza solo il progetto: senza
 * questo check un id figlio di un altro progetto passerebbe le scritture. */
async function childInProject(
  table: "ps_route_variants" | "ps_trips" | "ps_calendars",
  childId: string,
  projectId: string,
): Promise<boolean> {
  const r = await db.execute(sql`
    SELECT 1 FROM ${sql.raw(table)}
     WHERE id = ${childId}::uuid AND project_id = ${projectId}::uuid
     LIMIT 1
  `);
  return !!((r as any).rows?.[0] ?? (r as any)[0]);
}

/* ════════════════════════════════════════════════════════════
 *  Router
 * ════════════════════════════════════════════════════════════ */
const router: IRouter = Router();

router.use((req, res, next) => {
  if (!req.user) { res.status(401).json({ error: "Non autenticato" }); return; }
  next();
});

/* ────────────────────────────────────────────────────────────
 *  PROGETTI
 * ──────────────────────────────────────────────────────────── */

// GET /api/planning-studio/projects — lista progetti accessibili
router.get("/planning-studio/projects", async (req, res) => {
  const userId = req.user!.id;
  const r = await db.execute(sql`
    SELECT p.*,
           u.email AS owner_email,
           u.full_name AS owner_full_name,
           (SELECT count(*)::int FROM ps_project_members pm2 WHERE pm2.project_id = p.id) AS member_count,
           (SELECT count(*)::int FROM ps_validity_units vu WHERE vu.project_id = p.id) AS unit_count,
           CASE WHEN p.owner_user_id = ${userId}::uuid THEN 'owner'
                ELSE pm.role END AS my_role,
           (p.materialized_feed_id IS NOT NULL AND COALESCE(f.is_active, false)) AS is_operational
      FROM ps_projects p
      LEFT JOIN users u ON u.id = p.owner_user_id
      LEFT JOIN gtfs_feeds f ON f.id = p.materialized_feed_id
      LEFT JOIN ps_project_members pm
             ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.owner_user_id = ${userId}::uuid
        OR pm.user_id IS NOT NULL
        OR (p.materialized_feed_id IS NOT NULL AND COALESCE(f.is_active, false))
     ORDER BY is_operational DESC, p.updated_at DESC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({ projects: rows.map(rowToProject) });
});

// POST /api/planning-studio/projects
router.post("/planning-studio/projects", async (req, res): Promise<void> => {
  const userId = req.user!.id;
  const { name, description, agencyName, agencyTimezone, schedulingProjectId } = req.body || {};
  if (typeof name !== "string" || name.trim().length === 0) {
    res.status(400).json({ error: "Nome obbligatorio" }); return;
  }
  const r = await db.execute(sql`
    INSERT INTO ps_projects (owner_user_id, name, description, agency_name, agency_timezone, scheduling_project_id)
    VALUES (${userId}::uuid, ${name.trim()}, ${description ?? null},
            ${agencyName ?? null}, ${agencyTimezone ?? "Europe/Rome"},
            ${schedulingProjectId ?? null})
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(row.id, userId, "ps.project.create", { payload: { name } });
  res.json({ project: rowToProject({ ...row, my_role: "owner" }) });
});

/* POST /api/planning-studio/projects/:id/duplicate — copia profonda del
 * progetto, in un progetto nuovo dell'utente. Che cosa si copia e come: in
 * lib/progetto-copie.ts (copiaProgetto), la stessa copia delle versioni
 * pubblicate (PR 3.3). */
router.post("/planning-studio/projects/:id/duplicate", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const userId = req.user!.id;
  const src = proj.id as string;
  const name = typeof req.body?.name === "string" && req.body.name.trim()
    ? req.body.name.trim() : `${proj.name} (copia)`;

  try {
    const newId = await db.transaction((tx) => copiaProgetto(tx, src, { nome: name, proprietario: userId }));

    await logActivity(newId, userId, "ps.project.duplicate", { targetId: newId, payload: { from: src, name } });
    const nr = await db.execute<any>(sql`SELECT *, 'owner' AS my_role FROM ps_projects WHERE id = ${newId}::uuid`);
    res.json({ project: rowToProject(nr.rows[0]) });
  } catch (e: any) {
    // il testo dell'errore del database (query e parametri) resta nel log, non va a chi chiama
    req.log?.error?.({ err: e?.cause?.message ?? e?.message, src }, "duplicazione progetto fallita");
    erroreLeggibile(res, 500, "Duplicazione fallita: riprova, e se si ripete avvisa chi gestisce Cerbero");
  }
});

export { idDellaCopia } from "./progetto-copie";

/* POST /api/planning-studio/projects/:id/activate — "Metti in esercizio".
 *
 * Il flusso aziendale prevede più programmi di esercizio ma UNO SOLO operativo:
 * questo endpoint promuove il feed materializzato del progetto a feed attivo
 * (is_active + is_default esclusivi su gtfs_feeds). Da quel momento tutto il
 * resto del sistema — Sala Operativa, AVM Caronte, GTFS-RT, tariffe — risolve
 * automaticamente questo feed (getLatestFeedId / ORDER BY is_active DESC).
 */
/** Mette in esercizio il feed già materializzato di un progetto, tutto in una
 *  transazione (PR 3.2): il feed di prima del progetto si archivia, il
 *  puntatore del progetto passa al nuovo, e la porta unica
 *  (lib/esercizio-porta.ts) accende il nuovo, spegne tutti gli altri e scrive
 *  lo storico. Se una cosa fallisce non cambia niente: il programma di prima
 *  resta in esercizio. La usano l'attivazione immediata e il giro di quelle
 *  programmate; `dopo` gira nella stessa transazione. */
async function completaAttivazione(
  projectId: string, feedId: string, userId: string | null,
  dopo?: (tx: { execute: (q: any) => Promise<any> }) => Promise<unknown>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE gtfs_feeds
         SET is_active = false, is_default = false, archived_at = now()
       WHERE id = (SELECT materialized_feed_id FROM ps_projects WHERE id = ${projectId}::uuid)
         AND id <> ${feedId}::uuid
    `);
    await tx.execute(sql`
      UPDATE ps_projects
         SET materialized_feed_id = ${feedId}::uuid, materialized_at = now()
       WHERE id = ${projectId}::uuid
    `);
    await mettiInEsercizio(tx, { feedId, progettoId: projectId, utenteId: userId });
    if (dopo) await dopo(tx);
  });
}

/** Rimuove l'eventuale attivazione programmata del progetto e il suo feed
 *  pre-costruito (non referenziato da nulla finché non scatta la decorrenza). */
async function clearPendingActivation(projectId: string, opts?: { keepFeedId?: string }): Promise<void> {
  try {
    const r = await db.execute<any>(sql`
      DELETE FROM ps_pending_activations WHERE project_id = ${projectId}::uuid
      RETURNING feed_id`);
    const oldFeed: string | undefined = r.rows?.[0]?.feed_id;
    if (oldFeed && oldFeed !== opts?.keepFeedId) {
      // e la sua versione pubblicata (PR 3.3): la programmazione non c'è più
      await cancellaVersioneDelFeed(oldFeed).catch((e: any) => console.warn("[planning-studio] versione programmata non tolta:", e?.message));
      await db.execute(sql`
        DELETE FROM gtfs_feeds
         WHERE id = ${oldFeed}::uuid
           AND COALESCE(is_active, false) = false
           AND id NOT IN (SELECT materialized_feed_id FROM ps_projects WHERE materialized_feed_id IS NOT NULL)
      `);
    }
  } catch { /* tabella assente su DB legacy */ }
}

/* Runner delle ATTIVAZIONI PROGRAMMATE: quando arriva la decorrenza, completa
 * lo switch che l'attivazione immediata fa subito — archivia il feed
 * d'esercizio precedente, aggiorna il puntatore del progetto, promuove il feed
 * pre-costruito e scrive lo storico. Girato a bootstrap e ogni 5 minuti. */
export async function processPendingActivations(): Promise<void> {
  let rows: any[] = [];
  try {
    const r = await db.execute<any>(sql`
      SELECT id, project_id, feed_id, user_id, via FROM ps_pending_activations
       WHERE effective_from <= CURRENT_DATE
       ORDER BY effective_from, created_at`);
    rows = r.rows ?? [];
  } catch (e: any) {
    // tabella assente su DB legacy: niente da fare. Ogni altro errore va detto,
    // altrimenti le attivazioni programmate smettono di scattare in silenzio
    if ((e?.code ?? e?.cause?.code) !== "42P01") console.error("[planning-studio] attivazioni programmate non leggibili:", e?.message);
    return;
  }
  for (const p of rows) {
    // scrive come chi ha programmato l'attivazione (cerbero.attore, PR 2.9) e dal
    // suo canale: un'attivazione programmata da Argos resta di Argos (PR 2.11)
    await conContesto({ attore: p.user_id ?? "", via: viaDelGiro(p.via) }, async () => {
      try {
        const fe = await db.execute<any>(sql`SELECT 1 FROM gtfs_feeds WHERE id = ${p.feed_id}::uuid`);
        if (!fe.rows?.length) {
          // feed pre-costruito sparito (cancellato a mano): pending non eseguibile
          console.warn("[planning-studio] attivazione programmata senza feed, rimossa:", p.project_id);
          await db.execute(sql`DELETE FROM ps_pending_activations WHERE id = ${p.id}::uuid`);
          return;
        }
        // la versione pubblicata nasce con la programmazione (PR 3.3); per
        // quelle programmate prima, si fa adesso, dal progetto com'è oggi
        await creaVersione(p.project_id, p.feed_id);
        // tutto o niente (PR 3.2): archivio del feed di prima del progetto,
        // puntatore, porta unica (feed acceso e storico), programmazione tolta
        await completaAttivazione(p.project_id, p.feed_id, p.user_id ?? null,
          (tx) => tx.execute(sql`DELETE FROM ps_pending_activations WHERE id = ${p.id}::uuid`));
        await logActivity(p.project_id, p.user_id ?? p.project_id, "ps.project.activate.scheduled", {
          targetType: "feed", targetId: p.feed_id,
        }).catch(() => { /* best-effort */ });
        console.log("[planning-studio] attivazione programmata eseguita:", p.project_id, "→ feed", p.feed_id);
      } catch (e: any) {
        console.error("[planning-studio] attivazione programmata fallita (riprovo al prossimo giro):", e?.message);
      }
    });
  }
}
// bootstrap + controllo periodico (il modulo viene importato una volta sola)
setTimeout(() => { void inSistema("timer:attivazioni", processPendingActivations); }, 15_000);
setInterval(() => { void inSistema("timer:attivazioni", processPendingActivations); }, 5 * 60 * 1000);

/* Mettere in esercizio cambia il programma che leggono AVM, tariffe e turni
 * per tutta l'azienda: oltre a modificare il progetto serve la scrittura su
 * «Pubblicazione degli orari» (PR 3.2). Lo stesso per annullare
 * un'attivazione programmata. */
router.post("/planning-studio/projects/:id/activate", richiedeDiritto("pubblicazione_orari"), async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti (serve owner/editor)" }); return; }

  // Decorrenza opzionale: 'YYYY-MM-DD'. Assente o non futura → attivazione
  // immediata (comportamento storico). Futura → si materializza SUBITO lo
  // snapshot (validato, congelato) ma lo switch avviene alla data indicata.
  const effRaw = typeof req.body?.effectiveFrom === "string" ? req.body.effectiveFrom.trim() : "";
  if (effRaw && !/^\d{4}-\d{2}-\d{2}$/.test(effRaw)) {
    res.status(400).json({ error: "effectiveFrom non valida (atteso YYYY-MM-DD)" }); return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const scheduled = !!effRaw && effRaw > today;

  // "Metti in esercizio" materializza SEMPRE l'INTERO programma (tutte le corse
  // attive). Il feed nuovo nasce STANDALONE (non tocca né il puntatore né il
  // feed in esercizio); lo switch lo fa completaAttivazione in una
  // transazione: subito, o alla decorrenza dal giro delle programmate. Prima,
  // nel percorso immediato, la materializzazione archiviava e spegneva il feed
  // di prima PRIMA che il nuovo fosse acceso: se l'accensione falliva,
  // l'azienda restava senza programma in esercizio.
  let feedId: string;
  try {
    const { materializePsToFeed } = await import("./planning-studio-materialize");
    const r = await materializePsToFeed(proj.id, req.user!.id, { replaceFeedId: null, updateProjectPointer: false });
    feedId = r.feedId;
  } catch (e: any) {
    req.log?.error?.({ err: e?.message, projectId: proj.id }, "materializzazione in attivazione fallita");
    res.status(500).json({ error: `Materializzazione fallita: ${e?.message ?? "errore"}` });
    return;
  }

  /* la versione pubblicata (PR 3.3): la copia congelata del programma che
   * stampa orari e link pubblici leggeranno, al posto della bozza */
  try {
    await creaVersione(proj.id, feedId);
  } catch (e: any) {
    req.log?.error?.({ err: e?.cause?.message ?? e?.message, projectId: proj.id }, "versione pubblicata non creata");
    erroreLeggibile(res, 500, "Messa in esercizio non riuscita: non è stato possibile fissare la versione pubblicata. Il programma di prima resta in esercizio");
    return;
  }

  if (scheduled) {
    // sostituisce l'eventuale programmazione precedente (e il suo feed pre-costruito)
    await clearPendingActivation(proj.id, { keepFeedId: feedId });
    try {
      await db.execute(sql`
        INSERT INTO ps_pending_activations (project_id, feed_id, user_id, effective_from, via)
        VALUES (${proj.id}::uuid, ${feedId}::uuid, ${req.user!.id}::uuid, ${effRaw}::date, ${contestoDb.getStore()?.via ?? null})
        ON CONFLICT (project_id) DO UPDATE
          SET feed_id = EXCLUDED.feed_id, user_id = EXCLUDED.user_id,
              effective_from = EXCLUDED.effective_from, via = EXCLUDED.via, created_at = now()
      `);
    } catch (e: any) {
      res.status(500).json({ error: `Programmazione fallita: ${e?.message ?? "errore"}` }); return;
    }
    await logActivity(proj.id, req.user!.id, "ps.project.activate.schedule", {
      targetType: "feed", targetId: feedId,
      payload: { name: proj.name, effectiveFrom: effRaw },
    });
    res.json({ ok: true, feedId, scheduledFor: effRaw });
    return;
  }

  // IMMEDIATO: un'attivazione adesso supera qualunque programmazione in sospeso
  await clearPendingActivation(proj.id, { keepFeedId: feedId });
  try {
    await completaAttivazione(proj.id, feedId, req.user!.id);
  } catch (e: any) {
    await cancellaVersioneDelFeed(feedId).catch(() => undefined);
    if (e instanceof AttivazioneRifiutata) { res.status(e.stato).json({ error: e.message }); return; }
    req.log?.error?.({ err: e?.cause?.message ?? e?.message, projectId: proj.id }, "messa in esercizio fallita");
    erroreLeggibile(res, 500, "Messa in esercizio non riuscita: il programma di prima resta in esercizio. Riprova, e se si ripete avvisa chi gestisce Cerbero");
    return;
  }
  await logActivity(proj.id, req.user!.id, "ps.project.activate", {
    targetType: "feed", targetId: feedId,
    payload: { name: proj.name },
  });
  res.json({ ok: true, feedId });
});

/* DELETE /api/planning-studio/projects/:id/activations/pending — annulla la
 * attivazione programmata (e il suo feed pre-costruito). */
router.delete("/planning-studio/projects/:id/activations/pending", richiedeDiritto("pubblicazione_orari"), async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti (serve owner/editor)" }); return; }
  await clearPendingActivation(proj.id);
  await logActivity(proj.id, req.user!.id, "ps.project.activate.unschedule", { targetId: proj.id });
  res.json({ ok: true });
});

/* GET /api/planning-studio/projects/:id/activations — storico "in esercizio".
 * Risponde a "cosa era in produzione il giorno X": ogni riga è un periodo di
 * esercizio [activated_at, deactivated_at) con il feed archiviato collegato
 * (i feed d'esercizio rimpiazzati vengono ARCHIVIATI, non più cancellati). */
router.get("/planning-studio/projects/:id/activations", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  try {
    const r = await db.execute<any>(sql`
      SELECT l.id, l.feed_id, l.user_id,
             to_char(l.activated_at,   'YYYY-MM-DD"T"HH24:MI:SSZ') AS activated_at,
             to_char(l.deactivated_at, 'YYYY-MM-DD"T"HH24:MI:SSZ') AS deactivated_at,
             f.filename, f.feed_start_date, f.feed_end_date,
             COALESCE(f.is_active, false) AS feed_is_active,
             (f.archived_at IS NOT NULL) AS feed_archived,
             (f.id IS NULL) AS feed_deleted
        FROM ps_activation_log l
        LEFT JOIN gtfs_feeds f ON f.id = l.feed_id
       WHERE l.project_id = ${proj.id}::uuid
       ORDER BY l.activated_at DESC
    `);
    // attivazione PROGRAMMATA in sospeso (decorrenza futura), se presente
    let pending: any = null;
    try {
      const pr = await db.execute<any>(sql`
        SELECT feed_id, user_id, to_char(effective_from, 'YYYY-MM-DD') AS effective_from,
               to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SSZ') AS created_at
          FROM ps_pending_activations WHERE project_id = ${proj.id}::uuid LIMIT 1`);
      const p = pr.rows?.[0];
      if (p) pending = { feedId: p.feed_id, userId: p.user_id, effectiveFrom: p.effective_from, createdAt: p.created_at };
    } catch { /* tabella assente su DB legacy */ }
    res.json({
      pending,
      activations: (r.rows as any[]).map((x) => ({
        id: x.id, feedId: x.feed_id, userId: x.user_id,
        activatedAt: x.activated_at, deactivatedAt: x.deactivated_at,
        feed: x.feed_deleted ? null : {
          filename: x.filename, startDate: x.feed_start_date, endDate: x.feed_end_date,
          isActive: !!x.feed_is_active, archived: !!x.feed_archived,
        },
      })),
    });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// GET /api/planning-studio/projects/:id — dettaglio + counts
router.get("/planning-studio/projects/:id", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const c = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM ps_stops WHERE project_id = ${proj.id}::uuid) AS stops,
      (SELECT count(*)::int FROM ps_routes WHERE project_id = ${proj.id}::uuid) AS routes,
      (SELECT count(*)::int FROM ps_route_variants WHERE project_id = ${proj.id}::uuid) AS variants,
      (SELECT count(*)::int FROM ps_trips WHERE project_id = ${proj.id}::uuid) AS trips,
      (SELECT count(*)::int FROM ps_calendars WHERE project_id = ${proj.id}::uuid) AS calendars
  `);
  const counts: any = (c as any).rows?.[0] ?? (c as any)[0] ?? {};
  // touch last_opened_at
  await db.execute(sql`UPDATE ps_projects SET last_opened_at = now() WHERE id = ${proj.id}::uuid`);
  res.json({ project: rowToProject({ ...proj, counts }) });
});

// PATCH /api/planning-studio/projects/:id
router.patch("/planning-studio/projects/:id", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const userId = req.user!.id;
  const { name, description, agencyName, agencyUrl, agencyTimezone, defaultLang,
          status, isShared, schedulingProjectId } = req.body || {};
  const sets: any[] = [];
  if (name !== undefined) sets.push(sql`name = ${name}`);
  if (description !== undefined) sets.push(sql`description = ${description}`);
  if (agencyName !== undefined) sets.push(sql`agency_name = ${agencyName}`);
  if (agencyUrl !== undefined) sets.push(sql`agency_url = ${agencyUrl}`);
  if (agencyTimezone !== undefined) sets.push(sql`agency_timezone = ${agencyTimezone}`);
  if (defaultLang !== undefined) sets.push(sql`default_lang = ${defaultLang}`);
  if (status !== undefined) sets.push(sql`status = ${status}`);
  if (schedulingProjectId !== undefined) sets.push(sql`scheduling_project_id = ${schedulingProjectId}`);
  if (isShared !== undefined) {
    if (!isOwner(proj, userId)) { res.status(403).json({ error: "Solo l'owner può cambiare la condivisione" }); return; }
    sets.push(sql`is_shared = ${!!isShared}`);
  }
  if (sets.length === 0) { res.json({ ok: true, noop: true }); return; }
  sets.push(sql`updated_at = now()`);
  const assignments = sql.join(sets, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_projects SET ${assignments} WHERE id = ${proj.id}::uuid RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, userId, "ps.project.update",
    { payload: { fields: Object.keys(req.body || {}) } });
  res.json({ project: rowToProject({ ...row, my_role: proj.my_role }) });
});

// DELETE /api/planning-studio/projects/:id (owner, o chiunque se il progetto è ORFANO)
router.delete("/planning-studio/projects/:id", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!isOwner(proj, req.user!.id)) {
    // Progetti VECCHI: se l'owner non esiste più nel sistema (account rimosso,
    // import storici) il progetto sarebbe ineliminabile per sempre → chi lo
    // vede può eliminarlo. Se l'owner esiste, 403 ma dicendo CHI è.
    const rOwner = await db.execute<any>(sql`
      SELECT email FROM users WHERE id = ${proj.owner_user_id}::uuid LIMIT 1
    `);
    const owner = (rOwner as any).rows?.[0];
    if (owner) {
      res.status(403).json({ error: `Solo l'owner può eliminare (owner: ${owner.email ?? "altro utente"})` });
      return;
    }
    req.log?.warn({ projectId: proj.id }, "progetto ORFANO (owner inesistente): eliminazione consentita");
  }
  try {
    await db.transaction((tx) => cancellaProgetto(tx, proj.id));
  } catch (e: any) {
    // FK violation (23503): di' QUALE tabella blocca invece del 500 muto. Con
    // l'ordine di cancellaProgetto può bloccare solo una riga che NON è di
    // questo progetto e punta a una sua fermata, a un suo percorso o a un suo
    // tipo di giorno. La transazione è annullata: non si è cancellato niente.
    const cause = e?.cause ?? e;
    if (cause?.code === "23503") {
      req.log?.error({ constraint: cause.constraint, table: cause.table, detail: cause.detail },
        "DELETE progetto PS bloccata da FK");
      res.status(409).json({
        error: `Impossibile eliminare: dati collegati in "${cause.table ?? "?"}" ` +
               `(vincolo ${cause.constraint ?? "?"}). Segnala questo messaggio per il fix.`,
      });
      return;
    }
    throw e;
  }
  res.json({ ok: true });
});

/* ────────────────────────────────────────────────────────────
 *  CONDIVISIONE — membri + activity log
 * ──────────────────────────────────────────────────────────── */

router.get("/planning-studio/projects/:id/members", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const r = await db.execute(sql`
    SELECT pm.user_id, pm.role, pm.added_at, u.email, u.full_name
      FROM ps_project_members pm
      LEFT JOIN users u ON u.id = pm.user_id
     WHERE pm.project_id = ${proj.id}::uuid
     ORDER BY pm.added_at ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  // Includiamo l'owner come primo elemento "virtuale".
  const own = await db.execute(sql`
    SELECT id, email, full_name FROM users WHERE id = ${proj.owner_user_id}::uuid LIMIT 1
  `);
  const ownerRow: any = (own as any).rows?.[0] ?? (own as any)[0];
  const members = [
    {
      userId: proj.owner_user_id,
      role: "owner" as const,
      email: ownerRow?.email ?? null,
      fullName: ownerRow?.full_name ?? null,
      addedAt: proj.created_at,
    },
    ...rows.map(r => ({
      userId: r.user_id,
      role: r.role,
      email: r.email,
      fullName: r.full_name,
      addedAt: r.added_at,
    })),
  ];
  res.json({ members });
});

router.post("/planning-studio/projects/:id/members", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!isOwner(proj, req.user!.id)) { res.status(403).json({ error: "Solo l'owner può aggiungere membri" }); return; }
  const { userId, role } = req.body || {};
  if (typeof userId !== "string" || !UUID_RE.test(userId)) { res.status(400).json({ error: "userId mancante" }); return; }
  if (userId === proj.owner_user_id) { res.status(400).json({ error: "L'owner è già membro" }); return; }
  const safeRole = role === "viewer" ? "viewer" : "editor";
  await db.execute(sql`
    INSERT INTO ps_project_members (project_id, user_id, role, added_by)
    VALUES (${proj.id}::uuid, ${userId}::uuid, ${safeRole}, ${req.user!.id}::uuid)
    ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role
  `);
  await db.execute(sql`UPDATE ps_projects SET is_shared = true WHERE id = ${proj.id}::uuid`);
  await logActivity(proj.id, req.user!.id, "ps.member.add", { targetId: userId, payload: { role: safeRole } });
  res.json({ ok: true });
});

router.delete("/planning-studio/projects/:id/members/:userId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!isOwner(proj, req.user!.id)) { res.status(403).json({ error: "Solo l'owner può rimuovere membri" }); return; }
  const uid = String(req.params.userId);
  if (!UUID_RE.test(uid)) { badId(res, "userId"); return; }
  await db.execute(sql`
    DELETE FROM ps_project_members WHERE project_id = ${proj.id}::uuid AND user_id = ${uid}::uuid
  `);
  await logActivity(proj.id, req.user!.id, "ps.member.remove", { targetId: uid });
  res.json({ ok: true });
});

router.get("/planning-studio/projects/:id/activity", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const limit = Math.min(parseInt(String(req.query.limit || "50"), 10) || 50, 500);
  const r = await db.execute(sql`
    SELECT a.*, u.email AS user_email, u.full_name AS user_full_name
      FROM ps_project_activity_log a
      LEFT JOIN users u ON u.id = a.user_id
     WHERE a.project_id = ${proj.id}::uuid
     ORDER BY a.at DESC
     LIMIT ${limit}
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({
    activity: rows.map(r => ({
      id: r.id, action: r.action,
      targetType: r.target_type, targetId: r.target_id,
      payload: r.payload ?? {},
      at: r.at,
      userId: r.user_id,
      userEmail: r.user_email,
      userFullName: r.user_full_name,
      // Attribuzione: "argos"/"argos:mcp" se la modifica l'ha fatta l'agente
      // (col token dell'utente), null se è stata fatta a mano dall'operatore.
      via: r.payload?.via ?? null,
    })),
  });
});

/* ────────────────────────────────────────────────────────────
 *  L1 — FERMATE
 * ──────────────────────────────────────────────────────────── */

router.get("/planning-studio/projects/:id/stops", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const r = await db.execute(sql`
    SELECT * FROM ps_stops WHERE project_id = ${proj.id}::uuid
     ORDER BY name ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({ stops: rows.map(rowToStop) });
});

router.post("/planning-studio/projects/:id/stops", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const { code, name, description, lat, lon, zoneId, locationType,
          parentStation, wheelchairBoarding, platformCode, attributes } = req.body || {};
  if (typeof name !== "string" || name.trim().length === 0) {
    res.status(400).json({ error: "name obbligatorio" }); return;
  }
  const la = Number(lat), lo = Number(lon);
  if (!isFinite(la) || !isFinite(lo)) { res.status(400).json({ error: "lat/lon non validi" }); return; }
  const r = await db.execute(sql`
    INSERT INTO ps_stops (project_id, code, name, description, lat, lon, zone_id,
                          location_type, parent_station, wheelchair_boarding, platform_code, attributes)
    VALUES (${proj.id}::uuid, ${code ?? null}, ${name.trim()}, ${description ?? null},
            ${la}, ${lo}, ${zoneId ?? null},
            ${locationType ?? 0},
            ${parentStation ?? null},
            ${wheelchairBoarding ?? 0},
            ${platformCode ?? null},
            ${JSON.stringify(attributes ?? {})}::jsonb)
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.stop.create", { targetId: row.id, payload: { name: row.name } });
  res.json({ stop: rowToStop(row) });
});

// Bulk insert (utile per import) — body: { stops: [...] }
router.post("/planning-studio/projects/:id/stops/bulk", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const list: any[] = Array.isArray(req.body?.stops) ? req.body.stops : [];
  if (list.length === 0) { res.json({ inserted: 0 }); return; }
  if (list.length > 10000) { res.status(400).json({ error: "massimo 10000 fermate per richiesta" }); return; }
  let inserted = 0;
  /* tutte o nessuna, e nel registro delle modifiche un riepilogo invece di una riga per fermata (PR 2.10) */
  await conContesto({ registro: "riepilogo" }, () => db.transaction(async (tx) => {
    for (const s of list) {
      const la = Number(s.lat), lo = Number(s.lon);
      if (!s?.name || !isFinite(la) || !isFinite(lo)) continue;
      await tx.execute(sql`
        INSERT INTO ps_stops (project_id, code, name, lat, lon, zone_id, location_type, attributes)
        VALUES (${proj.id}::uuid, ${s.code ?? null}, ${String(s.name)},
                ${la}, ${lo}, ${s.zoneId ?? null}, ${s.locationType ?? 0},
                ${JSON.stringify(s.attributes ?? {})}::jsonb)
      `);
      inserted++;
    }
  }));
  await logActivity(proj.id, req.user!.id, "ps.stop.bulk", { payload: { inserted } });
  res.json({ inserted });
});

/* ── Le fermate rispetto alla cartografia ─────────────────────────────────
 * Le fermate importate non sempre cadono sul simbolo disegnato sulla mappa
 * (Mapbox Streets v8, la stessa dell'editor). Qui si misura lo scarto e, solo
 * su richiesta esplicita di chi può scrivere, si spostano sul simbolo.
 * Calcolo e regole in lib/allineamento-fermate.ts. */

async function recuperaMapbox(url: string): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`Mapbox ha risposto ${r.status}`);
  return r.json();
}

const rigaFermata = (x: any): FermataProgetto => ({
  id: String(x.id), codice: x.codice != null ? String(x.codice) : (x.code != null ? String(x.code) : null),
  nome: String(x.name ?? ""), lat: Number(x.lat), lon: Number(x.lon),
});

/** Le fermate da controllare: quelle di una variante (nell'ordine di
 *  percorrenza, ognuna una volta) oppure un elenco di id. Mai tutto il
 *  progetto: ogni fermata è una chiamata a Mapbox. */
async function fermateDaControllare(
  projectId: string, b: any,
): Promise<{ fermate: FermataProgetto[] } | { status: number; errore: string; mancanti?: string[] }> {
  const variantId = typeof b.variantId === "string" && UUID_RE.test(b.variantId) ? b.variantId : null;
  const ids: string[] = Array.isArray(b.stopIds) ? b.stopIds.map((x: any) => String(x)) : [];
  if (b.variantId != null && !variantId) return { status: 400, errore: "variantId non valido" };
  if (ids.some(x => !UUID_RE.test(x))) return { status: 400, errore: "stopIds: solo id di fermate (uuid)" };
  if (!variantId && ids.length === 0) return { status: 400, errore: "indica variantId (le fermate di un percorso) oppure stopIds" };
  let righe: any[] = [];
  if (variantId) {
    if (!(await childInProject("ps_route_variants", variantId, projectId))) {
      return { status: 404, errore: "Percorso non trovato in questo progetto" };
    }
    const r = await db.execute(sql`
      SELECT s.id, s.codice, s.code, s.name, s.lat, s.lon
        FROM ps_variant_stops vs
        JOIN ps_stops s ON s.id = vs.stop_id AND s.project_id = ${projectId}::uuid
       WHERE vs.variant_id = ${variantId}::uuid
       ORDER BY vs.seq
    `);
    righe = (r as any).rows ?? (r as any) ?? [];
  }
  const unici = [...new Set(ids)];
  if (unici.length > 0) {
    if (unici.length > MAX_FERMATE) return { status: 400, errore: `massimo ${MAX_FERMATE} fermate per controllo` };
    const r = await db.execute(sql`
      SELECT id, codice, code, name, lat, lon FROM ps_stops
       WHERE project_id = ${projectId}::uuid AND id = ANY(${`{${unici.join(",")}}`}::uuid[])
    `);
    const trovate: any[] = (r as any).rows ?? (r as any) ?? [];
    const presenti = new Set(trovate.map(t => String(t.id)));
    const mancanti = unici.filter(x => !presenti.has(x));
    if (mancanti.length) return { status: 404, errore: "fermate non di questo progetto", mancanti: mancanti.slice(0, 10) };
    const perId = new Map(trovate.map(t => [String(t.id), t]));
    righe = righe.concat(unici.map(x => perId.get(x)));
  }
  const viste = new Set<string>();
  const fermate: FermataProgetto[] = [];
  for (const x of righe) {
    const f = rigaFermata(x);
    if (viste.has(f.id) || !Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
    viste.add(f.id);
    fermate.push(f);
  }
  if (fermate.length > MAX_FERMATE) return { status: 400, errore: `massimo ${MAX_FERMATE} fermate per controllo` };
  return { fermate };
}

const arrotonda = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
function esitoLeggibile(e: EsitoFermata) {
  const a = e.abbinamento;
  return {
    stopId: e.stopId, codice: e.codice, nome: e.nome, lat: e.lat, lon: e.lon, esito: e.esito,
    ...(a ? {
      mappa: { lat: a.mappa.lat, lon: a.mappa.lon, nome: a.mappa.nome },
      scartoM: arrotonda(a.distanzaM), direzione: a.direzione, gradi: Math.round(a.gradi),
      estM: arrotonda(a.estM), nordM: arrotonda(a.nordM),
      alternativa: a.alternativa
        ? { lat: a.alternativa.lat, lon: a.alternativa.lon, nome: a.alternativa.nome, scartoM: arrotonda(a.alternativa.distanzaM) }
        : null,
    } : {}),
    ...(e.errore ? { errore: e.errore } : {}),
  };
}

/** POST /planning-studio/projects/:id/stops/allineamento
 *  body: { variantId?: uuid, stopIds?: uuid[], raggioM?: 10–80 (default 40) }
 *  Per ogni fermata la fermata bus della mappa più vicina entro il raggio, lo
 *  scarto in metri e la direzione; il riepilogo dice se lo scarto è
 *  sistematico (conversione a monte) o sparso (posizioni rilevate male).
 *  Sola lettura: basta poter aprire il progetto. */
router.post("/planning-studio/projects/:id/stops/allineamento", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const token = process.env.MAPBOX_ACCESS_TOKEN || "";
  if (!token) {
    res.status(503).json({ error: "Cartografia non configurata", detail: "MAPBOX_ACCESS_TOKEN non impostato sul server" }); return;
  }
  const b = req.body || {};
  const sel = await fermateDaControllare(proj.id, b);
  if ("errore" in sel) { res.status(sel.status).json({ error: sel.errore, ...(sel.mancanti ? { mancanti: sel.mancanti } : {}) }); return; }
  const raggioM = raggioValido(b.raggioM);
  try {
    const { fermate, riepilogo } = await verificaAllineamento(sel.fermate, raggioM, token, recuperaMapbox);
    res.json({
      fonte: "Mapbox Streets v8, fermate bus (transit_stop_label): la cartografia della mappa dell'editor",
      raggioM,
      riepilogo: {
        ...riepilogo,
        medianaM: riepilogo.medianaM != null ? arrotonda(riepilogo.medianaM) : null,
        massimoM: riepilogo.massimoM != null ? arrotonda(riepilogo.massimoM) : null,
        medio: riepilogo.medio
          ? { estM: arrotonda(riepilogo.medio.estM), nordM: arrotonda(riepilogo.medio.nordM), m: arrotonda(riepilogo.medio.m), direzione: riepilogo.medio.direzione }
          : null,
        daSpostare: fermate.filter(f => f.esito === "da_spostare").length,
        senzaFermataSullaMappa: fermate.filter(f => f.esito === "nessuna_sulla_mappa").length,
        errori: fermate.filter(f => f.esito === "errore").length,
      },
      fermate: fermate.map(esitoLeggibile),
    });
  } catch (e: any) {
    res.status(502).json({ error: senzaToken(String(e?.message ?? e)).slice(0, 300) });
  }
});

/** POST /planning-studio/projects/:id/stops/allinea
 *  body: { spostamenti: [{ stopId, lat?, lon? }], raggioM? }
 *  Sposta le fermate sul simbolo della mappa. Senza lat/lon la posizione la
 *  ricalcola il server dalla cartografia (le ambigue e quelle senza simbolo si
 *  saltano, e si dice perché); con lat/lon è l'operatore che sceglie (es. la
 *  seconda candidata), ma mai oltre SPOSTAMENTO_MAX_M dalla posizione di ora.
 *  Tutto in una transazione; i punti dei tracciati agganciati alla fermata
 *  seguono la fermata, il disegno della linea resta finché non lo si rifà. */
router.post("/planning-studio/projects/:id/stops/allinea", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const b = req.body || {};
  const lista: any[] = Array.isArray(b.spostamenti) ? b.spostamenti : [];
  if (lista.length === 0) { res.status(400).json({ error: "spostamenti: almeno una fermata" }); return; }
  if (lista.length > MAX_FERMATE) { res.status(400).json({ error: `massimo ${MAX_FERMATE} fermate per volta` }); return; }
  const richieste: { stopId: string; lat: number | null; lon: number | null }[] = [];
  for (const x of lista) {
    const stopId = String(x?.stopId ?? "");
    if (!UUID_RE.test(stopId)) { res.status(400).json({ error: "stopId non valido" }); return; }
    const haLat = x?.lat !== undefined && x?.lat !== null, haLon = x?.lon !== undefined && x?.lon !== null;
    if (haLat !== haLon) { res.status(400).json({ error: `fermata ${stopId}: lat e lon vanno insieme` }); return; }
    const lat = haLat ? Number(x.lat) : null, lon = haLon ? Number(x.lon) : null;
    if (haLat && (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat!) > 90 || Math.abs(lon!) > 180)) {
      res.status(400).json({ error: `fermata ${stopId}: coordinate non valide` }); return;
    }
    if (richieste.some(r => r.stopId === stopId)) { res.status(400).json({ error: `fermata ${stopId} ripetuta` }); return; }
    richieste.push({ stopId, lat, lon });
  }
  const sel = await fermateDaControllare(proj.id, { stopIds: richieste.map(r => r.stopId) });
  if ("errore" in sel) { res.status(sel.status).json({ error: sel.errore, ...(sel.mancanti ? { mancanti: sel.mancanti } : {}) }); return; }
  const attuale = new Map(sel.fermate.map(f => [f.id, f]));

  // le posizioni scelte a mano: tutte dentro il tetto, o non si tocca niente
  const troppo = richieste.filter(r => r.lat != null).map(r => {
    const f = attuale.get(r.stopId)!;
    const v = vettore(f.lat, f.lon, r.lat!, r.lon!);
    return { stopId: r.stopId, nome: f.nome, metri: Math.hypot(v.estM, v.nordM) };
  }).filter(x => x.metri > SPOSTAMENTO_MAX_M);
  if (troppo.length) {
    res.status(400).json({
      error: `oltre ${SPOSTAMENTO_MAX_M} m non è un centraggio: nessuna fermata spostata`,
      fermate: troppo.map(t => ({ ...t, metri: arrotonda(t.metri) })),
    }); return;
  }

  // le posizioni dalla cartografia, per quelle senza lat/lon
  const daMappa = richieste.filter(r => r.lat == null).map(r => attuale.get(r.stopId)!);
  const saltate: { stopId: string; nome: string; motivo: string }[] = [];
  const destinazione = new Map<string, { lat: number; lon: number; da: "mappa" | "operatore" }>();
  for (const r of richieste) if (r.lat != null) destinazione.set(r.stopId, { lat: r.lat, lon: r.lon!, da: "operatore" });
  if (daMappa.length) {
    const token = process.env.MAPBOX_ACCESS_TOKEN || "";
    if (!token) { res.status(503).json({ error: "Cartografia non configurata: indica lat e lon" }); return; }
    let esiti: EsitoFermata[];
    try { esiti = (await verificaAllineamento(daMappa, raggioValido(b.raggioM), token, recuperaMapbox)).fermate; }
    catch (e: any) { res.status(502).json({ error: senzaToken(String(e?.message ?? e)).slice(0, 300) }); return; }
    for (const e of esiti) {
      if (e.esito === "da_spostare") destinazione.set(e.stopId, { lat: e.abbinamento!.mappa.lat, lon: e.abbinamento!.mappa.lon, da: "mappa" });
      else saltate.push({
        stopId: e.stopId, nome: e.nome,
        motivo: e.esito === "centrata" ? "già sul simbolo della mappa"
          : e.esito === "ambigua" ? "due fermate della mappa quasi alla stessa distanza: scegli tu indicando lat e lon"
            : e.esito === "nessuna_sulla_mappa" ? "nessuna fermata disegnata sulla mappa nel raggio"
              : `cartografia non leggibile: ${e.errore ?? "errore"}`,
      });
    }
  }
  if (destinazione.size === 0) { res.json({ spostate: [], saltate, tracciatiAggiornati: 0 }); return; }

  const spostate: any[] = [];
  const tracciati = new Set<string>(); // i percorsi diversi toccati, non uno per fermata
  await conContesto({ registro: "riepilogo" }, () => db.transaction(async (tx) => {
    for (const [stopId, d] of destinazione) {
      const f = attuale.get(stopId)!;
      await tx.execute(sql`
        UPDATE ps_stops SET lat = ${d.lat}, lon = ${d.lon}, updated_at = now()
         WHERE id = ${stopId}::uuid AND project_id = ${proj.id}::uuid
      `);
      // il punto del tracciato agganciato a questa fermata la segue
      const u = await tx.execute(sql`
        UPDATE ps_shapes s
           SET waypoints = (
                 SELECT jsonb_agg(
                          CASE WHEN w->>'stopId' = ${stopId}
                               THEN w || jsonb_build_object('lng', ${d.lon}::float8, 'lat', ${d.lat}::float8)
                               ELSE w END
                          ORDER BY o)
                   FROM jsonb_array_elements(s.waypoints) WITH ORDINALITY AS t(w, o)),
               updated_at = now()
         WHERE s.project_id = ${proj.id}::uuid
           AND jsonb_typeof(s.waypoints) = 'array'
           AND s.waypoints @> ${JSON.stringify([{ stopId }])}::jsonb
        RETURNING s.variant_id
      `);
      for (const r of ((u as any).rows ?? (u as any) ?? [])) tracciati.add(String(r.variant_id));
      const v = vettore(f.lat, f.lon, d.lat, d.lon);
      spostate.push({
        stopId, nome: f.nome, da: { lat: f.lat, lon: f.lon }, a: { lat: d.lat, lon: d.lon },
        metri: arrotonda(Math.hypot(v.estM, v.nordM)), scelta: d.da,
      });
    }
  }));
  await logActivity(proj.id, req.user!.id, "ps.stop.allinea", {
    payload: { spostate: spostate.map(s => ({ stopId: s.stopId, da: s.da, a: s.a, metri: s.metri, scelta: s.scelta })), saltate: saltate.length },
  });
  res.json({ spostate, saltate, tracciatiAggiornati: tracciati.size });
});

router.patch("/planning-studio/projects/:id/stops/:stopId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const stopId = String(req.params.stopId);
  if (!UUID_RE.test(stopId)) { badId(res, "stopId"); return; }
  const b = req.body || {};
  const sets: any[] = [];
  if (b.code !== undefined) sets.push(sql`code = ${b.code}`);
  if (b.name !== undefined) sets.push(sql`name = ${b.name}`);
  if (b.description !== undefined) sets.push(sql`description = ${b.description}`);
  if (b.lat !== undefined) sets.push(sql`lat = ${Number(b.lat)}`);
  if (b.lon !== undefined) sets.push(sql`lon = ${Number(b.lon)}`);
  if (b.zoneId !== undefined) sets.push(sql`zone_id = ${b.zoneId}`);
  if (b.locationType !== undefined) sets.push(sql`location_type = ${Number(b.locationType)}`);
  if (b.parentStation !== undefined) sets.push(sql`parent_station = ${b.parentStation}`);
  if (b.wheelchairBoarding !== undefined) sets.push(sql`wheelchair_boarding = ${Number(b.wheelchairBoarding)}`);
  if (b.platformCode !== undefined) sets.push(sql`platform_code = ${b.platformCode}`);
  if (b.attributes !== undefined) sets.push(sql`attributes = ${JSON.stringify(b.attributes)}::jsonb`);
  if (sets.length === 0) { res.json({ ok: true, noop: true }); return; }
  sets.push(sql`updated_at = now()`);
  const assignments = sql.join(sets, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_stops SET ${assignments}
     WHERE id = ${stopId}::uuid AND project_id = ${proj.id}::uuid
     RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  if (!row) { res.status(404).json({ error: "Fermata non trovata" }); return; }
  await logActivity(proj.id, req.user!.id, "ps.stop.update", { targetId: stopId });
  res.json({ stop: rowToStop(row) });
});

router.delete("/planning-studio/projects/:id/stops/:stopId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const stopId = String(req.params.stopId);
  if (!UUID_RE.test(stopId)) { badId(res, "stopId"); return; }
  try {
    await db.execute(sql`
      DELETE FROM ps_stops WHERE id = ${stopId}::uuid AND project_id = ${proj.id}::uuid
    `);
    await logActivity(proj.id, req.user!.id, "ps.stop.delete", { targetId: stopId });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(409).json({ error: "Impossibile eliminare: la fermata è usata in varianti o orari" });
  }
});

/* ────────────────────────────────────────────────────────────
 *  L3 — LINEE
 * ──────────────────────────────────────────────────────────── */

router.get("/planning-studio/projects/:id/routes", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const r = await db.execute(sql`
    SELECT r.*,
           (SELECT count(*)::int FROM ps_route_variants v WHERE v.route_id = r.id) AS variant_count
      FROM ps_routes r
     WHERE r.project_id = ${proj.id}::uuid
     ORDER BY r.sort_order ASC, r.short_name ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({ routes: rows.map(rowToRoute) });
});

/* I gestori delle linee (tappa 6.11, lib/gestori.ts): ogni linea è di un
 * gestore, che nei GTFS è la sua agenzia. GET: le linee del programma col
 * gestore che vale (il loro, o il predefinito) e l'elenco per la tendina.
 * PUT: assegna un gestore a una o più linee insieme; `gestore: null` le
 * rimette senza un gestore loro. */
router.get("/planning-studio/projects/:id/gestori", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  try { res.json({ ...(await gestoriDelProgramma(proj.id)), puoScrivere: canWrite(proj) }); }
  catch (e: any) { req.log?.error?.({ err: e?.message }, "gestori del programma non letti"); erroreLeggibile(res, 500, "Gestori non leggibili"); }
});

router.put("/planning-studio/projects/:id/gestori", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const p = AssegnaGestore.safeParse(req.body ?? {});
  if (!p.success) { res.status(400).json({ error: erroreGestore(p.error) }); return; }
  try {
    const esito = await assegnaGestore(proj.id, p.data);
    if (esito.cambiate > 0) {
      await logActivity(proj.id, req.user!.id, "ps.route.gestore", { payload: { gestore: esito.gestore, linee: esito.cambiate } });
    }
    res.json(esito);
  } catch (e: any) {
    if (e instanceof RifiutoGestori) { res.status(e.status).json({ error: e.message }); return; }
    req.log?.error?.({ err: e?.message }, "gestore non assegnato");
    erroreLeggibile(res, 500, "Gestore non assegnato");
  }
});

router.post("/planning-studio/projects/:id/routes", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const b = req.body || {};
  if (typeof b.shortName !== "string" || b.shortName.trim().length === 0) {
    res.status(400).json({ error: "shortName obbligatorio" }); return;
  }
  const r = await db.execute(sql`
    INSERT INTO ps_routes (project_id, code, short_name, long_name, description,
                           route_type, color, text_color, agency_id, sort_order, attributes)
    VALUES (${proj.id}::uuid, ${b.code ?? null}, ${b.shortName.trim()},
            ${b.longName ?? null}, ${b.description ?? null},
            ${b.routeType ?? 3}, ${b.color ?? null}, ${b.textColor ?? null},
            ${b.agencyId ?? null}, ${b.sortOrder ?? 0},
            ${JSON.stringify(b.attributes ?? {})}::jsonb)
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.route.create", { targetId: row.id, payload: { shortName: row.short_name } });
  res.json({ route: rowToRoute(row) });
});

router.patch("/planning-studio/projects/:id/routes/:routeId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const routeId = String(req.params.routeId);
  if (!UUID_RE.test(routeId)) { badId(res, "routeId"); return; }
  const b = req.body || {};
  const sets: any[] = [];
  if (b.code !== undefined) sets.push(sql`code = ${b.code}`);
  if (b.shortName !== undefined) sets.push(sql`short_name = ${b.shortName}`);
  if (b.longName !== undefined) sets.push(sql`long_name = ${b.longName}`);
  if (b.description !== undefined) sets.push(sql`description = ${b.description}`);
  if (b.routeType !== undefined) sets.push(sql`route_type = ${Number(b.routeType)}`);
  if (b.color !== undefined) sets.push(sql`color = ${b.color}`);
  if (b.textColor !== undefined) sets.push(sql`text_color = ${b.textColor}`);
  if (b.agencyId !== undefined) sets.push(sql`agency_id = ${b.agencyId}`);
  if (b.sortOrder !== undefined) sets.push(sql`sort_order = ${Number(b.sortOrder)}`);
  if (b.attributes !== undefined) sets.push(sql`attributes = ${JSON.stringify(b.attributes)}::jsonb`);
  // vehicleTypes: dichiarazione di PIANIFICAZIONE delle tipologie di vettura
  // della linea — {ammesse: [...], preferita} in attributes.vehicleTypes.
  // Il vincolo (sagome/domanda) nasce qui; l'ASSEGNAZIONE resta al solver
  // dello scheduling, che usa la preferita come default per requiredVehicle.
  // null = rimuovi la dichiarazione. Merge sugli attributes, mai replace.
  // flexMin: tolleranza di spostamento DELLA LINEA (default per le sue corse)
  // per il cervello Pianificazione<->TM<->TG. Minuti 0..30; 0/null = linea
  // inchiodata (chiave rimossa). L'override per corsa vive in
  // ps_trips.attributes.flexMin (via attributesMerge).
  if (b.flexMin !== undefined) {
    const v = b.flexMin == null ? 0 : Math.round(Number(b.flexMin));
    if (!Number.isFinite(v) || v < 0 || v > 30) {
      res.status(400).json({ error: "flexMin deve essere un intero tra 0 e 30 (0 = inchiodata)" }); return;
    }
    sets.push(v === 0
      ? sql`attributes = COALESCE(attributes, '{}'::jsonb) - 'flexMin'`
      : sql`attributes = COALESCE(attributes, '{}'::jsonb) || ${JSON.stringify({ flexMin: v })}::jsonb`);
  }
  if (b.vehicleTypes !== undefined) {
    const emptyAmmesse = b.vehicleTypes !== null
      && Array.isArray(b.vehicleTypes.ammesse) && b.vehicleTypes.ammesse.length === 0;
    if (b.vehicleTypes === null || emptyAmmesse) {
      // null oppure ammesse:[] espliciti = rimuovi la dichiarazione
      sets.push(sql`attributes = COALESCE(attributes, '{}'::jsonb) - 'vehicleTypes'`);
    } else {
      const VALID = ["autosnodato", "12m", "10m", "pollicino"];
      const ammesse: string[] = Array.isArray(b.vehicleTypes.ammesse)
        ? [...new Set<string>(b.vehicleTypes.ammesse.map((x: any) => String(x)))] : [];
      if (ammesse.length === 0 || ammesse.some(t => !VALID.includes(t))) {
        res.status(400).json({ error: `vehicleTypes.ammesse deve contenere tipologie tra: ${VALID.join(", ")}` }); return;
      }
      const preferita = b.vehicleTypes.preferita != null ? String(b.vehicleTypes.preferita) : ammesse[0];
      if (!ammesse.includes(preferita)) {
        res.status(400).json({ error: "vehicleTypes.preferita deve essere una delle ammesse" }); return;
      }
      sets.push(sql`attributes = COALESCE(attributes, '{}'::jsonb) || ${JSON.stringify({ vehicleTypes: { ammesse, preferita } })}::jsonb`);
    }
  }
  if (sets.length === 0) { res.json({ ok: true, noop: true }); return; }
  sets.push(sql`updated_at = now()`);
  const assignments = sql.join(sets, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_routes SET ${assignments}
     WHERE id = ${routeId}::uuid AND project_id = ${proj.id}::uuid
     RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  if (!row) { res.status(404).json({ error: "Linea non trovata" }); return; }
  await logActivity(proj.id, req.user!.id, "ps.route.update", { targetId: routeId });
  res.json({ route: rowToRoute(row) });
});

router.delete("/planning-studio/projects/:id/routes/:routeId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const routeId = String(req.params.routeId);
  if (!UUID_RE.test(routeId)) { badId(res, "routeId"); return; }
  const rq = await db.execute(sql`
    SELECT id FROM ps_routes WHERE id = ${routeId}::uuid AND project_id = ${proj.id}::uuid LIMIT 1
  `);
  if (!(((rq as any).rows ?? (rq as any))?.length)) { res.status(404).json({ error: "Linea non trovata" }); return; }
  // Come per le varianti: ps_trips.variant_id è ON DELETE RESTRICT, quindi la
  // DELETE nuda della linea (cascata su varianti) violava la FK → 500 e la
  // linea era ineliminabile dopo un import. Senza conferma: 409 parlante con il
  // numero di corse; con ?force=1 elimino PRIMA le corse (cascata su
  // stop_times/validità/eccezioni) e poi la linea (cascata su varianti,
  // sequenza fermate, shape).
  const tq = await db.execute<any>(sql`
    SELECT count(*)::int AS n FROM ps_trips
     WHERE route_id = ${routeId}::uuid AND project_id = ${proj.id}::uuid
  `);
  const tripCount = Number(((tq as any).rows?.[0] ?? (tq as any)[0])?.n ?? 0);
  const force = req.query.force === "1" || req.query.force === "true";
  if (tripCount > 0 && !force) {
    res.status(409).json({
      error: `La linea ha ${tripCount} corse collegate: conferma per eliminarle insieme, oppure spostale prima su un'altra linea.`,
      tripCount,
    });
    return;
  }
  if (tripCount > 0) {
    // Dalla migrazione 0010 la chiave esterna su trip_id porta via queste righe
    // insieme alle corse: la pulizia esplicita resta, innocua.
    try {
      await db.execute(sql`
        DELETE FROM ps_trip_category_validity
         WHERE trip_id IN (SELECT id FROM ps_trips WHERE route_id = ${routeId}::uuid)
      `);
    } catch { /* tabella assente */ }
  }
  await db.transaction(async (tx) => {
    if (tripCount > 0) {
      await tx.execute(sql`
        DELETE FROM ps_trips WHERE route_id = ${routeId}::uuid AND project_id = ${proj.id}::uuid
      `);
    }
    await tx.execute(sql`
      DELETE FROM ps_routes WHERE id = ${routeId}::uuid AND project_id = ${proj.id}::uuid
    `);
  });
  await logActivity(proj.id, req.user!.id, "ps.route.delete", { targetId: routeId, payload: { deletedTrips: tripCount } });
  res.json({ ok: true, deletedTrips: tripCount });
});

/* ────────────────────────────────────────────────────────────
 *  VARIANTI
 * ──────────────────────────────────────────────────────────── */

router.get("/planning-studio/projects/:id/routes/:routeId/variants", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const routeId = String(req.params.routeId);
  if (!UUID_RE.test(routeId)) { badId(res, "routeId"); return; }
  const r = await db.execute(sql`
    SELECT v.*,
      (SELECT count(*)::int FROM ps_variant_stops vs WHERE vs.variant_id = v.id) AS stop_count,
      (SELECT count(*)::int FROM ps_shapes s WHERE s.variant_id = v.id) > 0 AS has_shape
      FROM ps_route_variants v
     WHERE v.route_id = ${routeId}::uuid AND v.project_id = ${proj.id}::uuid
     ORDER BY v.direction ASC, v.is_default DESC, v.created_at ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({ variants: rows.map(rowToVariant) });
});

router.post("/planning-studio/projects/:id/routes/:routeId/variants", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const routeId = String(req.params.routeId);
  if (!UUID_RE.test(routeId)) { badId(res, "routeId"); return; }
  const b = req.body || {};
  if (typeof b.name !== "string" || b.name.trim().length === 0) {
    res.status(400).json({ error: "name obbligatorio" }); return;
  }
  const r = await db.execute(sql`
    INSERT INTO ps_route_variants (project_id, route_id, name, direction, headsign, is_default, attributes)
    VALUES (${proj.id}::uuid, ${routeId}::uuid, ${b.name.trim()},
            ${b.direction ?? 0}, ${b.headsign ?? null},
            ${!!b.isDefault}, ${JSON.stringify(b.attributes ?? {})}::jsonb)
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.variant.create", { targetId: row.id, payload: { name: row.name } });
  res.json({ variant: rowToVariant(row) });
});

/**
 * BULK per il grafico TTD: TUTTE le varianti del progetto con la sequenza
 * fermate in UNA chiamata. Prima il client faceva 1 GET per linea
 * (variants) + 1 GET per variante (dettaglio): su reti reali erano centinaia
 * di richieste al mount del grafico → il rate limiter rispondeva 429 su
 * tutta l'API, /auth/me compreso.
 */
router.get("/planning-studio/projects/:id/variants-with-stops", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const vr = await db.execute(sql`
    SELECT v.* FROM ps_route_variants v
     WHERE v.project_id = ${proj.id}::uuid
     ORDER BY v.route_id, v.direction ASC, v.is_default DESC, v.created_at ASC
  `);
  const variantRows: any[] = (vr as any).rows ?? (vr as any) ?? [];
  const sr = await db.execute(sql`
    SELECT vs.variant_id, vs.seq, vs.stop_id, vs.pickup_type, vs.drop_off_type,
           vs.timepoint, vs.shape_dist_traveled,
           s.name AS stop_name, s.code AS stop_code, s.lat AS stop_lat, s.lon AS stop_lon
      FROM ps_variant_stops vs
      JOIN ps_stops s ON s.id = vs.stop_id
      JOIN ps_route_variants v ON v.id = vs.variant_id
     WHERE v.project_id = ${proj.id}::uuid
     ORDER BY vs.variant_id, vs.seq ASC
  `);
  const stopRows: any[] = (sr as any).rows ?? (sr as any) ?? [];
  const byVariant = new Map<string, any[]>();
  for (const s of stopRows) {
    let arr = byVariant.get(s.variant_id);
    if (!arr) { arr = []; byVariant.set(s.variant_id, arr); }
    arr.push({
      seq: s.seq,
      stopId: s.stop_id,
      stopName: s.stop_name,
      stopCode: s.stop_code,
      lat: Number(s.stop_lat), lon: Number(s.stop_lon),
      pickupType: s.pickup_type,
      dropOffType: s.drop_off_type,
      shapeDistTraveled: s.shape_dist_traveled,
      timepoint: s.timepoint,
    });
  }
  res.json({
    variants: variantRows.map(v => ({ variant: rowToVariant(v), stops: byVariant.get(v.id) ?? [] })),
  });
});

router.get("/planning-studio/projects/:id/variants/:variantId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  const r = await db.execute(sql`
    SELECT v.*,
      (SELECT count(*)::int FROM ps_variant_stops vs WHERE vs.variant_id = v.id) AS stop_count,
      (SELECT count(*)::int FROM ps_shapes s WHERE s.variant_id = v.id) > 0 AS has_shape
      FROM ps_route_variants v
     WHERE v.id = ${variantId}::uuid AND v.project_id = ${proj.id}::uuid
     LIMIT 1
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  if (!row) { res.status(404).json({ error: "Variante non trovata" }); return; }
  // Sequenza fermate
  const sr = await db.execute(sql`
    SELECT vs.*, s.name AS stop_name, s.lat AS stop_lat, s.lon AS stop_lon, s.code AS stop_code
      FROM ps_variant_stops vs
      JOIN ps_stops s ON s.id = vs.stop_id
     WHERE vs.variant_id = ${variantId}::uuid
     ORDER BY vs.seq ASC
  `);
  const stopRows: any[] = (sr as any).rows ?? (sr as any) ?? [];
  // Shape se presente
  const sh = await db.execute(sql`
    SELECT * FROM ps_shapes WHERE variant_id = ${variantId}::uuid LIMIT 1
  `);
  const shapeRow: any = (sh as any).rows?.[0] ?? (sh as any)[0];
  res.json({
    variant: rowToVariant(row),
    stops: stopRows.map(s => ({
      seq: s.seq,
      stopId: s.stop_id,
      stopName: s.stop_name,
      stopCode: s.stop_code,
      lat: Number(s.stop_lat), lon: Number(s.stop_lon),
      pickupType: s.pickup_type,
      dropOffType: s.drop_off_type,
      timepoint: s.timepoint,
      shapeDistTraveled: s.shape_dist_traveled,
    })),
    shape: shapeRow ? rowToShape(shapeRow) : null,
  });
});

/**
 * Duplica un percorso DENTRO la stessa linea: metadati, sequenza fermate e
 * tracciato (shape) copiati in UNA transazione; le corse NON vengono copiate.
 * Body opzionale { name, code }. Default: name = "<nome> (copia)", code = null
 * (codice automatico) per non creare codici ambigui nelle viste corse/orari.
 */
router.post("/planning-studio/projects/:id/variants/:variantId/duplicate", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  const sr = await db.execute(sql`
    SELECT v.*,
      (SELECT count(*)::int FROM ps_variant_stops vs WHERE vs.variant_id = v.id) AS stop_count,
      (SELECT count(*)::int FROM ps_shapes s WHERE s.variant_id = v.id) > 0 AS has_shape
      FROM ps_route_variants v
     WHERE v.id = ${variantId}::uuid AND v.project_id = ${proj.id}::uuid
     LIMIT 1
  `);
  const src: any = (sr as any).rows?.[0] ?? (sr as any)[0];
  if (!src) { res.status(404).json({ error: "Variante non trovata" }); return; }
  const b = req.body || {};
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : `${src.name} (copia)`;
  const code = typeof b.code === "string" && b.code.trim() ? b.code.trim() : null;
  let row: any;
  await db.transaction(async (tx) => {
    const r = await tx.execute(sql`
      INSERT INTO ps_route_variants
        (project_id, route_id, name, code, direction, headsign, is_default, attributes,
         variant_kind, valid_from, valid_to, distance_m_cached, duration_s_cached, notes)
      SELECT project_id, route_id, ${name}, ${code}, direction, headsign, false, attributes,
             variant_kind, valid_from, valid_to, distance_m_cached, duration_s_cached, notes
        FROM ps_route_variants WHERE id = ${variantId}::uuid
      RETURNING *
    `);
    row = (r as any).rows?.[0] ?? (r as any)[0];
    await tx.execute(sql`
      INSERT INTO ps_variant_stops (variant_id, seq, stop_id, pickup_type, drop_off_type, timepoint, shape_dist_traveled)
      SELECT ${row.id}::uuid, seq, stop_id, pickup_type, drop_off_type, timepoint, shape_dist_traveled
        FROM ps_variant_stops WHERE variant_id = ${variantId}::uuid
    `);
    await tx.execute(sql`
      INSERT INTO ps_shapes (project_id, variant_id, mode, geometry, waypoints, distance_m, duration_s)
      SELECT project_id, ${row.id}::uuid, mode, geometry, waypoints, distance_m, duration_s
        FROM ps_shapes WHERE variant_id = ${variantId}::uuid
    `);
  });
  await logActivity(proj.id, req.user!.id, "ps.variant.duplicate", {
    targetId: row.id, payload: { from: variantId, name: row.name },
  });
  // stop_count/has_shape della copia = quelli della sorgente (copiati per costruzione)
  res.json({ variant: rowToVariant({ ...row, stop_count: src.stop_count, has_shape: src.has_shape }) });
});

router.patch("/planning-studio/projects/:id/variants/:variantId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  const b = req.body || {};
  const sets: any[] = [];
  if (b.name !== undefined) sets.push(sql`name = ${b.name}`);
  if (b.code !== undefined) {
    const c = typeof b.code === "string" ? b.code.trim().slice(0, 40) : null;
    sets.push(sql`code = ${c || null}`);
  }
  if (b.direction !== undefined) sets.push(sql`direction = ${Number(b.direction)}`);
  if (b.headsign !== undefined) sets.push(sql`headsign = ${b.headsign}`);
  if (b.isDefault !== undefined) sets.push(sql`is_default = ${!!b.isDefault}`);
  if (b.attributes !== undefined) sets.push(sql`attributes = ${JSON.stringify(b.attributes)}::jsonb`);
  if (sets.length === 0) { res.json({ ok: true, noop: true }); return; }
  sets.push(sql`updated_at = now()`);
  const assignments = sql.join(sets, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_route_variants SET ${assignments}
     WHERE id = ${variantId}::uuid AND project_id = ${proj.id}::uuid
     RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  if (!row) { res.status(404).json({ error: "Variante non trovata" }); return; }
  await logActivity(proj.id, req.user!.id, "ps.variant.update", { targetId: variantId });
  res.json({ variant: rowToVariant(row) });
});

router.delete("/planning-studio/projects/:id/variants/:variantId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  const vq = await db.execute(sql`
    SELECT id FROM ps_route_variants WHERE id = ${variantId}::uuid AND project_id = ${proj.id}::uuid LIMIT 1
  `);
  if (!(((vq as any).rows ?? (vq as any))?.length)) { res.status(404).json({ error: "Percorso non trovato" }); return; }
  // ps_trips.variant_id è ON DELETE RESTRICT: la DELETE nuda su un percorso
  // CON corse violava la FK → 500 "Internal server error" e il percorso
  // risultava ineliminabile. Ora: senza conferma rispondiamo 409 parlante
  // (con il numero di corse); con ?force=1 eliminiamo PRIMA le corse (la cui
  // cascata copre stop_times/validità/eccezioni) e poi il percorso (cascata
  // su sequenza fermate e shape).
  const tq = await db.execute<any>(sql`
    SELECT count(*)::int AS n FROM ps_trips
     WHERE variant_id = ${variantId}::uuid AND project_id = ${proj.id}::uuid
  `);
  const tripCount = Number(((tq as any).rows?.[0] ?? (tq as any)[0])?.n ?? 0);
  const force = req.query.force === "1" || req.query.force === "true";
  if (tripCount > 0 && !force) {
    res.status(409).json({
      error: `Il percorso ha ${tripCount} corse collegate: conferma per eliminarle insieme, oppure spostale prima su un altro percorso.`,
      tripCount,
    });
    return;
  }
  if (tripCount > 0) {
    // Dalla migrazione 0010 la chiave esterna su trip_id porta via queste righe
    // insieme alle corse: la pulizia esplicita resta, innocua.
    try {
      await db.execute(sql`
        DELETE FROM ps_trip_category_validity
         WHERE trip_id IN (SELECT id FROM ps_trips WHERE variant_id = ${variantId}::uuid)
      `);
    } catch { /* tabella assente */ }
  }
  await db.transaction(async (tx) => {
    if (tripCount > 0) {
      await tx.execute(sql`
        DELETE FROM ps_trips WHERE variant_id = ${variantId}::uuid AND project_id = ${proj.id}::uuid
      `);
    }
    await tx.execute(sql`
      DELETE FROM ps_route_variants WHERE id = ${variantId}::uuid AND project_id = ${proj.id}::uuid
    `);
  });
  await logActivity(proj.id, req.user!.id, "ps.variant.delete", { targetId: variantId, payload: { deletedTrips: tripCount } });
  res.json({ ok: true, deletedTrips: tripCount });
});

/* Orari GTFS (ammessi oltre le 24:00) ↔ secondi, per il riallineamento delle
 * corse quando cambia la sequenza fermate del percorso. */
function hmsToSecPs(t: string): number {
  const q = String(t).split(":").map(Number);
  return (q[0] || 0) * 3600 + (q[1] || 0) * 60 + (q[2] || 0);
}
function secToHmsPs(x: number): string {
  const s = Math.max(0, Math.round(x));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/** PUT /variants/:variantId/stops — sostituisce l'intera sequenza.
 *  body: { stops: [{ stopId, pickupType?, dropOffType?, timepoint?, shapeDistTraveled? }, ...] } */
router.put("/planning-studio/projects/:id/variants/:variantId/stops", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  if (!(await childInProject("ps_route_variants", variantId, proj.id))) {
    res.status(404).json({ error: "Variante non trovata in questo progetto" }); return;
  }
  const list: any[] = Array.isArray(req.body?.stops) ? req.body.stops : [];
  // Le corse della variante seguono la sequenza: chi non allinea gli orari si
  // ritrova transiti a fermate che il percorso non tocca più (visibili aprendo
  // «modifica corsa»). realign=false per salvare la sola sequenza.
  const realign = req.body?.realign !== false;
  const newSeq: SeqStop[] = list
    .filter((s: any) => s?.stopId && UUID_RE.test(String(s.stopId)))
    .map((s: any) => ({
      stopId: String(s.stopId),
      shapeDistTraveled: typeof s.shapeDistTraveled === "number" ? s.shapeDistTraveled : null,
    }));
  // Transazione: DELETE + reinserimento atomici (un INSERT fallito dopo il
  // DELETE committato lascerebbe il percorso senza fermate). Nella stessa
  // transazione vengono rimodulate le corse: o cambia tutto, o non cambia nulla.
  let seq = 1;
  const sync = { trips: 0, aligned: 0, dropped: 0, added: 0, skipped: [] as string[] };
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM ps_variant_stops WHERE variant_id = ${variantId}::uuid`);
    for (const s of list) {
      if (!s?.stopId || !UUID_RE.test(String(s.stopId))) continue;
      await tx.execute(sql`
        INSERT INTO ps_variant_stops (variant_id, seq, stop_id, pickup_type, drop_off_type, timepoint, shape_dist_traveled)
        VALUES (${variantId}::uuid, ${seq}, ${String(s.stopId)}::uuid,
                ${s.pickupType ?? 0}, ${s.dropOffType ?? 0},
                ${s.timepoint ?? 1}, ${s.shapeDistTraveled ?? null})
      `);
      seq++;
    }
    await tx.execute(sql`UPDATE ps_route_variants SET updated_at = now() WHERE id = ${variantId}::uuid`);

    if (!realign || newSeq.length < 2) return;
    const tripsR = await tx.execute(sql`
      SELECT id FROM ps_trips WHERE variant_id = ${variantId}::uuid AND project_id = ${proj.id}::uuid`);
    const trips: any[] = (tripsR as any).rows ?? [];
    sync.trips = trips.length;
    for (const t of trips) {
      const stR = await tx.execute(sql`
        SELECT stop_id, arrival_time, departure_time, pickup_type, drop_off_type, timepoint
          FROM ps_stop_times WHERE trip_id = ${t.id}::uuid ORDER BY stop_seq ASC`);
      const oldRows: StopTimeRow[] = ((stR as any).rows ?? []).map((r: any) => ({
        stopId: String(r.stop_id),
        arrivalSec: hmsToSecPs(String(r.arrival_time)),
        departureSec: hmsToSecPs(String(r.departure_time)),
        pickupType: r.pickup_type ?? 0,
        dropOffType: r.drop_off_type ?? 0,
        timepoint: r.timepoint ?? 1,
      }));
      if (oldRows.length === 0) continue; // prototipo senza orari: nulla da rimodulare
      const out = realignStopTimes(newSeq, oldRows);
      sync.dropped += out.dropped;
      sync.added += out.added;
      if (!out.rows) { sync.skipped.push(String(t.id)); continue; }
      if (!out.changed) continue;
      await tx.execute(sql`DELETE FROM ps_stop_times WHERE trip_id = ${t.id}::uuid`);
      let k = 1;
      for (const r of out.rows) {
        await tx.execute(sql`
          INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time,
                                     pickup_type, drop_off_type, timepoint, shape_dist_traveled)
          VALUES (${t.id}::uuid, ${k}, ${r.stopId}::uuid,
                  ${secToHmsPs(r.arrivalSec)}, ${secToHmsPs(r.departureSec)},
                  ${r.pickupType ?? 0}, ${r.dropOffType ?? 0}, ${r.timepoint ?? 1},
                  ${r.shapeDistTraveled ?? null})
        `);
        k++;
      }
      sync.aligned++;
    }
  });
  await logActivity(proj.id, req.user!.id, "ps.variant.sequence", {
    targetId: variantId,
    payload: { count: seq - 1, corseAllineate: sync.aligned, corseNonAllineabili: sync.skipped.length },
  });
  res.json({
    ok: true, count: seq - 1,
    tripsAligned: sync.aligned,
    tripsTotal: sync.trips,
    stopsDropped: sync.dropped,
    stopsAdded: sync.added,
    tripsSkipped: sync.skipped.slice(0, 50),
  });
});

/** PUT /variants/:variantId/shape — upsert dello shape della variante.
 *  body: { mode: 'driving'|'manual'|..., geometry: GeoJSON LineString, waypoints: [...],
 *          durationS?: number }
 *  La lunghezza (distance_m) la calcola il server dalla geometria (PR 3.5,
 *  lib/km-programmati.ts): un distanceM mandato dal browser non conta. */
router.put("/planning-studio/projects/:id/variants/:variantId/shape", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  if (!(await childInProject("ps_route_variants", variantId, proj.id))) {
    res.status(404).json({ error: "Variante non trovata in questo progetto" }); return;
  }
  const b = req.body || {};
  if (!b.geometry || b.geometry.type !== "LineString" || !Array.isArray(b.geometry.coordinates)) {
    res.status(400).json({ error: "geometry: LineString GeoJSON richiesto" }); return;
  }
  const mode = typeof b.mode === "string" ? b.mode : "driving";
  const wpts = normalizzaWaypoints(b.waypoints);
  const r = await db.execute(sql`
    INSERT INTO ps_shapes (project_id, variant_id, mode, geometry, waypoints, distance_m, duration_s, updated_at)
    VALUES (${proj.id}::uuid, ${variantId}::uuid, ${mode},
            ${JSON.stringify(b.geometry)}::jsonb,
            ${JSON.stringify(wpts)}::jsonb,
            ${lunghezzaDellaGeometria(b.geometry)}, ${b.durationS ?? null}, now())
    ON CONFLICT (variant_id) DO UPDATE
      SET mode = EXCLUDED.mode,
          geometry = EXCLUDED.geometry,
          waypoints = EXCLUDED.waypoints,
          distance_m = EXCLUDED.distance_m,
          duration_s = EXCLUDED.duration_s,
          updated_at = now()
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.shape.save",
    { targetId: variantId, payload: { distanceM: row.distance_m, mode } });
  res.json({ shape: rowToShape(row) });
});

/* ────────────────────────────────────────────────────────────
 *  L5 — CALENDARI
 * ──────────────────────────────────────────────────────────── */

router.get("/planning-studio/projects/:id/calendars", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const r = await db.execute(sql`
    SELECT * FROM ps_calendars WHERE project_id = ${proj.id}::uuid ORDER BY code ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];

  // Pattern settimanale EFFETTIVO: molti feed (TPL italiano) definiscono il
  // servizio via calendar_dates.txt con i flag monday..sunday tutti a false.
  // In quel caso deduciamo i giorni della settimana operativi dalle date
  // AGGIUNTE (exception_type=1). Serve a far accendere i bollini "Giorni
  // validità" in Corse anche per questi calendari.
  const dowR = await db.execute(sql`
    SELECT cd.calendar_id, EXTRACT(ISODOW FROM cd.date)::int AS isodow
      FROM ps_calendar_dates cd
      JOIN ps_calendars c ON c.id = cd.calendar_id
     WHERE c.project_id = ${proj.id}::uuid
       AND cd.exception_type = 1
     GROUP BY cd.calendar_id, EXTRACT(ISODOW FROM cd.date)
  `);
  const addedDow = new Map<string, Set<number>>(); // calId → ISODOW (1=lun … 7=dom)
  for (const d of ((dowR as any).rows ?? [])) {
    const set = addedDow.get(d.calendar_id) ?? new Set<number>();
    set.add(Number(d.isodow));
    addedDow.set(d.calendar_id, set);
  }

  res.json({
    calendars: rows.map((row) => {
      const cal = rowToCalendar(row);
      const base = [cal.monday, cal.tuesday, cal.wednesday, cal.thursday, cal.friday, cal.saturday, cal.sunday].map(Boolean);
      let effectiveWeekdays = base;
      if (!base.some(Boolean)) {
        const dows = addedDow.get(cal.id);
        if (dows && dows.size > 0) effectiveWeekdays = [1, 2, 3, 4, 5, 6, 7].map((iso) => dows.has(iso));
      }
      return { ...cal, effectiveWeekdays };
    }),
  });
});

router.post("/planning-studio/projects/:id/calendars", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const b = req.body || {};
  if (typeof b.code !== "string" || !b.startDate || !b.endDate) {
    res.status(400).json({ error: "code, startDate, endDate obbligatori" }); return;
  }
  const r = await db.execute(sql`
    INSERT INTO ps_calendars (project_id, code, name,
      monday, tuesday, wednesday, thursday, friday, saturday, sunday,
      start_date, end_date)
    VALUES (${proj.id}::uuid, ${b.code}, ${b.name ?? null},
      ${!!b.monday}, ${!!b.tuesday}, ${!!b.wednesday}, ${!!b.thursday},
      ${!!b.friday}, ${!!b.saturday}, ${!!b.sunday},
      ${b.startDate}::date, ${b.endDate}::date)
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.calendar.create", { targetId: row.id, payload: { code: row.code } });
  res.json({ calendar: rowToCalendar(row) });
});

router.patch("/planning-studio/projects/:id/calendars/:calId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const calId = String(req.params.calId);
  if (!UUID_RE.test(calId)) { badId(res, "calId"); return; }
  const b = req.body || {};
  const sets: any[] = [];
  for (const k of ["code","name"] as const) if (b[k] !== undefined) sets.push(sql`${sql.raw(k)} = ${b[k]}`);
  for (const k of ["monday","tuesday","wednesday","thursday","friday","saturday","sunday"] as const)
    if (b[k] !== undefined) sets.push(sql`${sql.raw(k)} = ${!!b[k]}`);
  if (b.startDate !== undefined) sets.push(sql`start_date = ${b.startDate}::date`);
  if (b.endDate !== undefined) sets.push(sql`end_date = ${b.endDate}::date`);
  if (sets.length === 0) { res.json({ ok: true, noop: true }); return; }
  sets.push(sql`updated_at = now()`);
  const assignments = sql.join(sets, sql`, `);
  const r = await db.execute(sql`
    UPDATE ps_calendars SET ${assignments}
     WHERE id = ${calId}::uuid AND project_id = ${proj.id}::uuid
     RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  if (!row) { res.status(404).json({ error: "Calendario non trovato" }); return; }
  await logActivity(proj.id, req.user!.id, "ps.calendar.update", { targetId: calId });
  res.json({ calendar: rowToCalendar(row) });
});

router.delete("/planning-studio/projects/:id/calendars/:calId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const calId = String(req.params.calId);
  if (!UUID_RE.test(calId)) { badId(res, "calId"); return; }
  await db.execute(sql`
    DELETE FROM ps_calendars WHERE id = ${calId}::uuid AND project_id = ${proj.id}::uuid
  `);
  await logActivity(proj.id, req.user!.id, "ps.calendar.delete", { targetId: calId });
  res.json({ ok: true });
});

// PUT /calendars/:calId/dates — sostituisce le eccezioni
router.put("/planning-studio/projects/:id/calendars/:calId/dates", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const calId = String(req.params.calId);
  if (!UUID_RE.test(calId)) { badId(res, "calId"); return; }
  if (!(await childInProject("ps_calendars", calId, proj.id))) {
    res.status(404).json({ error: "Calendario non trovato in questo progetto" }); return;
  }
  const list: any[] = Array.isArray(req.body?.dates) ? req.body.dates : [];
  // Transazione: DELETE + reinserimento atomici (senza, un errore a metà
  // lascerebbe il calendario senza eccezioni). Bump di updated_at così
  // ensureCategoriesFresh vede la modifica e risincronizza le categorie.
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM ps_calendar_dates WHERE calendar_id = ${calId}::uuid`);
    for (const d of list) {
      if (!d?.date) continue;
      await tx.execute(sql`
        INSERT INTO ps_calendar_dates (calendar_id, date, exception_type)
        VALUES (${calId}::uuid, ${d.date}::date, ${Number(d.exceptionType ?? 1)})
        ON CONFLICT (calendar_id, date) DO UPDATE SET exception_type = EXCLUDED.exception_type
      `);
    }
    await tx.execute(sql`UPDATE ps_calendars SET updated_at = now() WHERE id = ${calId}::uuid`);
  });
  await logActivity(proj.id, req.user!.id, "ps.calendar.dates", { targetId: calId, payload: { count: list.length } });
  res.json({ ok: true, count: list.length });
});

/* ────────────────────────────────────────────────────────────
 *  L4 — CORSE + ORARI
 * ──────────────────────────────────────────────────────────── */

router.get("/planning-studio/projects/:id/trips", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  // AUTO-REFRESH del calendario aziendale: prima di rispondere risincronizza
  // le categorie delle corse create/modificate dopo l'ultimo sync (senza
  // bisogno di reimport GTFS) — così filtro e chip di Corse e TTD sono freschi.
  try {
    const { ensureCategoriesFresh } = await import("./planning-studio-validity");
    await ensureCategoriesFresh(proj.id);
  } catch (e: any) {
    req.log?.warn?.({ err: e?.message }, "auto-refresh categorie fallito (non bloccante)");
  }
  const routeId = req.query.routeId ? String(req.query.routeId) : null;
  const variantId = req.query.variantId ? String(req.query.variantId) : null;
  // Filtro per CATEGORIA del calendario aziendale (validità): corse a cui è
  // esplicitamente assegnata la categoria (coerente con la colonna "Categorie").
  const categoryId = req.query.categoryId ? String(req.query.categoryId) : null;
  const r = await db.execute(sql`
    SELECT t.*,
           (SELECT st.departure_time FROM ps_stop_times st
             WHERE st.trip_id = t.id ORDER BY st.stop_seq LIMIT 1) AS first_departure,
           v.headsign AS variant_headsign
      FROM ps_trips t
      LEFT JOIN ps_route_variants v ON v.id = t.variant_id
     WHERE t.project_id = ${proj.id}::uuid
       AND (${routeId}::uuid IS NULL OR t.route_id = ${routeId}::uuid)
       AND (${variantId}::uuid IS NULL OR t.variant_id = ${variantId}::uuid)
       AND (${categoryId}::uuid IS NULL
            OR EXISTS (
                 SELECT 1 FROM ps_trip_category_validity cv
                  WHERE cv.trip_id = t.id AND cv.category_id = ${categoryId}::uuid)
            -- OMBRELLO: filtrando per un periodo scuole_chiuse_<slug> compaiono
            -- anche le corse con la categoria NUDA "scuole_chiuse" (che vale in
            -- tutti i periodi). Coerente con matrice, UDP e km.
            OR (
                 EXISTS (SELECT 1 FROM ps_validity_categories fc
                          WHERE fc.id = ${categoryId}::uuid AND fc.code LIKE 'scuole_chiuse%')
                 AND EXISTS (SELECT 1 FROM ps_trip_category_validity cv2
                               JOIN ps_validity_categories c2 ON c2.id = cv2.category_id
                              WHERE cv2.trip_id = t.id AND c2.code = 'scuole_chiuse')
               ))
     ORDER BY first_departure NULLS LAST, t.created_at ASC
     LIMIT 5000
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  const trips = rows.map(rowToTrip);
  // Day-type validi per corsa (feriale/sabato/festivo/…): servono ai filtri
  // per giorno di TTD e Corse. Best-effort: le tabelle possono non esistere.
  if (trips.length) {
    try {
      const idsLiteral = `{${trips.map((t: any) => t.id).join(",")}}`;
      const dv = await db.execute(sql`
        SELECT v.trip_id, dt.code
          FROM ps_trip_day_validity v
          JOIN ps_day_types dt ON dt.id = v.day_type_id
         WHERE v.is_valid = true AND v.trip_id = ANY(${idsLiteral}::uuid[])
      `);
      const byTrip = new Map<string, string[]>();
      for (const row of ((dv as any).rows ?? []) as any[]) {
        const a = byTrip.get(row.trip_id) ?? [];
        if (!a.includes(row.code)) a.push(row.code);
        byTrip.set(row.trip_id, a);
      }
      for (const t of trips as any[]) t.dayTypeCodes = byTrip.get(t.id) ?? [];
    } catch { /* validità non configurata */ }
    // Categorie del calendario aziendale per corsa (chip in Corse e TTD).
    // lostCategories: righe della corsa che puntano a una categoria che non
    // esiste più (cancellata prima che la cancellazione di una categoria in
    // uso fosse rifiutata). Il calcolo della validità le conta: una corsa che
    // ha solo quelle non vale in nessun giorno. Qui si contano perché la
    // pagina le mostri, invece di una casella vuota.
    try {
      const idsLiteral = `{${trips.map((t: any) => t.id).join(",")}}`;
      const cv = await db.execute(sql`
        SELECT cv.trip_id, c.id, c.code, c.name, c.color
          FROM ps_trip_category_validity cv
          LEFT JOIN ps_validity_categories c ON c.id = cv.category_id
         WHERE cv.trip_id = ANY(${idsLiteral}::uuid[])
         ORDER BY c.sort_order, c.name
      `);
      const catsByTrip = new Map<string, any[]>();
      const lostByTrip = new Map<string, number>();
      for (const row of ((cv as any).rows ?? []) as any[]) {
        if (row.id == null) { lostByTrip.set(row.trip_id, (lostByTrip.get(row.trip_id) ?? 0) + 1); continue; }
        const a = catsByTrip.get(row.trip_id) ?? [];
        a.push({ id: row.id, code: row.code, name: row.name, color: row.color });
        catsByTrip.set(row.trip_id, a);
      }
      for (const t of trips as any[]) {
        t.categories = catsByTrip.get(t.id) ?? [];
        t.lostCategories = lostByTrip.get(t.id) ?? 0;
      }
    } catch { /* categorie non configurate */ }
  }
  res.json({ trips });
});

router.post("/planning-studio/projects/:id/trips", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const b = req.body || {};
  if (!UUID_RE.test(String(b.routeId ?? "")) || !UUID_RE.test(String(b.variantId ?? ""))) {
    res.status(400).json({ error: "routeId e variantId obbligatori" }); return;
  }
  const r = await db.execute(sql`
    INSERT INTO ps_trips (project_id, route_id, variant_id, calendar_id,
                          headsign, short_name, direction, block_id, attributes)
    VALUES (${proj.id}::uuid, ${b.routeId}::uuid, ${b.variantId}::uuid,
            ${b.calendarId ?? null}, ${b.headsign ?? null}, ${b.shortName ?? null},
            ${b.direction ?? 0}, ${b.blockId ?? null},
            ${JSON.stringify(b.attributes ?? {})}::jsonb)
    RETURNING *
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.trip.create", { targetId: row.id });
  res.json({ trip: rowToTrip(row) });
});

router.delete("/planning-studio/projects/:id/trips/:tripId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const tripId = String(req.params.tripId);
  if (!UUID_RE.test(tripId)) { badId(res, "tripId"); return; }
  // Elimina la corsa SOLO se appartiene al progetto. Le sue righe di
  // ps_trip_category_validity le porta via la chiave esterna (migrazione
  // 0010); la pulizia esplicita resta, e solo se la DELETE ha davvero rimosso
  // la corsa (evita di cancellare la validità di una corsa in un altro progetto).
  const deleted = await db.transaction(async (tx) => {
    const r = await tx.execute(sql`
      DELETE FROM ps_trips WHERE id = ${tripId}::uuid AND project_id = ${proj.id}::uuid
      RETURNING id
    `);
    const hit = !!((r as any).rows?.[0] ?? (r as any)[0]);
    if (hit) await tx.execute(sql`DELETE FROM ps_trip_category_validity WHERE trip_id = ${tripId}::uuid`);
    return hit;
  });
  if (!deleted) { res.status(404).json({ error: "Corsa non trovata in questo progetto" }); return; }
  await logActivity(proj.id, req.user!.id, "ps.trip.delete", { targetId: tripId });
  res.json({ ok: true });
});

router.get("/planning-studio/projects/:id/trips/:tripId/stop-times", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const tripId = String(req.params.tripId);
  if (!UUID_RE.test(tripId)) { badId(res, "tripId"); return; }
  const r = await db.execute(sql`
    SELECT st.*, s.name AS stop_name, s.code AS stop_code
      FROM ps_stop_times st
      JOIN ps_stops s ON s.id = st.stop_id
     WHERE st.trip_id = ${tripId}::uuid
     ORDER BY st.stop_seq ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({
    stopTimes: rows.map(r => ({
      tripId: r.trip_id,
      stopSeq: r.stop_seq,
      stopId: r.stop_id,
      stopName: r.stop_name,
      stopCode: r.stop_code,
      arrivalTime: r.arrival_time,
      departureTime: r.departure_time,
      pickupType: r.pickup_type,
      dropOffType: r.drop_off_type,
      timepoint: r.timepoint,
      shapeDistTraveled: r.shape_dist_traveled,
    })),
  });
});

// POST /stop-times/bulk — orari di MOLTE corse in una sola chiamata.
// Nato per il TTD (orario grafico): la versione corsa-per-corsa generava
// centinaia di GET e faceva scattare il rate limiter (429).
//
// Il foglio turno guida della Fucina chiede con l'id del PROGETTO DI ESERCIZIO
// (quello nell'URL /fucina/:id), non con quello di Planning Studio: prima la
// richiesta finiva in 404 e il foglio usciva senza fermate intermedie. Se l'id
// non è un progetto Planning Studio accessibile, si prova come progetto di
// esercizio accessibile e si leggono le corse del suo progetto Planning Studio
// (legame diretto o attraverso l'UDP). Solo lettura.
async function progettoPsDelleCorse(req: Request, res: Response): Promise<string | null> {
  const id = String(req.params.id || "");
  if (!UUID_RE.test(id)) { badId(res, "ID progetto"); return null; }
  const proj = await loadProjectAccessible(id, req.user!.id);
  if (proj) return String(proj.id);
  const userId = req.user!.id;
  const r = await db.execute(sql`
    SELECT COALESCE(p.planning_studio_project_id,
                    (SELECT vu.project_id FROM ps_validity_units vu WHERE vu.id = p.validity_unit_id))::text AS ps
      FROM scheduling_projects p
      LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.id = ${id}::uuid
       AND (p.owner_user_id = ${userId}::uuid OR pm.user_id IS NOT NULL)
     LIMIT 1`);
  const ps = ((r as any).rows?.[0] ?? (r as any)[0])?.ps as string | null | undefined;
  if (ps) return String(ps);
  res.status(404).json({ error: "Progetto non trovato o non accessibile" });
  return null;
}

router.post("/planning-studio/projects/:id/stop-times/bulk", async (req, res): Promise<void> => {
  const psId = await progettoPsDelleCorse(req, res); if (!psId) return;
  const proj = { id: psId };
  const tripIds: string[] = Array.isArray(req.body?.tripIds)
    ? req.body.tripIds.filter((t: unknown) => UUID_RE.test(String(t))).slice(0, 2000)
    : [];
  if (tripIds.length === 0) { res.json({ stopTimesByTrip: {} }); return; }
  // array come literal Postgres: l'interpolazione diretta genera una tupla invalida
  const idsLiteral = `{${tripIds.join(",")}}`;
  const r = await db.execute(sql`
    SELECT st.*, s.name AS stop_name, s.code AS stop_code
      FROM ps_stop_times st
      JOIN ps_stops s ON s.id = st.stop_id
      JOIN ps_trips t ON t.id = st.trip_id
     WHERE st.trip_id = ANY(${idsLiteral}::uuid[])
       AND t.project_id = ${proj.id}::uuid
     ORDER BY st.trip_id, st.stop_seq ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  const byTrip: Record<string, any[]> = {};
  for (const row of rows) {
    (byTrip[row.trip_id] ??= []).push({
      tripId: row.trip_id,
      stopSeq: row.stop_seq,
      stopId: row.stop_id,
      stopName: row.stop_name,
      stopCode: row.stop_code,
      arrivalTime: row.arrival_time,
      departureTime: row.departure_time,
      pickupType: row.pickup_type,
      dropOffType: row.drop_off_type,
      timepoint: row.timepoint,
      shapeDistTraveled: row.shape_dist_traveled,
    });
  }
  // Il colore della linea di ogni corsa: il foglio turno della Fucina mette il
  // numero della linea in un bollino del suo colore.
  const rc = await db.execute(sql`
    SELECT t.id AS trip_id, r.color
      FROM ps_trips t
      JOIN ps_routes r ON r.id = t.route_id
     WHERE t.id = ANY(${idsLiteral}::uuid[])
       AND t.project_id = ${proj.id}::uuid
  `);
  const lineColorByTrip: Record<string, string> = {};
  for (const row of ((rc as any).rows ?? (rc as any) ?? []) as any[]) {
    const c = normalizzaColore(row.color);
    if (c) lineColorByTrip[row.trip_id] = c;
  }
  res.json({ stopTimesByTrip: byTrip, lineColorByTrip });
});

// PUT /trips/:tripId/stop-times — sostituisce gli orari
router.put("/planning-studio/projects/:id/trips/:tripId/stop-times", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const tripId = String(req.params.tripId);
  if (!UUID_RE.test(tripId)) { badId(res, "tripId"); return; }
  if (!(await childInProject("ps_trips", tripId, proj.id))) {
    res.status(404).json({ error: "Corsa non trovata in questo progetto" }); return;
  }
  const list: any[] = Array.isArray(req.body?.stopTimes) ? req.body.stopTimes : [];
  // Validazione formato HH:MM:SS (consente >24)
  for (const st of list) {
    if (!UUID_RE.test(String(st.stopId ?? ""))) {
      res.status(400).json({ error: "stopId non valido" }); return;
    }
    if (!HHMMSS_RE.test(String(st.arrivalTime ?? "")) || !HHMMSS_RE.test(String(st.departureTime ?? ""))) {
      res.status(400).json({ error: "arrivalTime/departureTime devono essere HH:MM:SS" }); return;
    }
  }
  // Transazione: DELETE + reinserimento atomici. Senza, un INSERT fallito dopo
  // il DELETE già committato lascerebbe la corsa senza orari (perdita dati).
  let seq = 1;
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM ps_stop_times WHERE trip_id = ${tripId}::uuid`);
    for (const st of list) {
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
  });
  await logActivity(proj.id, req.user!.id, "ps.trip.stop-times", { targetId: tripId, payload: { count: seq - 1 } });
  res.json({ ok: true, count: seq - 1 });
});

// PUT /trips/stop-times-bulk — riscrive gli orari di PIÙ corse in UNA
// transazione (zona Percorrenze, «applica tempi di tratta al percorso»).
// Tutto-o-niente: una riga invalida rifiuta l'intero lotto prima di scrivere.
router.put("/planning-studio/projects/:id/trips/stop-times-bulk", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const trips: any[] = Array.isArray(req.body?.trips) ? req.body.trips : [];
  if (trips.length === 0) { res.status(400).json({ error: "trips vuoto" }); return; }
  if (trips.length > 200) { res.status(400).json({ error: `${trips.length} corse superano il limite di 200 per lotto` }); return; }
  const tripIds = trips.map(t => String(t?.tripId ?? ""));
  if (tripIds.some(id => !UUID_RE.test(id)) || new Set(tripIds).size !== tripIds.length) {
    res.status(400).json({ error: "tripId mancanti, non validi o duplicati" }); return;
  }
  for (const t of trips) {
    const list: any[] = Array.isArray(t.stopTimes) ? t.stopTimes : [];
    if (list.length < 2) { res.status(400).json({ error: `Corsa ${t.tripId}: servono almeno 2 transiti` }); return; }
    for (const st of list) {
      if (!UUID_RE.test(String(st.stopId ?? ""))) { res.status(400).json({ error: `Corsa ${t.tripId}: stopId non valido` }); return; }
      if (!HHMMSS_RE.test(String(st.arrivalTime ?? "")) || !HHMMSS_RE.test(String(st.departureTime ?? ""))) {
        res.status(400).json({ error: `Corsa ${t.tripId}: arrivalTime/departureTime devono essere HH:MM:SS` }); return;
      }
    }
  }
  const owned = await db.execute(sql`
    SELECT id FROM ps_trips WHERE project_id = ${proj.id}::uuid AND id = ANY(${tripIds}::uuid[])
  `);
  const ownedIds = new Set(((owned as any).rows ?? owned).map((r: any) => r.id));
  const missing = tripIds.filter(id => !ownedIds.has(id));
  if (missing.length > 0) {
    res.status(404).json({ error: `${missing.length} corse non trovate in questo progetto`, missing: missing.slice(0, 10) }); return;
  }
  let total = 0;
  await db.transaction(async (tx) => {
    for (const t of trips) {
      const tripId = String(t.tripId);
      await tx.execute(sql`DELETE FROM ps_stop_times WHERE trip_id = ${tripId}::uuid`);
      let seq = 1;
      for (const st of t.stopTimes as any[]) {
        await tx.execute(sql`
          INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time,
                                     pickup_type, drop_off_type, timepoint, shape_dist_traveled)
          VALUES (${tripId}::uuid, ${seq}, ${String(st.stopId)}::uuid,
                  ${st.arrivalTime}, ${st.departureTime},
                  ${st.pickupType ?? 0}, ${st.dropOffType ?? 0},
                  ${st.timepoint ?? 1}, ${st.shapeDistTraveled ?? null})
        `);
        seq++; total++;
      }
    }
  });
  await logActivity(proj.id, req.user!.id, "ps.trips.stop-times-bulk", { payload: { trips: trips.length, stopTimes: total } });
  res.json({ ok: true, count: total, tripsUpdated: trips.length });
});

/* ════════════════════════════════════════════════════════════
 *  ROUTE-SNAP (OSRM proxy con cache)
 * ════════════════════════════════════════════════════════════ */

const OSRM_BASE = process.env.OSRM_URL || "https://router.project-osrm.org";

function roundCoord(n: number): number {
  // 6 decimali ≈ 11 cm. Coerente con quanto OSRM tollera per cache hit.
  return Math.round(n * 1e6) / 1e6;
}

async function snapSegment(
  mode: string,
  a: [number, number], b: [number, number]
): Promise<{ geometry: any; distanceM: number; durationS: number } | null> {
  const fromLon = roundCoord(a[0]), fromLat = roundCoord(a[1]);
  const toLon   = roundCoord(b[0]), toLat   = roundCoord(b[1]);

  // 1. Cache lookup
  const cached = await db.execute(sql`
    SELECT geometry, distance_m, duration_s FROM ps_route_snap_cache
     WHERE mode = ${mode}
       AND from_lon = ${fromLon} AND from_lat = ${fromLat}
       AND to_lon = ${toLon}     AND to_lat = ${toLat}
     LIMIT 1
  `);
  const hit: any = (cached as any).rows?.[0] ?? (cached as any)[0];
  if (hit) return { geometry: hit.geometry, distanceM: Number(hit.distance_m), durationS: Number(hit.duration_s) };

  // 2. OSRM (driving fisso per ora; mode 'manual' non chiama OSRM ed è gestito a monte)
  if (mode !== "driving") return null;

  const profile = "driving";
  const url = `${OSRM_BASE}/route/v1/${profile}/${fromLon},${fromLat};${toLon},${toLat}`
            + `?overview=full&geometries=geojson&continue_straight=false`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j: any = await r.json();
    const route = j?.routes?.[0];
    if (!route?.geometry) return null;
    const geom = route.geometry; // GeoJSON LineString
    const distanceM = Number(route.distance) || 0;
    const durationS = Number(route.duration) || 0;
    // 3. Cache write (ON CONFLICT DO NOTHING)
    await db.execute(sql`
      INSERT INTO ps_route_snap_cache (mode, from_lon, from_lat, to_lon, to_lat, geometry, distance_m, duration_s)
      VALUES (${mode}, ${fromLon}, ${fromLat}, ${toLon}, ${toLat},
              ${JSON.stringify(geom)}::jsonb, ${distanceM}, ${durationS})
      ON CONFLICT (mode, from_lon, from_lat, to_lon, to_lat) DO NOTHING
    `);
    return { geometry: geom, distanceM, durationS };
  } catch (e: any) {
    console.warn("[osrm] fetch failed:", e?.message || e);
    return null;
  }
}

/** Snap dell'INTERA sequenza in una sola chiamata OSRM (chunk da 25 coordinate).
 *  Vantaggi vs per-coppia: OSRM considera la direzione di attraversamento dei
 *  punti intermedi (niente zig-zag tra chiamate indipendenti) e le legs danno i
 *  km SU STRADA per ogni tratta fermata→fermata. curbMask[i]=true (opt-in)
 *  forza l'arrivo lato marciapiede su quel punto. */
async function snapSequenceOSRM(
  coords: [number, number][],
  curbMask: boolean[] | null,
): Promise<{ geometry: [number, number][]; legs: { distanceM: number; durationS: number }[]; distanceM: number; durationS: number } | null> {
  const rounded = coords.map(c => [roundCoord(c[0]), roundCoord(c[1])] as [number, number]);
  const key = createHash("sha1")
    .update(JSON.stringify({ v: 3, curb: curbMask ?? false, rounded }))
    .digest("hex");
  try {
    const hit = await db.execute(sql`SELECT payload FROM ps_route_snap_multi_cache WHERE key = ${key} LIMIT 1`);
    const row: any = (hit as any).rows?.[0] ?? (hit as any)[0];
    if (row?.payload) return row.payload;
  } catch { /* cache best-effort */ }

  const CHUNK = 25; // prudente per l'OSRM pubblico (limite coordinate per richiesta)
  const allLegs: { distanceM: number; durationS: number }[] = [];
  const line: [number, number][] = [];
  for (let start = 0; start < rounded.length - 1; start += CHUNK - 1) {
    const part = rounded.slice(start, Math.min(start + CHUNK, rounded.length));
    if (part.length < 2) break;
    const coordStr = part.map(c => `${c[0]},${c[1]}`).join(";");
    const approaches = curbMask
      ? `&approaches=${curbMask.slice(start, start + part.length).map(f => (f ? "curb" : "unrestricted")).join(";")}`
      : "";
    // Niente continue_straight forzato (OSRM decide: vietarlo genera loop
    // assurdi quando serve un'inversione) e snapping di default (snapping=any
    // aggancia anche strade chiuse/private → deviazioni fuori strada).
    const url = `${OSRM_BASE}/route/v1/driving/${coordStr}`
              + `?overview=full&geometries=geojson${approaches}`;
    let route: any = null;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) return null;
      const j: any = await r.json();
      route = j?.routes?.[0];
    } catch (e: any) {
      console.warn("[osrm-multi] fetch failed:", e?.message || e);
      return null;
    }
    const cs: [number, number][] = route?.geometry?.coordinates ?? [];
    const legs: any[] = route?.legs ?? [];
    if (cs.length < 2 || legs.length !== part.length - 1) return null;
    for (const c of cs) {
      if (line.length && line[line.length - 1][0] === c[0] && line[line.length - 1][1] === c[1]) continue;
      line.push([c[0], c[1]]);
    }
    for (const l of legs) allLegs.push({ distanceM: Number(l.distance) || 0, durationS: Number(l.duration) || 0 });
  }
  if (line.length < 2 || allLegs.length !== rounded.length - 1) return null;
  const out = {
    geometry: line,
    legs: allLegs,
    distanceM: allLegs.reduce((s, l) => s + l.distanceM, 0),
    durationS: allLegs.reduce((s, l) => s + l.durationS, 0),
  };
  try {
    await db.execute(sql`
      INSERT INTO ps_route_snap_multi_cache (key, payload)
      VALUES (${key}, ${JSON.stringify(out)}::jsonb)
      ON CONFLICT (key) DO NOTHING
    `);
  } catch { /* cache best-effort */ }
  return out;
}

/* ─── Geometria zone vietate: test attraversamento polyline × poligono ─── */
function pointInPolygon(p: [number, number], poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (((yi > p[1]) !== (yj > p[1]))
        && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function segsIntersect(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): boolean {
  const o = (p: [number, number], q: [number, number], r: [number, number]) =>
    Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
  return o1 !== o2 && o3 !== o4;
}
function lineCrossesPolygon(line: [number, number][], poly: [number, number][]): boolean {
  if (poly.length < 3) return false;
  for (const v of line) if (pointInPolygon(v, poly)) return true;
  for (let i = 0; i < line.length - 1; i++) {
    for (let j = 0; j < poly.length; j++) {
      if (segsIntersect(line[i], line[i + 1], poly[j], poly[(j + 1) % poly.length])) return true;
    }
  }
  return false;
}

/** I tracciati salvati del progetto, come candidati al ricalco (solo coordinate
 *  valide). 'escludi' = la variante che si sta ridisegnando. */
async function tracciatiDelProgetto(projectId: string, escludi: string | null): Promise<TracciatoCandidato[]> {
  const r = await db.execute(sql`
    SELECT s.variant_id, s.geometry, v.name AS percorso, v.code AS codice, rt.short_name AS linea
      FROM ps_shapes s
      JOIN ps_route_variants v ON v.id = s.variant_id
      JOIN ps_routes rt ON rt.id = v.route_id
     WHERE s.project_id = ${projectId}::uuid
       AND (${escludi}::uuid IS NULL OR s.variant_id <> ${escludi}::uuid)
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  return rows.map(x => ({
    variantId: String(x.variant_id), linea: String(x.linea ?? ""), percorso: String(x.percorso ?? ""),
    codice: x.codice != null ? String(x.codice) : null,
    coordinate: coordinateValide(x.geometry),
  })).filter(c => c.coordinate.length >= 2);
}

const puntoValido = (p: any): [number, number] | null => {
  const lng = Number(p?.[0]), lat = Number(p?.[1]);
  return Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90 ? [lng, lat] : null;
};

/** Un percorso OSRM a tappe, diviso nelle sue tratte (una per coppia di tappe
 *  consecutive), a blocchi da 25 coordinate. null se il router non risponde. */
async function tratteOSRM(coords: LngLat[]): Promise<LngLat[][] | null> {
  const CHUNK = 25;
  const out: LngLat[][] = [];
  for (let start = 0; start < coords.length - 1; start += CHUNK - 1) {
    const part = coords.slice(start, Math.min(start + CHUNK, coords.length));
    if (part.length < 2) break;
    const coordStr = part.map(c => `${roundCoord(c[0])},${roundCoord(c[1])}`).join(";");
    try {
      const r = await fetch(`${OSRM_BASE}/route/v1/driving/${coordStr}?overview=full&geometries=geojson`,
        { signal: AbortSignal.timeout(10000) });
      if (!r.ok) return null;
      const j: any = await r.json();
      const geom: LngLat[] = j?.routes?.[0]?.geometry?.coordinates ?? [];
      const tappe: LngLat[] = Array.isArray(j?.waypoints) ? j.waypoints.map((w: any) => w?.location) : [];
      if (geom.length < 2 || tappe.length !== part.length || tappe.some(t => !Array.isArray(t))) return null;
      out.push(...trattePerTappe(geom, tappe));
    } catch (e: any) {
      console.warn("[osrm-asse] fetch failed:", e?.message || e);
      return null;
    }
  }
  return out.length === coords.length - 1 ? out : null;
}

/** POST /planning-studio/route-snap/asse-fermate
 *  body: { points: [[lng,lat], …], fermate: boolean[], raggioM?: number }
 *  Porta il punto d'aggancio delle fermate intermedie indicate in `fermate`
 *  sulla strada che la linea fa comunque fra il punto prima e quello dopo (vedi
 *  asse-fermate.ts): una fermata un po' fuori asse non trascina più il percorso
 *  dentro una traversa o uno spiazzo. Le fermate più lontane di `raggioM` dalla
 *  strada (default 30 m, come la verifica del tracciato; massimo 80) restano dove sono. Non scrive niente. */
router.post("/planning-studio/route-snap/asse-fermate", async (req, res): Promise<void> => {
  const b = req.body || {};
  const pts: any[] = Array.isArray(b.points) ? b.points : [];
  if (pts.length < 2 || pts.length > 600) { res.status(400).json({ error: "points: da 2 a 600 coppie [lng,lat]" }); return; }
  const punti: LngLat[] = pts.map((p: any) => [Number(p?.[0]), Number(p?.[1])] as LngLat);
  if (punti.some(c => !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || Math.abs(c[0]) > 180 || Math.abs(c[1]) > 90)) {
    res.status(400).json({ error: "coordinate non valide" }); return;
  }
  const fermate: boolean[] = Array.isArray(b.fermate) && b.fermate.length === punti.length
    ? b.fermate.map((x: unknown) => x === true) : [];
  if (fermate.length !== punti.length) { res.status(400).json({ error: "fermate: un vero/falso per ogni punto" }); return; }
  const raggioM = Number.isFinite(Number(b.raggioM)) ? Math.max(5, Math.min(80, Number(b.raggioM))) : 30;
  const interne = fermate.map((f, k) => f && k > 0 && k < punti.length - 1 ? k : -1).filter(k => k >= 0);
  if (interne.length === 0) { res.json({ points: punti, spostate: [], lontane: [] }); return; }

  // La strada passante di ogni fermata: poche fermate → un percorso a due
  // punti per ciascuna (in cache); tante → due percorsi a tappe alterne (pari e
  // dispari), dove la tratta k-1 → k+1 salta proprio la fermata k.
  const passanti = new Map<number, LngLat[]>();
  if (interne.length <= 6) {
    await Promise.all(interne.map(async k => {
      const seg = await snapSegment("driving", punti[k - 1], punti[k + 1]);
      const cs: LngLat[] = (seg?.geometry?.coordinates ?? []) as LngLat[];
      if (cs.length >= 2) passanti.set(k, cs);
    }));
  } else {
    for (const parita of [0, 1]) {
      if (!interne.some(k => (k - 1) % 2 === parita)) continue;
      const idx = punti.map((_, i) => i).filter(i => i % 2 === parita);
      if (idx.length < 2) continue;
      const tratte = await tratteOSRM(idx.map(i => punti[i]));
      if (!tratte) continue;
      for (let q = 0; q < idx.length - 1; q++) {
        const k = idx[q] + 1;
        if (idx[q + 1] === k + 1 && fermate[k]) passanti.set(k, tratte[q]);
      }
    }
  }
  const esito = ancoraAllAsse(punti, fermate, k => passanti.get(k) ?? null, raggioM);
  res.json({ points: esito.punti, spostate: esito.spostate, lontane: esito.lontane });
});

/** POST /planning-studio/route-snap/ricalchi
 *  body: { projectId: uuid, da: [lng,lat], a: [lng,lat], escludiVariante?: uuid }
 *  Le linee del progetto che fanno il tratto da→a (nello stesso verso), dalla
 *  più corta, coi punti del ricalco: l'operatore (o Argos) sceglie da quale
 *  copiare la strada. Solo sui progetti che l'utente può aprire. */
router.post("/planning-studio/route-snap/ricalchi", async (req, res): Promise<void> => {
  const b = req.body || {};
  const projectId = typeof b.projectId === "string" && UUID_RE.test(b.projectId) ? b.projectId : null;
  if (!projectId) { res.status(400).json({ error: "projectId obbligatorio" }); return; }
  if (!(await loadProjectAccessible(projectId, req.user!.id))) {
    res.status(404).json({ error: "Progetto non trovato o non accessibile" }); return;
  }
  const da = puntoValido(b.da), a = puntoValido(b.a);
  if (!da || !a) { res.status(400).json({ error: "da e a: coppie [lng, lat] valide" }); return; }
  const escludi = typeof b.escludiVariante === "string" && UUID_RE.test(b.escludiVariante) ? b.escludiVariante : null;
  const ricalchi = elencaRicalchi(await tracciatiDelProgetto(projectId, escludi), da, a, 8);
  res.json({
    ricalchi: ricalchi.map(r => ({
      variantId: r.variantId, linea: r.linea, percorso: r.percorso, codice: r.codice,
      metri: Math.round(r.metri), punti: r.punti, intermedi: r.intermedi,
    })),
  });
});

/** GET /planning-studio/projects/:id/variants/:variantId/verifica-tracciato
 *  Il tracciato di un percorso misurato tratto per tratto e confrontato con le
 *  altre linee del progetto che fanno lo stesso tratto: i giri nelle stradine,
 *  le rette dove la strada curva, i tratti che non passano dalle fermate, e per
 *  ognuno la linea su cui ricalcarlo. Sola lettura.
 *
 *  POST, stesso indirizzo: la stessa verifica sulla COPIA DI LAVORO dell'editor
 *  (fermate e tracciato non ancora salvati) — l'operatore controlla il disegno
 *  mentre lo corregge, senza salvare a ogni prova.
 *  body: { fermate: [{ nome?, lat, lon }, …], tracciato: [[lng, lat], …] } */
const VERIFICA_MAX_FERMATE = 500;
const VERIFICA_MAX_PUNTI = 60_000;

async function verificaDellaVariante(
  req: Request, res: Response,
  lavoro: ((v: any) => { fermate: { nome: string; lat: number; lon: number }[]; tracciato: [number, number][] } | string) | null,
): Promise<void> {
  const proj = await requireProject(req, res); if (!proj) return;
  const variantId = String(req.params.variantId);
  if (!UUID_RE.test(variantId)) { badId(res, "variantId"); return; }
  const vr = await db.execute(sql`
    SELECT v.id, v.name, v.code, v.direction, rt.short_name AS linea
      FROM ps_route_variants v JOIN ps_routes rt ON rt.id = v.route_id
     WHERE v.id = ${variantId}::uuid AND v.project_id = ${proj.id}::uuid LIMIT 1`);
  const v: any = (vr as any).rows?.[0];
  if (!v) { res.status(404).json({ error: "Variante non trovata in questo progetto" }); return; }
  let fermate: { nome: string; lat: number; lon: number }[];
  let tracciato: [number, number][];
  let km: number | null;
  if (lavoro) {
    const l = lavoro(v);
    if (typeof l === "string") { res.status(400).json({ error: l }); return; }
    ({ fermate, tracciato } = l);
    km = null;
  } else {
    const sr = await db.execute(sql`
      SELECT s.name, s.lat, s.lon FROM ps_variant_stops vs JOIN ps_stops s ON s.id = vs.stop_id
       WHERE vs.variant_id = ${variantId}::uuid ORDER BY vs.seq ASC`);
    fermate = ((sr as any).rows ?? [])
      .map((x: any) => ({ nome: String(x.name ?? ""), lat: Number(x.lat), lon: Number(x.lon) }))
      .filter((f: any) => Number.isFinite(f.lat) && Number.isFinite(f.lon));
    const shr = await db.execute(sql`SELECT geometry, distance_m FROM ps_shapes WHERE variant_id = ${variantId}::uuid LIMIT 1`);
    const sh: any = (shr as any).rows?.[0];
    tracciato = coordinateValide(sh?.geometry);
    km = sh?.distance_m != null ? Math.round(Number(sh.distance_m) / 10) / 100 : null;
  }
  const base = {
    variantId, linea: v.linea ?? null, nome: v.name ?? null, codice: v.code ?? null, direzione: v.direction,
    fermate: fermate.length, km,
  };
  if (fermate.length < 2 || tracciato.length < 2) {
    res.json({ ...base, tracciato: false, tratti: [], problemi: 0 }); return;
  }
  const tratti = verificaTracciato(fermate, tracciato, await tracciatiDelProgetto(proj.id, variantId));
  res.json({ ...base, tracciato: true, tratti, problemi: tratti.filter(t => t.problema).length });
}

router.get("/planning-studio/projects/:id/variants/:variantId/verifica-tracciato", async (req, res): Promise<void> => {
  await verificaDellaVariante(req, res, null);
});

router.post("/planning-studio/projects/:id/variants/:variantId/verifica-tracciato", async (req, res): Promise<void> => {
  const b = req.body || {};
  await verificaDellaVariante(req, res, () => {
    if (!Array.isArray(b.fermate) || b.fermate.length > VERIFICA_MAX_FERMATE) {
      return `fermate: elenco di al massimo ${VERIFICA_MAX_FERMATE} fermate`;
    }
    const fermate: { nome: string; lat: number; lon: number }[] = [];
    for (const f of b.fermate) {
      const lat = Number(f?.lat), lon = Number(f?.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return "fermate: ogni fermata vuole lat e lon validi";
      }
      fermate.push({ nome: typeof f?.nome === "string" ? f.nome.slice(0, 200) : "", lat, lon });
    }
    if (!Array.isArray(b.tracciato) || b.tracciato.length > VERIFICA_MAX_PUNTI) {
      return `tracciato: al massimo ${VERIFICA_MAX_PUNTI} coppie [lng, lat]`;
    }
    return { fermate, tracciato: coordinateValide({ type: "LineString", coordinates: b.tracciato }) };
  });
});

/** POST /planning-studio/route-snap
 *  body: { mode?: 'driving'|'manual', points: [[lng,lat], ...],
 *          modes?: ('driving'|'manual'|'ricalca')[] — modo PER SEGMENTO: 'manual' =
 *                                        linea retta; 'ricalca' = il pezzo del
 *                                        tracciato di un'ALTRA linea del progetto
 *                                        che fa lo stesso tratto (sensi vietati
 *                                        consentiti ai bus), coi punti intermedi,
 *          escludiVariante?: uuid           — la variante che si sta ridisegnando
 *                                        (il suo tracciato vecchio non vale),
 *          ricalcaDa?: (uuid|null)[]        — per i tratti 'ricalca': copia SOLO da
 *                                        questa variante (scelta dell'operatore),
 *          curb?: boolean (default true)    — arrivo lato marciapiede alle fermate,
 *          curbMask?: boolean[]             — quali punti sono fermate (curb) vs via liberi,
 *          projectId?: uuid                 — abilita il check zone vietate }
 *  Percorso sull'asse strada via OSRM multi-punto (fallback per-coppia, poi linea
 *  retta), km per tratta dalle legs, violazioni zone vietate nel risultato. */
router.post("/planning-studio/route-snap", async (req, res): Promise<void> => {
  const b = req.body || {};
  const mode = typeof b.mode === "string" ? b.mode : "driving";
  const pts: any[] = Array.isArray(b.points) ? b.points : [];
  if (pts.length < 2) { res.status(400).json({ error: "points: almeno 2 coppie [lng,lat]" }); return; }
  const coords: [number, number][] = pts.map((p: any) => {
    const lng = Number(p[0]), lat = Number(p[1]);
    return [lng, lat];
  });
  if (coords.some(c => !isFinite(c[0]) || !isFinite(c[1]))) {
    res.status(400).json({ error: "coordinate non valide" }); return;
  }

  const nSeg = coords.length - 1;
  // Modo per segmento: 'manual' globale vince; altrimenti b.modes[i] per-tratta.
  const modesIn: any[] = Array.isArray(b.modes) ? b.modes : [];
  const segModes: ("driving" | "manual" | "ricalca")[] = Array.from({ length: nSeg }, (_, i) =>
    mode === "manual" || modesIn[i] === "manual" ? "manual" : modesIn[i] === "ricalca" ? "ricalca" : "driving");

  // Progetto: le zone vietate e il ricalco leggono dati SUOI, quindi solo se
  // chi chiede lo può aprire (prima le zone si leggevano per qualunque id).
  const projectId = typeof b.projectId === "string" && UUID_RE.test(b.projectId) ? b.projectId : null;
  if (projectId && !(await loadProjectAccessible(projectId, req.user!.id))) {
    res.status(404).json({ error: "Progetto non trovato o non accessibile" }); return;
  }
  if (segModes.includes("ricalca") && !projectId) {
    res.status(400).json({ error: "ricalca: serve projectId (si ricalca sui tracciati del progetto)" }); return;
  }
  const escludi = typeof b.escludiVariante === "string" && UUID_RE.test(b.escludiVariante) ? b.escludiVariante : null;
  // ricalcaDa[i] = la variante da cui copiare il tratto i (scelta dall'operatore)
  const ricalcaDa: (string | null)[] = Array.from({ length: nSeg }, (_, i) => {
    const v = Array.isArray(b.ricalcaDa) ? b.ricalcaDa[i] : null;
    return typeof v === "string" && UUID_RE.test(v) ? v : null;
  });
  let candidati: TracciatoCandidato[] | null = null;
  const caricaCandidati = async (): Promise<TracciatoCandidato[]> => {
    if (!candidati) candidati = await tracciatiDelProgetto(projectId!, escludi);
    return candidati;
  };
  // Curb: default ON. curbMask dice quali punti sono FERMATE (arrivo lato
  // marciapiede); i via liberi restano unrestricted per non sovra-vincolare.
  const curbOn = b.curb === true; // opt-in: con fermate mal georeferenziate produce giri dell'isolato
  const curbMaskIn: boolean[] | null =
    Array.isArray(b.curbMask) && b.curbMask.length === coords.length
      ? b.curbMask.map(Boolean) : null;

  const segments: { geometry: any; distanceM: number; durationS: number; mode: string;
                    ricalco?: { linea: string; percorso: string; codice: string | null; variantId: string; intermedi: [number, number][] } }[] =
    new Array(nSeg);
  let totalDist = 0, totalDur = 0;
  const unified: [number, number][] = [];
  const pushCoords = (cs: [number, number][]) => {
    for (const c of cs) {
      if (unified.length && unified[unified.length - 1][0] === c[0] && unified[unified.length - 1][1] === c[1]) continue;
      unified.push([c[0], c[1]]);
    }
  };
  const straightSeg = (a: [number, number], c: [number, number], m: string) => {
    const distanceM = haversine(a, c);
    return { geometry: { type: "LineString", coordinates: [a, c] }, distanceM, durationS: distanceM / 8.33, mode: m };
  };

  // Run di segmenti driving consecutivi → UNA chiamata OSRM multi-punto.
  let i = 0;
  while (i < nSeg) {
    if (segModes[i] === "ricalca") {
      const r = ricalcaTratto(await caricaCandidati(), coords[i], coords[i + 1], { preferita: ricalcaDa[i] });
      if (r) {
        segments[i] = {
          geometry: { type: "LineString", coordinates: r.punti }, distanceM: r.metri, durationS: r.metri / 8.33,
          mode: "ricalca",
          ricalco: { linea: r.linea, percorso: r.percorso, codice: r.codice, variantId: r.variantId, intermedi: r.intermedi },
        };
        pushCoords(r.punti);
      } else {
        // Nessuna linea copre il tratto: la retta si disegna ma si DICHIARA,
        // chi ha chiesto il ricalco decide (Argos non salva).
        segments[i] = straightSeg(coords[i], coords[i + 1], "ricalca_mancato");
        pushCoords(segments[i].geometry.coordinates as [number, number][]);
      }
      totalDist += segments[i].distanceM; totalDur += segments[i].durationS;
      i++;
      continue;
    }
    if (segModes[i] === "manual") {
      const s = straightSeg(coords[i], coords[i + 1], "manual");
      segments[i] = s; totalDist += s.distanceM; totalDur += s.durationS;
      pushCoords(s.geometry.coordinates as [number, number][]);
      i++;
      continue;
    }
    let j = i;
    while (j < nSeg && segModes[j] === "driving") j++;
    const run = coords.slice(i, j + 1);
    const mask = curbOn ? (curbMaskIn ? curbMaskIn.slice(i, j + 1) : run.map(() => true)) : null;
    // 1° tentativo con curb; se OSRM non risolve (vincolo troppo stretto), ritenta senza.
    let multi = await snapSequenceOSRM(run, mask);
    if (!multi && mask) multi = await snapSequenceOSRM(run, null);
    if (multi) {
      pushCoords(multi.geometry);
      for (let k = 0; k < multi.legs.length; k++) {
        const l = multi.legs[k];
        segments[i + k] = { geometry: null, distanceM: l.distanceM, durationS: l.durationS, mode: "driving" };
        totalDist += l.distanceM; totalDur += l.durationS;
      }
    } else {
      // Fallback storico: per-coppia con cache; ultima spiaggia linea retta.
      for (let k = i; k < j; k++) {
        const seg = await snapSegment("driving", coords[k], coords[k + 1]);
        if (seg) {
          segments[k] = { ...seg, mode: "driving" };
          pushCoords((seg.geometry?.coordinates ?? []) as [number, number][]);
        } else {
          const s = straightSeg(coords[k], coords[k + 1], "manual_fallback");
          segments[k] = s;
          pushCoords(s.geometry.coordinates as [number, number][]);
        }
        totalDist += segments[k].distanceM; totalDur += segments[k].durationS;
      }
    }
    i = j;
  }

  // Zone vietate: se il percorso attraversa un poligono attivo del progetto → violazione.
  const violations: { zoneId: string; name: string }[] = [];
  if (projectId) {
    try {
      const zr = await db.execute(sql`
        SELECT id, name, polygon FROM ps_no_go_zones
         WHERE project_id = ${projectId}::uuid AND active = true
      `);
      const zones: any[] = (zr as any).rows ?? (zr as any) ?? [];
      for (const z of zones) {
        const poly: [number, number][] = Array.isArray(z.polygon) ? z.polygon : [];
        if (lineCrossesPolygon(unified, poly)) violations.push({ zoneId: z.id, name: z.name });
      }
    } catch (e: any) {
      console.warn("[route-snap] check zone vietate fallito:", e?.message || e);
    }
  }

  res.json({
    geometry: { type: "LineString", coordinates: unified },
    segments,
    // km per tratta (dalle legs OSRM = distanza SU STRADA) allineati ai punti
    legDistances: segments.map(s => s?.distanceM ?? 0),
    legModes: segments.map(s => s?.mode ?? "driving"),
    // per i tratti ricalcati: da quale linea e con quali punti intermedi
    ricalchi: segments.map(s => s?.ricalco ?? null),
    distanceM: totalDist,
    durationS: totalDur,
    violations,
  });
});

/* ════════════════════════════════════════════════════════════
 *  ZONE VIETATE BUS (poligoni per progetto)
 * ════════════════════════════════════════════════════════════ */

function rowToNoGoZone(r: any) {
  return { id: r.id, name: r.name, polygon: r.polygon ?? [], active: !!r.active };
}

router.get("/planning-studio/projects/:id/no-go-zones", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  const r = await db.execute(sql`
    SELECT id, name, polygon, active FROM ps_no_go_zones
     WHERE project_id = ${proj.id}::uuid ORDER BY created_at ASC
  `);
  const rows: any[] = (r as any).rows ?? (r as any) ?? [];
  res.json({ zones: rows.map(rowToNoGoZone) });
});

router.post("/planning-studio/projects/:id/no-go-zones", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const b = req.body || {};
  const name = String(b.name ?? "").trim();
  const poly: any[] = Array.isArray(b.polygon) ? b.polygon : [];
  const coords = poly.map((p: any) => [Number(p?.[0]), Number(p?.[1])] as [number, number]);
  if (!name) { res.status(400).json({ error: "name obbligatorio" }); return; }
  if (coords.length < 3 || coords.some(c => !isFinite(c[0]) || !isFinite(c[1]))) {
    res.status(400).json({ error: "polygon: almeno 3 vertici [lng,lat] validi" }); return;
  }
  const r = await db.execute(sql`
    INSERT INTO ps_no_go_zones (project_id, name, polygon)
    VALUES (${proj.id}::uuid, ${name}, ${JSON.stringify(coords)}::jsonb)
    RETURNING id, name, polygon, active
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  await logActivity(proj.id, req.user!.id, "ps.nogo_zone.create", { targetId: row.id, payload: { name } });
  res.json({ zone: rowToNoGoZone(row) });
});

router.patch("/planning-studio/projects/:id/no-go-zones/:zoneId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const zoneId = String(req.params.zoneId);
  if (!UUID_RE.test(zoneId)) { res.status(400).json({ error: "zoneId non valido" }); return; }
  const b = req.body || {};
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : null;
  const active = typeof b.active === "boolean" ? b.active : null;
  const r = await db.execute(sql`
    UPDATE ps_no_go_zones
       SET name = COALESCE(${name}, name),
           active = COALESCE(${active}, active)
     WHERE id = ${zoneId}::uuid AND project_id = ${proj.id}::uuid
    RETURNING id, name, polygon, active
  `);
  const row: any = (r as any).rows?.[0] ?? (r as any)[0];
  if (!row) { res.status(404).json({ error: "Zona non trovata" }); return; }
  res.json({ zone: rowToNoGoZone(row) });
});

router.delete("/planning-studio/projects/:id/no-go-zones/:zoneId", async (req, res): Promise<void> => {
  const proj = await requireProject(req, res); if (!proj) return;
  if (!canWrite(proj)) { res.status(403).json({ error: "Permessi insufficienti" }); return; }
  const zoneId = String(req.params.zoneId);
  if (!UUID_RE.test(zoneId)) { res.status(400).json({ error: "zoneId non valido" }); return; }
  await db.execute(sql`
    DELETE FROM ps_no_go_zones WHERE id = ${zoneId}::uuid AND project_id = ${proj.id}::uuid
  `);
  await logActivity(proj.id, req.user!.id, "ps.nogo_zone.delete", { targetId: zoneId });
  res.json({ ok: true });
});

function haversine(a: [number, number], b: [number, number]): number {
  const R = 6371000;
  const toRad = (d: number) => d * Math.PI / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const la1 = toRad(a[1]), la2 = toRad(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export default router;
