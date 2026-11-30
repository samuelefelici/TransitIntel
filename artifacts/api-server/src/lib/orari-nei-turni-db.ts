/**
 * ═══════════════════════════════════════════════════════════════════════════
 * GLI ORARI DI OGGI NEI TURNI SALVATI — database e rotta
 * ───────────────────────────────────────────────────────────────────────────
 *   POST /planning-studio/projects/:id/orari-nei-turni
 *        { applica?: boolean, scenarioIds?: string[] }
 *
 * Porta nei turni macchina e nei turni guida salvati dei progetti di
 * esercizio del progetto Planning Studio gli orari e i capolinea di OGGI
 * delle loro corse, senza rifarli (regole in orari-nei-turni.ts). Dopo, la
 * stampa del turno guida e la relazione rigenerata dicono gli orari nuovi.
 *
 * Senza `applica` è l'anteprima: cosa cambia, scenario per scenario, con la
 * verifica normativa dei turni guida rifatta (la fonte unica del motore). Con
 * `applica: true` scrive, rifacendo i conti dentro la transazione con le righe
 * bloccate.
 *
 * Non si toccano (e si dice perché):
 *  - i turni in ESERCIZIO e quelli già assegnati o pubblicati nel ROSTER: lì
 *    gli orari sono storia del roster; si aggiornano creando una versione dalla
 *    Fucina o rifacendo i turni;
 *  - le versioni già superate;
 *  - un turni macchina in cui con gli orari nuovi una vettura non ce la fa più
 *    (e i suoi turni guida): va rifatto col giro.
 * Nessun «dati superati» cambia: quello riguarda il feed del progetto.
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
import { usiNelRoster } from "./roster-pubblicazione-db";
import { loadClustersForPython, puntiDiCambio } from "./dati-solver";
import { crewConfigDelDss } from "./config-turni-guida";
import { eseguiPython, jsonDallUscita } from "./lavori/python";
import {
  aggiornaTurniGuida, aggiornaTurniMacchina, applicaVerifica, minutiDa, ricalcolaRiepilogo,
  type CorsaOggi, type PuntoDiCambioNome,
} from "./orari-nei-turni";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuids = (ids: string[]) => `{${ids.filter(x => UUID_RE.test(x)).join(",")}}`;
const rows = (r: any): any[] => r?.rows ?? [];

export interface TurnoGuidaAggiornato {
  id: string;
  nome: string;
  corse: number;
  turni: string[];
  /** turni che cambiano tipologia o esito della verifica normativa */
  verifica: { codice: string; tipoPrima: string | null; tipoDopo: string | null; passaPrima: boolean | null; passaDopo: boolean | null; violazioni: string[] }[];
}

export interface ScenarioOrari {
  id: string;
  nome: string;
  progetto: string;
  corse: number;
  vetture: string[];
  esempi: string[];
  turniGuida: TurnoGuidaAggiornato[];
}

export interface ScenarioFermo {
  id: string;
  nome: string;
  motivo: string;
  dettagli: string[];
}

export interface EsitoOrariNeiTurni {
  applicato: boolean;
  esaminati: { turniMacchina: number; turniGuida: number };
  aggiornati: ScenarioOrari[];
  fermi: ScenarioFermo[];
  /** scenari dove le corse sono già quelle di oggi */
  giaAllineati: string[];
  /** corse dei turni che in Planning Studio non ci sono più (restano com'erano) */
  corseSparite: number;
  nonModificabili: string[];
  nota: string;
}

export type EsitoRichiesta =
  | ({ ok: true } & EsitoOrariNeiTurni)
  | { ok: false; stato: number; errore: string };

const NOTA = "stesse vetture, stessi turni, stesse corse: cambiano gli orari e i capolinea delle corse e quel che vi è " +
  "agganciato (fuorilinea, cambi in linea, auto aziendale); nastro, lavoro e verifica normativa sono rifatti con le " +
  "regole del motore; costi e punteggi restano quelli salvati; la relazione prende gli orari nuovi quando si rigenera";

