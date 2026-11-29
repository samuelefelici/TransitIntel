/**
 * ═══════════════════════════════════════════════════════════════════════════
 * IL NOME DI UNA LINEA NEI TURNI SALVATI — database e rotta
 * ───────────────────────────────────────────────────────────────────────────
 *   POST /planning-studio/projects/:id/routes/:routeId/nome-nei-turni
 *        { nomePrima, nomeLungoPrima?, applica? }
 *
 * Dopo che una linea è stata rinominata (PATCH della linea), porta il nome
 * nuovo nei turni macchina e nei turni guida salvati dei progetti di
 * esercizio del progetto Planning Studio, e nei loro feed sintetici fuori
 * esercizio (così un giro nuovo sullo stesso feed dice già il nome nuovo). Si
 * cambia solo l'etichetta (regole in nome-linea-nei-turni.ts): niente ricalcolo,
 * nessun «dati superati», le copie già pubblicate nel roster e nelle giornate
 * di esercizio restano come sono.
 *
 * Senza `applica` è l'anteprima: cosa cambierebbe, scenario per scenario. Con
 * `applica: true` scrive tutto o niente, rifacendo i conti dentro la
 * transazione con le righe bloccate. Si rifiuta se il nome di prima è ancora
 * di un'altra linea del progetto (non si saprebbe a chi riferirlo) e salta gli
 * scenari il cui feed ha un'altra linea con quel nome.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import type { Request, Response } from "express";
import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { puoSuUna, type Diritti } from "@workspace/permessi";
import { withVia } from "./agent-context";
import type { Ex } from "./anagrafica-store";
import { giroInCorso } from "./udp-scenari-db";
import { loadProjectAccessible } from "./scheduling-projects";
import { SINTETICO_FUORI_ESERCIZIO } from "./materializzazione/usi-feed";
import { leggiRichiestaRinomina, rinominaLinea, sommaDove, type Rinomina } from "./nome-linea-nei-turni";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuids = (ids: string[]) => `{${ids.filter(x => UUID_RE.test(x)).join(",")}}`;
const rows = (r: any): any[] => r?.rows ?? [];

export interface ScenarioRinominato {
  id: string;
  nome: string;
  progetto: string;
  inEsercizio: boolean;
  cambi: number;
  citazioni: number;
}

export interface EsitoNomeNeiTurni {
  linea: { id: string; prima: string; dopo: string; lungoPrima: string | null; lungoDopo: string | null };
  applicato: boolean;
  /** quanti turni salvati si sono guardati */
  esaminati: { turniMacchina: number; turniGuida: number };
  turniMacchina: ScenarioRinominato[];
  turniGuida: ScenarioRinominato[];
  /** etichette cambiate (o da cambiare), per percorso */
  dove: Record<string, number>;
  /** feed sintetici fuori esercizio con la linea da rinominare */
  feed: number;
  /** progetti di esercizio dove chi chiede non può scrivere: i loro scenari restano */
  nonModificabili: string[];
  /** scenari saltati: il loro feed ha un'altra linea con il nome di prima */
  saltati: string[];
  citazioni: number;
  esempi: string[];
  nota: string;
}

export type EsitoRichiesta =
  | ({ ok: true } & EsitoNomeNeiTurni)
  | { ok: false; stato: number; errore: string };

const NOTA = "cambia solo l'etichetta della linea: corse, orari, vetture e turni restano quelli; " +
  "le copie già pubblicate nel roster o nelle giornate di esercizio non si toccano; " +
  "le relazioni prendono il nome nuovo quando si rigenerano";

/**
 * Anteprima o scrittura. `scrivibile` dice se chi chiede può scrivere su un
 * progetto di esercizio (proprietario o editor, o amministratore): lo decide
 * la rotta, la transazione non sa chi chiede.
 */
