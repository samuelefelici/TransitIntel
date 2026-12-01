/**
 * ═══════════════════════════════════════════════════════════════════════════
 * IL CAMBIO FRA DUE CONDUCENTI NEI TURNI GUIDA SALVATI — database e rotta
 * ───────────────────────────────────────────────────────────────────────────
 *   POST /planning-studio/projects/:id/cambi-nei-turni
 *        { scenarioId, dssId, operazioni: [{ vettura, da, a, alle }], applica?: boolean }
 *
 * Sposta il cambio in linea fra due conducenti sulla stessa vettura SENZA
 * rifare il turno guida (regole in cambi-nei-turni.ts): «sulla U007 il turno
 * A009 prende la vettura dal turno A015 con la corsa delle 14:55». Le corse fra
 * il cambio vecchio e il nuovo passano da un conducente all'altro; vetture e
 * orari restano. Nastro, lavoro, tipologia e verifica normativa dei due turni
 * si rifanno con la verifica del motore.
 *
 * Senza `applica` è l'anteprima. Non si toccano i turni in esercizio, quelli
 * usati nel roster e le versioni superate. Costi e punteggi restano quelli
 * salvati.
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
import { applicaVerifica, ricalcolaRiepilogo } from "./orari-nei-turni";
import { minutiOra } from "./vetture-nei-turni";
import { spostaCambi, type OperazioneCambio, type PuntoConAuto } from "./cambi-nei-turni";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODICE_RE = /^[A-Za-z0-9_.-]{1,20}$/;
const rows = (r: any): any[] => r?.rows ?? [];

const NOTA = "stesse vetture e stessi orari: il cambio in linea fra i due conducenti si sposta a un'altra corsa e le corse " +
  "in mezzo passano dall'uno all'altro; bordi delle riprese, fuorilinea, auto aziendale e frasi del foglio seguono; " +
  "nastro, lavoro e verifica normativa sono rifatti con le regole del motore; costi e punteggi restano quelli salvati";

export type Richiesta = { applica: boolean; scenarioId: string; dssId: string; operazioni: OperazioneCambio[]; descrizione: string[] };

export function leggiRichiesta(body: unknown): { ok: true; richiesta: Richiesta } | { ok: false; errore: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.applica !== undefined && typeof b.applica !== "boolean") return { ok: false, errore: "applica deve essere vero o falso" };
  if (typeof b.scenarioId !== "string" || !UUID_RE.test(b.scenarioId)) return { ok: false, errore: "scenarioId: l'id del turni macchina" };
  if (typeof b.dssId !== "string" || !UUID_RE.test(b.dssId)) return { ok: false, errore: "dssId: l'id del turni guida" };
  if (!Array.isArray(b.operazioni) || !b.operazioni.length || b.operazioni.length > 20) return { ok: false, errore: "operazioni: da 1 a 20" };
  const ops: OperazioneCambio[] = [];
  const descrizione: string[] = [];
  for (const [i, raw] of (b.operazioni as unknown[]).entries()) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const dove = `operazione ${i + 1}`;
    const alle = typeof o.alle === "string" ? minutiOra(o.alle) : null;
    for (const k of ["vettura", "da", "a"] as const) {
      if (typeof o[k] !== "string" || !CODICE_RE.test(o[k] as string)) return { ok: false, errore: `${dove}: servono vettura, da (chi lascia), a (chi prende) e alle (HH:MM)` };
    }
    if (alle == null) return { ok: false, errore: `${dove}: alle è l'ora di partenza (HH:MM) della prima corsa che guida chi prende la vettura` };
    if (o.da === o.a) return { ok: false, errore: `${dove}: da e a sono lo stesso turno` };
    ops.push({ vettura: o.vettura as string, da: o.da as string, a: o.a as string, alle });
    descrizione.push(`${o.vettura}: ${o.a} la prende da ${o.da} con la corsa delle ${o.alle}`);
  }
  return { ok: true, richiesta: { applica: b.applica === true, scenarioId: b.scenarioId, dssId: b.dssId, operazioni: ops, descrizione } };
}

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

export type EsitoRichiesta =
  | { ok: true; [k: string]: unknown }
  | { ok: false; stato: number; errore: string };

/** Anteprima o scrittura. `scrivibile` dice se chi chiede scrive sul progetto di esercizio. */
export async function cambiNeiTurni(
  psProjectId: string, body: unknown,
  scrivibile: (schedulingProjectId: string) => Promise<boolean>,
  verifica: (shifts: any[], config: any) => Promise<Record<string, any>> = verificaTurni,
  punti: () => Promise<PuntoConAuto[]> = puntiDiCambio,
): Promise<EsitoRichiesta> {
  const req = leggiRichiesta(body);
  if (!req.ok) return { ok: false, stato: 400, errore: req.errore };
  const r = req.richiesta;
  if (r.applica) {
    const giro = await giroInCorso(psProjectId);
    if (giro) return { ok: false, stato: 409, errore: `un giro dello scheduler è in corso su questo progetto (${giro.slice(0, 8)}): aspetta che finisca` };
  }
  class Rifiuto extends Error { constructor(public esito: EsitoRichiesta) { super("rifiuto"); } }

  const lavora = async (ex: Ex, scrivi: boolean): Promise<EsitoRichiesta> => {
    const blocca = scrivi ? sql`FOR UPDATE` : sql``;
    const s = rows(await ex.execute(sql`
      SELECT s.id::text, s.project_id::text AS progetto, COALESCE(s.is_operational, false) AS op, s.config, p.name AS nome_progetto
        FROM service_program_scenarios s JOIN scheduling_projects p ON p.id = s.project_id
       WHERE s.id = ${r.scenarioId}::uuid
         AND (p.planning_studio_project_id = ${psProjectId}::uuid
              OR p.validity_unit_id IN (SELECT id FROM ps_validity_units WHERE project_id = ${psProjectId}::uuid))`))[0];
    if (!s) return { ok: false, stato: 404, errore: "turni macchina non trovato in questo progetto" };
    if (!(await scrivibile(String(s.progetto)))) return { ok: false, stato: 403, errore: "serve il permesso di scrittura sul progetto di esercizio" };
    const d = rows(await ex.execute(sql`
      SELECT id::text, name, COALESCE(is_operational, false) AS op, superseded_by::text AS superato, result, config
        FROM driver_shift_scenarios
       WHERE id = ${r.dssId}::uuid AND service_program_scenario_id = ${s.id}::uuid ${blocca}`))[0];
    if (!d) return { ok: false, stato: 404, errore: "turni guida non trovato su questo turni macchina" };
    if (d.superato) return { ok: false, stato: 409, errore: "versione superata: si lavora sulla più recente" };
    if (d.op) return { ok: false, stato: 409, errore: "in esercizio: non si modifica" };
    const usi = await usiNelRoster({ dssIds: [String(d.id)] }, ex);
    if (usi.assegnazioni + usi.giorniPubblicati > 0) return { ok: false, stato: 409, errore: "usato nel roster: i turni dei giorni assegnati o pubblicati non si riscrivono" };

    const g = spostaCambi(d.result, r.operazioni, await punti());
    const shifts: any[] = Array.isArray(g.valore?.driverShifts) ? g.valore.driverShifts : [];
    const toccati = new Set(g.turni);
    const config = crewConfigDelDss(d.config) ?? crewConfigDelDss(s.config) ?? {};
    const daVerificare = shifts.filter(x => toccati.has(String(x?.driverId)));
    const esiti = !g.errori.length && daVerificare.length ? await verifica(daVerificare, config) : {};
    const turni: any[] = [];
    for (const x of daVerificare) {
      const cod = String(x.driverId);
      const rr = esiti[cod];
      const p = { tipo: x.type ?? null, passa: x.bdsValidation ? !!x.bdsValidation.valid : null, nastro: x.nastroMin ?? null, lavoro: x.workMin ?? null };
      if (!g.errori.length) {
        if (!rr || rr.error) throw new Rifiuto({ ok: false, stato: 422, errore: `turno ${cod}: la verifica normativa non risponde (${rr?.error ?? "nessun esito"}), non è cambiato niente` });
        applicaVerifica(x, rr);
      }
      const passa = x.bdsValidation ? !!x.bdsValidation.valid : null;
      turni.push({ codice: cod, tipoPrima: p.tipo, tipoDopo: x.type ?? null, passaPrima: p.passa, passaDopo: passa,
        nastroPrima: p.nastro, nastroDopo: x.nastroMin ?? null, lavoroPrima: p.lavoro, lavoroDopo: x.workMin ?? null,
        riprese: (x.riprese ?? []).map((rip: any) => `${rip.startTime ?? "?"}–${rip.endTime ?? "?"}`),
        violazioni: (x.bdsValidation?.violations ?? []).map((v: any) => typeof v === "string" ? v : String(v?.message ?? v)).slice(0, 5) });
    }
    ricalcolaRiepilogo(g.valore);
    const nonPassano = shifts.filter(x => x?.bdsValidation && !x.bdsValidation.valid).map(x => String(x.driverId));
    const esito = {
      ok: true as const,
      applicato: false,
      turniGuida: { id: String(d.id), nome: String(d.name ?? d.id), progetto: String(s.nome_progetto ?? "") },
      operazioni: r.descrizione,
      cambi: g.cambi,
      turni,
      nonPassano,
      errori: g.errori,
      nota: NOTA,
    };
    if (g.errori.length) {
      if (scrivi) throw new Rifiuto({ ok: false, stato: 422, errore: `non si può fare: ${g.errori.slice(0, 5).join("; ")}` });
      return esito;
    }
    if (scrivi) {
      await ex.execute(sql`UPDATE driver_shift_scenarios SET result = ${JSON.stringify(g.valore)}::jsonb WHERE id = ${d.id}::uuid`);
      esito.applicato = true;
    }
    return { ...esito, _progetto: String(s.progetto) };
  };

  if (!r.applica) {
    try { const e: any = await lavora(db as unknown as Ex, false); if (e.ok) delete e._progetto; return e; }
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

async function scriveSulProgettoPs(projectId: string, userId: string): Promise<boolean> {
  const r = rows(await db.execute(sql`
    SELECT CASE WHEN p.owner_user_id = ${userId}::uuid THEN 'owner' ELSE pm.role END AS ruolo
      FROM ps_projects p
      LEFT JOIN ps_project_members pm ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.id = ${projectId}::uuid AND (p.owner_user_id = ${userId}::uuid OR pm.user_id IS NOT NULL)
     LIMIT 1`))[0];
  return !!r && (r.ruolo === "owner" || r.ruolo === "editor");
}

router.post("/planning-studio/projects/:id/cambi-nei-turni", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) { res.status(400).json({ error: "id non valido" }); return; }
  const admin = (req as any).user?.role === "admin";
  const diritti = (req as any).user?.diritti as Diritti | undefined;
  if (!admin && !(diritti && puoSuUna(diritti, ["turni"], "S"))) {
    res.status(403).json({ error: "serve la scrittura sull'area «Turni» per modificare i turni salvati" }); return;
  }
  if (!admin && !(await scriveSulProgettoPs(id, userId))) { res.status(403).json({ error: "serve il permesso di scrittura sul progetto" }); return; }
  try {
    const esito: any = await cambiNeiTurni(id, req.body, async (sp) => {
      if (admin) return true;
      const p = await loadProjectAccessible(sp, userId);
      return !!p && (p.my_role === "owner" || p.my_role === "editor");
    });
    if (!esito.ok) { res.status(esito.stato).json({ error: esito.errore }); return; }
    if (esito.applicato) {
      const payload = withVia({ turniGuida: esito.turniGuida?.id, operazioni: esito.operazioni });
      try {
        await db.execute(sql`
          INSERT INTO ps_project_activity_log (project_id, user_id, action, target_type, target_id, payload)
          VALUES (${id}::uuid, ${userId}::uuid, 'ps.cambi_nei_turni', 'project', ${id}, ${JSON.stringify(payload)}::jsonb)`);
        if (esito._progetto) {
          await db.execute(sql`
            INSERT INTO project_activity_log (project_id, user_id, action, target_type, target_id, payload)
            VALUES (${esito._progetto}::uuid, ${userId}::uuid, 'scenari.cambi_nei_turni', 'project', ${esito._progetto}::uuid, ${JSON.stringify(payload)}::jsonb)`);
        }
      } catch (e: any) {
        req.log?.warn?.(e, "registro dei cambi nei turni non scritto");
      }
    }
    const { ok: _ok, _progetto, ...corpo } = esito;
    res.json({ ok: true, ...corpo });
  } catch (e: any) {
    req.log?.error?.(e, "cambi nei turni");
    res.status(500).json({ error: "spostamento del cambio non riuscito: non è cambiato niente" });
  }
});

export default router;