export function leggiRichiesta(body: unknown): { ok: true; applica: boolean; scenarioIds: string[] | null } | { ok: false; errore: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.applica !== undefined && typeof b.applica !== "boolean") return { ok: false, errore: "applica deve essere vero o falso" };
  let scenarioIds: string[] | null = null;
  if (b.scenarioIds !== undefined && b.scenarioIds !== null) {
    if (!Array.isArray(b.scenarioIds) || b.scenarioIds.some(x => typeof x !== "string" || !UUID_RE.test(x))) {
      return { ok: false, errore: "scenarioIds: elenco di id dei turni macchina" };
    }
    scenarioIds = b.scenarioIds as string[];
    if (scenarioIds.length === 0 || scenarioIds.length > 50) return { ok: false, errore: "scenarioIds: da 1 a 50 turni macchina" };
  }
  return { ok: true, applica: b.applica === true, scenarioIds };
}

/** Le corse di oggi del progetto Planning Studio: partenza, arrivo, capolinea. */
async function corseDiOggi(ex: Ex, psProjectId: string, ids: string[]): Promise<Map<string, CorsaOggi>> {
  const out = new Map<string, CorsaOggi>();
  const validi = [...new Set(ids.filter(x => UUID_RE.test(x)))];
  for (let i = 0; i < validi.length; i += 2000) {
    const parte = validi.slice(i, i + 2000);
    const r = rows(await ex.execute(sql`
      SELECT t.id::text AS trip_id,
             COALESCE(NULLIF(f.departure_time, ''), f.arrival_time) AS dep,
             COALESCE(NULLIF(l.arrival_time, ''), l.departure_time) AS arr,
             fs.name AS da, ls.name AS a, c.n
        FROM ps_trips t
        JOIN LATERAL (SELECT departure_time, arrival_time, stop_id FROM ps_stop_times
                       WHERE trip_id = t.id ORDER BY stop_seq ASC LIMIT 1) f ON true
        JOIN LATERAL (SELECT departure_time, arrival_time, stop_id FROM ps_stop_times
                       WHERE trip_id = t.id ORDER BY stop_seq DESC LIMIT 1) l ON true
        JOIN LATERAL (SELECT count(*)::int AS n FROM ps_stop_times WHERE trip_id = t.id) c ON true
        LEFT JOIN ps_stops fs ON fs.id = f.stop_id
        LEFT JOIN ps_stops ls ON ls.id = l.stop_id
       WHERE t.project_id = ${psProjectId}::uuid
         AND t.id = ANY(${uuids(parte)}::uuid[])`));
    for (const x of r) {
      const dep = String(x.dep ?? ""), arr = String(x.arr ?? "");
      if (!dep || !arr) continue;
      out.set(String(x.trip_id), {
        tripId: String(x.trip_id),
        departureTime: dep, arrivalTime: arr,
        departureMin: minutiDa(dep), arrivalMin: minutiDa(arr),
        firstStopName: String(x.da ?? ""), lastStopName: String(x.a ?? ""),
        stopCount: Number(x.n ?? 0),
      });
    }
  }
  return out;
}

/** Tutti i tripId (uuid) dentro un risultato salvato. */
function tripIdsDi(v: unknown, out: Set<string>): void {
  if (Array.isArray(v)) { for (const x of v) tripIdsDi(x, out); return; }
  if (!v || typeof v !== "object") return;
  const o = v as Record<string, unknown>;
  if (typeof o.tripId === "string" && UUID_RE.test(o.tripId)) out.add(o.tripId);
  for (const k of Object.keys(o)) {
    if (k === "roundResults") continue; // la storia dei round non si aggiorna
    const x = o[k];
    if (x && typeof x === "object") tripIdsDi(x, out);
  }
}