export async function nomeLineaNeiTurni(
  psProjectId: string, routeId: string, body: unknown,
  scrivibile: (schedulingProjectId: string) => Promise<boolean>,
): Promise<EsitoRichiesta> {
  const req = leggiRichiestaRinomina(body);
  if (!req.ok) return { ok: false, stato: 400, errore: req.errore };
  if (req.applica) {
    const giro = await giroInCorso(psProjectId);
    if (giro) return { ok: false, stato: 409, errore: `un giro dello scheduler è in corso su questo progetto (${giro.slice(0, 8)}): aspetta che finisca` };
  }
  class Rifiuto extends Error { constructor(public esito: EsitoRichiesta) { super("rifiuto"); } }
  const lavora = async (ex: Ex, scrivi: boolean): Promise<EsitoRichiesta> => {
    const linea = rows(await ex.execute(sql`
      SELECT id::text, short_name, long_name FROM ps_routes
       WHERE id = ${routeId}::uuid AND project_id = ${psProjectId}::uuid`))[0];
    if (!linea) return { ok: false, stato: 404, errore: "linea non trovata in questo progetto" };
    const dopo = String(linea.short_name ?? "").replace(/\s+/g, " ").trim();
    const lungoDopo = linea.long_name ? String(linea.long_name).trim() : null;
    if (!dopo) return { ok: false, stato: 409, errore: "la linea non ha un nome breve" };
    if (dopo.toUpperCase() === req.nomePrima.toUpperCase()) {
      return { ok: false, stato: 400, errore: `la linea si chiama già «${dopo}»: indica il nome che aveva prima` };
    }
    const omonima = rows(await ex.execute(sql`
      SELECT short_name FROM ps_routes
       WHERE project_id = ${psProjectId}::uuid AND id <> ${routeId}::uuid
         AND upper(btrim(short_name)) = upper(${req.nomePrima})
       LIMIT 1`))[0];
    if (omonima) {
      return { ok: false, stato: 409, errore: `nel progetto c'è un'altra linea «${omonima.short_name}»: non si sa a quale linea si riferiscono i turni, niente è cambiato` };
    }
    const r: Rinomina = { routeId, prima: req.nomePrima, dopo, lungoPrima: req.nomeLungoPrima, lungoDopo };

    // i progetti di esercizio del progetto Planning: legati direttamente o attraverso un'UDP
    const progetti = rows(await ex.execute(sql`
      SELECT id::text, name, feed_id::text AS feed FROM scheduling_projects
       WHERE planning_studio_project_id = ${psProjectId}::uuid
          OR validity_unit_id IN (SELECT id FROM ps_validity_units WHERE project_id = ${psProjectId}::uuid)
       ORDER BY created_at`));
    const ok: string[] = [], nonModificabili: string[] = [];
    for (const p of progetti) ((await scrivibile(String(p.id))) ? ok : nonModificabili).push(String(p.id));
    const nomeProgetto = new Map(progetti.map(p => [String(p.id), String(p.name ?? "")]));
    const blocca = scrivi ? sql`FOR UPDATE` : sql``;
    const tm = ok.length ? rows(await ex.execute(sql`
      SELECT id::text, name, project_id::text AS progetto, feed_id::text AS feed,
             COALESCE(is_operational, false) AS op, input, result
        FROM service_program_scenarios
       WHERE project_id = ANY(${uuids(ok)}::uuid[])
       ORDER BY created_at ${blocca}`)) : [];
    const tg = tm.length ? rows(await ex.execute(sql`
      SELECT id::text, name, service_program_scenario_id::text AS tm, project_id::text AS progetto,
             COALESCE(is_operational, false) AS op, result, config
        FROM driver_shift_scenarios
       WHERE service_program_scenario_id = ANY(${uuids(tm.map(x => String(x.id)))}::uuid[])
       ORDER BY created_at ${blocca}`)) : [];

    // un feed con un'ALTRA linea dal nome di prima: i suoi scenari non si toccano
    const feedScenari = [...new Set(tm.map(x => x.feed).filter(Boolean).map(String))];
    const feedAmbigui = new Set(feedScenari.length ? rows(await ex.execute(sql`
      SELECT DISTINCT feed_id::text AS feed FROM gtfs_routes
       WHERE feed_id = ANY(${uuids(feedScenari)}::uuid[]) AND route_id <> ${routeId}
         AND upper(btrim(route_short_name)) = upper(${req.nomePrima})`)).map(x => String(x.feed)) : []);
    const feedDi = new Map(tm.map(x => [String(x.id), x.feed ? String(x.feed) : null]));
    const saltati: string[] = [];

    const esiti: { dove: Record<string, number> }[] = [];
    let citazioni = 0;
    const esempi: string[] = [];
    const raccogli = (e: { dove: Record<string, number>; citazioni: number; esempi: string[] }, nome: string) => {
      esiti.push(e);
      citazioni += e.citazioni;
      for (const x of e.esempi) if (esempi.length < 5) esempi.push(`${nome} · ${x}`);
    };

    const turniMacchina: ScenarioRinominato[] = [];
    for (const s of tm) {
      const feed = s.feed ? String(s.feed) : null;
      if (feed && feedAmbigui.has(feed)) { saltati.push(String(s.name ?? s.id)); continue; }
      const res = rinominaLinea(s.result, r), inp = rinominaLinea(s.input, r);
      const cambi = res.cambi + inp.cambi;
      raccogli({ dove: sommaDove([res, inp]), citazioni: res.citazioni + inp.citazioni, esempi: [...res.esempi, ...inp.esempi] }, String(s.name ?? ""));
      if (cambi > 0) {
        turniMacchina.push({ id: String(s.id), nome: String(s.name ?? ""), progetto: nomeProgetto.get(String(s.progetto)) ?? "",
          inEsercizio: !!s.op, cambi, citazioni: res.citazioni + inp.citazioni });
        if (scrivi) {
          await ex.execute(sql`
            UPDATE service_program_scenarios
               SET result = ${JSON.stringify(res.valore)}::jsonb, input = ${JSON.stringify(inp.valore)}::jsonb
             WHERE id = ${s.id}::uuid`);
        }
      }
    }
    const turniGuida: ScenarioRinominato[] = [];
    for (const d of tg) {
      const feed = feedDi.get(String(d.tm)) ?? null;
      if (feed && feedAmbigui.has(feed)) { saltati.push(String(d.name ?? d.id)); continue; }
      const res = rinominaLinea(d.result, r), cfg = rinominaLinea(d.config, r);
      const cambi = res.cambi + cfg.cambi;
      raccogli({ dove: sommaDove([res, cfg]), citazioni: res.citazioni + cfg.citazioni, esempi: [...res.esempi, ...cfg.esempi] }, String(d.name ?? ""));
      if (cambi > 0) {
        turniGuida.push({ id: String(d.id), nome: String(d.name ?? ""), progetto: nomeProgetto.get(String(d.progetto)) ?? "",
          inEsercizio: !!d.op, cambi, citazioni: res.citazioni + cfg.citazioni });
        if (scrivi) {
          await ex.execute(sql`
            UPDATE driver_shift_scenarios
               SET result = ${JSON.stringify(res.valore)}::jsonb, config = ${cfg.valore == null ? null : JSON.stringify(cfg.valore)}::jsonb
             WHERE id = ${d.id}::uuid`);
        }
      }
    }

    // i feed sintetici FUORI esercizio di questo progetto (degli scenari, dei
    // progetti di esercizio, del progetto Planning): la linea vi prende il nome
    // nuovo, così un giro nuovo lo dice già. Un feed in esercizio non si tocca.
    const candidati = [...new Set([
      ...feedScenari.filter(f => !feedAmbigui.has(f)),
      ...progetti.filter(p => ok.includes(String(p.id))).map(p => p.feed).filter(Boolean).map(String),
    ])].filter(f => !feedAmbigui.has(f));
    const psFeed = rows(await ex.execute(sql`
      SELECT materialized_feed_id::text AS feed FROM ps_projects WHERE id = ${psProjectId}::uuid`))[0]?.feed;
    if (psFeed && !feedAmbigui.has(String(psFeed))) candidati.push(String(psFeed));
    const daRinominare = candidati.length ? rows(await ex.execute(sql`
      SELECT DISTINCT f.id::text AS feed FROM gtfs_feeds f
        JOIN gtfs_routes gr ON gr.feed_id = f.id AND gr.route_id = ${routeId}
       WHERE f.id = ANY(${uuids(candidati)}::uuid[]) AND ${sql.raw(SINTETICO_FUORI_ESERCIZIO)}
         AND (gr.route_short_name IS DISTINCT FROM ${dopo}::text
              OR gr.route_long_name IS DISTINCT FROM ${lungoDopo}::text)`))
      .map(x => String(x.feed)) : [];
    if (scrivi && daRinominare.length) {
      await ex.execute(sql`
        UPDATE gtfs_routes SET route_short_name = ${dopo}, route_long_name = ${lungoDopo}
         WHERE feed_id = ANY(${uuids(daRinominare)}::uuid[]) AND route_id = ${routeId}`);
    }

    return {
      ok: true,
      linea: { id: routeId, prima: req.nomePrima, dopo, lungoPrima: req.nomeLungoPrima, lungoDopo },
      applicato: scrivi,
      esaminati: { turniMacchina: tm.length, turniGuida: tg.length },
      turniMacchina, turniGuida,
      dove: sommaDove(esiti),
      feed: daRinominare.length,
      nonModificabili: nonModificabili.map(id => nomeProgetto.get(id) ?? id),
      saltati,
      citazioni, esempi,
      nota: NOTA,
    };
  };

  if (!req.applica) return lavora(db as unknown as Ex, false);
  try {
    return await db.transaction(async (tx) => {
      const e = await lavora(tx as unknown as Ex, true);
      if (!e.ok) throw new Rifiuto(e);
      return e;
    });
  } catch (e: any) {
    if (e instanceof Rifiuto) return e.esito;
    throw e;
  }
}