/** La verifica normativa della Fucina (crew_tools «validate»), la fonte unica del motore. */
async function verificaTurni(shifts: any[], config: any): Promise<Record<string, any>> {
  if (!shifts.length) return {};
  const clusters = await loadClustersForPython().catch(() => []);
  const esito = await eseguiPython({
    script: "crew_tools.py",
    ingresso: { mode: "validate", shifts, config: { ...(config && typeof config === "object" ? config : {}), ...(clusters.length ? { clusters } : {}) } },
    timeoutMs: 5 * 60 * 1000,
  });
  if (esito.motivo === "avvio") throw new Error(`verifica dei turni: Python non parte (${esito.erroreAvvio})`);
  if (esito.motivo !== "uscito" || esito.codice !== 0) throw new Error(`verifica dei turni non riuscita: ${esito.stderrTesta.slice(0, 300)}`);
  const j = jsonDallUscita(esito);
  if (!j.ok) throw new Error(`verifica dei turni: risposta non leggibile (${j.errore})`);
  const res = (j.valore as any)?.results;
  return res && typeof res === "object" ? res : {};
}

/** Anteprima o scrittura. `scrivibile` dice se chi chiede scrive su un progetto di esercizio. */
export async function orariNeiTurni(
  psProjectId: string, body: unknown,
  scrivibile: (schedulingProjectId: string) => Promise<boolean>,
  verifica: (shifts: any[], config: any) => Promise<Record<string, any>> = verificaTurni,
): Promise<EsitoRichiesta> {
  const req = leggiRichiesta(body);
  if (!req.ok) return { ok: false, stato: 400, errore: req.errore };
  if (req.applica) {
    const giro = await giroInCorso(psProjectId);
    if (giro) return { ok: false, stato: 409, errore: `un giro dello scheduler è in corso su questo progetto (${giro.slice(0, 8)}): aspetta che finisca` };
  }
  class Rifiuto extends Error { constructor(public esito: EsitoRichiesta) { super("rifiuto"); } }

  const lavora = async (ex: Ex, scrivi: boolean): Promise<EsitoRichiesta> => {
    const ps = rows(await ex.execute(sql`SELECT id FROM ps_projects WHERE id = ${psProjectId}::uuid`))[0];
    if (!ps) return { ok: false, stato: 404, errore: "progetto non trovato" };

    const progetti = rows(await ex.execute(sql`
      SELECT id::text, name FROM scheduling_projects
       WHERE planning_studio_project_id = ${psProjectId}::uuid
          OR validity_unit_id IN (SELECT id FROM ps_validity_units WHERE project_id = ${psProjectId}::uuid)
       ORDER BY created_at`));
    const ok: string[] = [], nonModificabili: string[] = [];
    for (const p of progetti) ((await scrivibile(String(p.id))) ? ok : nonModificabili).push(String(p.id));
    const nomeProgetto = new Map(progetti.map(p => [String(p.id), String(p.name ?? "")]));
    const blocca = scrivi ? sql`FOR UPDATE` : sql``;
    const filtro = req.scenarioIds ? sql`AND id = ANY(${uuids(req.scenarioIds)}::uuid[])` : sql``;
    const tm = ok.length ? rows(await ex.execute(sql`
      SELECT id::text, name, project_id::text AS progetto, COALESCE(is_operational, false) AS op,
             superseded_by::text AS superato, result, config
        FROM service_program_scenarios
       WHERE project_id = ANY(${uuids(ok)}::uuid[]) ${filtro}
       ORDER BY created_at ${blocca}`)) : [];
    const tg = tm.length ? rows(await ex.execute(sql`
      SELECT id::text, name, service_program_scenario_id::text AS tm, COALESCE(is_operational, false) AS op,
             superseded_by::text AS superato, result, config
        FROM driver_shift_scenarios
       WHERE service_program_scenario_id = ANY(${uuids(tm.map(x => String(x.id)))}::uuid[])
       ORDER BY created_at ${blocca}`)) : [];

    const ids = new Set<string>();
    for (const s of tm) tripIdsDi(s.result, ids);
    for (const d of tg) tripIdsDi(d.result, ids);
    const corse = await corseDiOggi(ex, psProjectId, [...ids]);
    const punti: PuntoDiCambioNome[] = (await puntiDiCambio().catch(() => []))
      .map(p => ({ id: p.id, name: p.name, stopNames: p.stopNames }));

    const aggiornati: ScenarioOrari[] = [], fermi: ScenarioFermo[] = [], giaAllineati: string[] = [];
    let sparite = 0;
    for (const s of tm) {
      const nome = String(s.name ?? s.id);
      const figli = tg.filter(d => String(d.tm) === String(s.id) && !d.superato);
      const em = aggiornaTurniMacchina(s.result, corse);
      const eg = figli.map(d => ({ d, e: aggiornaTurniGuida(d.result, corse, punti) }));
      sparite += em.corseSparite.length;
      const tocca = em.turniToccati.length > 0 || eg.some(x => x.e.turniToccati.length > 0 || x.e.corseAggiornate > 0) || em.corseAggiornate > 0;
      if (!tocca) { giaAllineati.push(nome); continue; }
      if (s.superato) { fermi.push({ id: String(s.id), nome, motivo: "versione superata: si lavora sulla più recente", dettagli: [] }); continue; }
      if (s.op || figli.some(d => d.op)) { fermi.push({ id: String(s.id), nome, motivo: "in esercizio: non si modifica, rifallo o togli prima lo stato operativo", dettagli: [] }); continue; }
      const usiTm = await usiNelRoster({ spsId: String(s.id) }, ex);
      if (usiTm.assegnazioni + usiTm.giorniPubblicati > 0) {
        fermi.push({ id: String(s.id), nome, motivo: "usato nel roster: gli orari dei giorni assegnati o pubblicati non si riscrivono", dettagli: [] });
        continue;
      }
      const conflitti = [...em.conflitti, ...eg.flatMap(x => x.e.conflitti)];
      if (conflitti.length) {
        fermi.push({ id: String(s.id), nome, motivo: "con gli orari nuovi alcune vetture non ce la fanno: va rifatto col giro", dettagli: conflitti.slice(0, 10) });
        continue;
      }

      const turniGuida: TurnoGuidaAggiornato[] = [];
      const scritture: { id: string; valore: any }[] = [];
      for (const { d, e } of eg) {
        const valore = e.valore;
        const toccati = new Set(e.turniToccati);
        const dShifts: any[] = Array.isArray(valore?.driverShifts) ? valore.driverShifts : [];
        const daVerificare = dShifts.filter(x => toccati.has(String(x?.driverId)));
        const prima = new Map(daVerificare.map(x => [String(x.driverId), { tipo: x.type ?? null, passa: x.bdsValidation ? !!x.bdsValidation.valid : null }]));
        const config = crewConfigDelDss(d.config) ?? crewConfigDelDss(s.config) ?? {};
        const esiti = await verifica(daVerificare, config);
        const cambiVerifica: TurnoGuidaAggiornato["verifica"] = [];
        for (const x of daVerificare) {
          const rr = esiti[String(x.driverId)];
          if (!rr || rr.error) {
            throw new Rifiuto({ ok: false, stato: 422, errore: `turno ${x.driverId}: la verifica normativa non risponde (${rr?.error ?? "nessun esito"}), non è cambiato niente` });
          }
          applicaVerifica(x, rr);
          const p = prima.get(String(x.driverId));
          const passa = x.bdsValidation ? !!x.bdsValidation.valid : null;
          // un turno salvato senza esito della verifica non «cambia esito»: lo riceve
          if (p && (p.tipo !== x.type || (p.passa !== null && p.passa !== passa))) {
            cambiVerifica.push({ codice: String(x.driverId), tipoPrima: p.tipo, tipoDopo: x.type ?? null, passaPrima: p.passa, passaDopo: passa,
              violazioni: (x.bdsValidation?.violations ?? []).map((v: any) => typeof v === "string" ? v : String(v?.message ?? v?.rule ?? JSON.stringify(v))).slice(0, 5) });
          }
        }
        ricalcolaRiepilogo(valore);
        if (e.corseAggiornate > 0 || toccati.size > 0) {
          turniGuida.push({ id: String(d.id), nome: String(d.name ?? d.id), corse: e.corseAggiornate, turni: [...toccati].sort(), verifica: cambiVerifica });
          scritture.push({ id: String(d.id), valore });
        }
      }
      aggiornati.push({
        id: String(s.id), nome, progetto: nomeProgetto.get(String(s.progetto)) ?? "",
        corse: em.corseAggiornate, vetture: em.turniToccati, esempi: [...em.esempi, ...eg.flatMap(x => x.e.esempi)].slice(0, 8),
        turniGuida,
      });
      if (scrivi) {
        await ex.execute(sql`UPDATE service_program_scenarios SET result = ${JSON.stringify(em.valore)}::jsonb WHERE id = ${s.id}::uuid`);
        for (const w of scritture) {
          await ex.execute(sql`UPDATE driver_shift_scenarios SET result = ${JSON.stringify(w.valore)}::jsonb WHERE id = ${w.id}::uuid`);
        }
      }
    }

    return {
      ok: true,
      applicato: scrivi,
      esaminati: { turniMacchina: tm.length, turniGuida: tg.length },
      aggiornati, fermi, giaAllineati,
      corseSparite: sparite,
      nonModificabili: nonModificabili.map(id => nomeProgetto.get(id) ?? id),
      nota: NOTA,
    };
  };

  if (!req.applica) {
    try { return await lavora(db as unknown as Ex, false); }
    catch (e: any) { if (e instanceof Rifiuto) return e.esito; throw e; }
  }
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

router.post("/planning-studio/projects/:id/orari-nei-turni", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) { res.status(400).json({ error: "id non valido" }); return; }
  const admin = (req as any).user?.role === "admin";
  // la rotta sta sotto /planning-studio (area Rete): si riscrivono turni, serve anche la scrittura sui Turni
  const diritti = (req as any).user?.diritti as Diritti | undefined;
  if (!admin && !(diritti && puoSuUna(diritti, ["turni"], "S"))) {
    res.status(403).json({ error: "serve la scrittura sull'area «Turni» per aggiornare i turni salvati" }); return;
  }
  if (!admin && !(await scriveSulProgettoPs(id, userId))) { res.status(403).json({ error: "serve il permesso di scrittura sul progetto" }); return; }
  try {
    const esito = await orariNeiTurni(id, req.body, async (sp) => {
      if (admin) return true;
      const p = await loadProjectAccessible(sp, userId);
      return !!p && (p.my_role === "owner" || p.my_role === "editor");
    });
    if (!esito.ok) { res.status(esito.stato).json({ error: esito.errore }); return; }
    if (esito.applicato && esito.aggiornati.length) {
      const payload = withVia({
        turniMacchina: esito.aggiornati.map(s => s.id),
        turniGuida: esito.aggiornati.flatMap(s => s.turniGuida.map(d => d.id)),
        corse: esito.aggiornati.reduce((a, s) => a + s.corse, 0),
      });
      try {
        await db.execute(sql`
          INSERT INTO ps_project_activity_log (project_id, user_id, action, target_type, target_id, payload)
          VALUES (${id}::uuid, ${userId}::uuid, 'ps.orari_nei_turni', 'project', ${id}, ${JSON.stringify(payload)}::jsonb)`);
        const progettoDi = rows(await db.execute(sql`
          SELECT DISTINCT project_id::text AS p FROM service_program_scenarios
           WHERE id = ANY(${uuids(esito.aggiornati.map(s => s.id))}::uuid[])`));
        for (const x of progettoDi) {
          if (!x.p) continue;
          await db.execute(sql`
            INSERT INTO project_activity_log (project_id, user_id, action, target_type, target_id, payload)
            VALUES (${x.p}::uuid, ${userId}::uuid, 'scenari.orari_nei_turni', 'project', ${x.p}::uuid, ${JSON.stringify(payload)}::jsonb)`);
        }
      } catch (e: any) {
        req.log?.warn?.(e, "registro degli orari nei turni non scritto");
      }
    }
    const { ok: _ok, ...corpo } = esito;
    res.json({ ok: true, ...corpo });
  } catch (e: any) {
    req.log?.error?.(e, "orari nei turni");
    res.status(500).json({ error: "aggiornamento dei turni non riuscito: non è cambiato niente" });
  }
});

export default router;