/* ─────────────────────────────── rotta ─────────────────────────────── */

const router: IRouter = Router();

function getUserId(req: Request): string | null {
  return (req as any).session?.userId ?? (req as any).user?.id ?? null;
}

/** Il progetto Planning Studio, se l'utente ci scrive. */
async function scriveSulProgettoPs(projectId: string, userId: string): Promise<boolean> {
  const r = rows(await db.execute(sql`
    SELECT CASE WHEN p.owner_user_id = ${userId}::uuid THEN 'owner' ELSE pm.role END AS ruolo
      FROM ps_projects p
      LEFT JOIN ps_project_members pm ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.id = ${projectId}::uuid AND (p.owner_user_id = ${userId}::uuid OR pm.user_id IS NOT NULL)
     LIMIT 1`))[0];
  return !!r && (r.ruolo === "owner" || r.ruolo === "editor");
}

router.post("/planning-studio/projects/:id/routes/:routeId/nome-nei-turni", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const { id, routeId } = req.params as { id: string; routeId: string };
  if (!UUID_RE.test(id) || !UUID_RE.test(routeId)) { res.status(400).json({ error: "id non valido" }); return; }
  const admin = (req as any).user?.role === "admin";
  // la rotta sta sotto /planning-studio (area Rete): si riscrivono turni, serve anche la scrittura sui Turni
  const diritti = (req as any).user?.diritti as Diritti | undefined;
  if (!admin && !(diritti && puoSuUna(diritti, ["turni"], "S"))) {
    res.status(403).json({ error: "serve la scrittura sull'area «Turni» per aggiornare i turni salvati" }); return;
  }
  if (!(await scriveSulProgettoPs(id, userId))) { res.status(403).json({ error: "serve il permesso di scrittura sul progetto" }); return; }
  try {
    const esito = await nomeLineaNeiTurni(id, routeId, req.body, async (sp) => {
      if (admin) return true;
      const p = await loadProjectAccessible(sp, userId);
      return !!p && (p.my_role === "owner" || p.my_role === "editor");
    });
    if (!esito.ok) { res.status(esito.stato).json({ error: esito.errore }); return; }
    if (esito.applicato) {
      const payload = withVia({
        prima: esito.linea.prima, dopo: esito.linea.dopo,
        turniMacchina: esito.turniMacchina.map(s => s.id), turniGuida: esito.turniGuida.map(s => s.id),
        etichette: Object.values(esito.dove).reduce((a, n) => a + n, 0), feed: esito.feed,
      });
      try {
        // non è una modifica del quadro orario: nessuno scenario diventa «superato»
        await db.execute(sql`
          INSERT INTO ps_project_activity_log (project_id, user_id, action, target_type, target_id, payload)
          VALUES (${id}::uuid, ${userId}::uuid, 'ps.route.nome_nei_turni', 'route', ${routeId}, ${JSON.stringify(payload)}::jsonb)`);
        const toccati = new Set<string>();
        const progettoDi = rows(await db.execute(sql`
          SELECT DISTINCT project_id::text AS p FROM service_program_scenarios
           WHERE id = ANY(${uuids(esito.turniMacchina.map(s => s.id))}::uuid[])
          UNION
          SELECT DISTINCT s.project_id::text FROM driver_shift_scenarios d
            JOIN service_program_scenarios s ON s.id = d.service_program_scenario_id
           WHERE d.id = ANY(${uuids(esito.turniGuida.map(s => s.id))}::uuid[])`));
        for (const x of progettoDi) if (x.p) toccati.add(String(x.p));
        for (const p of toccati) {
          await db.execute(sql`
            INSERT INTO project_activity_log (project_id, user_id, action, target_type, target_id, payload)
            VALUES (${p}::uuid, ${userId}::uuid, 'scenari.nome_linea', 'project', ${p}::uuid, ${JSON.stringify(payload)}::jsonb)`);
        }
      } catch (e: any) {
        req.log?.warn?.(e, "registro del nome linea nei turni non scritto");
      }
    }
    const { ok: _ok, ...corpo } = esito;
    res.json({ ok: true, ...corpo });
  } catch (e: any) {
    req.log?.error?.(e, "nome linea nei turni");
    res.status(500).json({ error: "aggiornamento dei turni non riuscito: non è cambiato niente" });
  }
});

export default router;
