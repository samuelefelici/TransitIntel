/**
 * ═══════════════════════════════════════════════════════════════════════════
 * LE VETTURE NEI TURNI SALVATI — database e rotta
 * ───────────────────────────────────────────────────────────────────────────
 *   POST /planning-studio/projects/:id/vetture-nei-turni
 *        { scenarioId, operazioni: [...], applica?: boolean }
 *
 * Ritocca le vetture di un turni macchina salvato SENZA rifarlo (regole in
 * vetture-nei-turni.ts): tipo di mezzo di una vettura, la parte dopo un
 * rientro in deposito su un'altra vettura (o una nuova), una corsa su
 * un'altra vettura libera. I turni guida salvati su quel turni macchina
 * seguono, con la verifica normativa del motore rifatta.
 *
 * Operazioni (in ordine):
 *   { op: "tipo",  vettura: "U002", tipo: "12m" }
 *   { op: "pezzo", vettura: "U007", dalle: "17:30", verso: "U001" | "nuova", tipo?: "10m" }
 *   { op: "corsa", tripId: "<uuid>", verso: "U009" }
 *
 * Senza `applica` è l'anteprima. Non si toccano i turni in esercizio, quelli
 * usati nel roster e le versioni superate. Costi e punteggi restano quelli
 * salvati: la relazione li rifà quando si rigenera.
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
import { loadClustersForPython } from "./dati-solver";
import { crewConfigDelDss } from "./config-turni-guida";
import { eseguiPython, jsonDallUscita } from "./lavori/python";
import { applicaVerifica, ricalcolaRiepilogo } from "./orari-nei-turni";
import { diversoDallaVerifica } from "./orari-nei-turni-db";
import {
  applicaAlleVetture, applicaAiTurniGuida, mezziPerLinea, minutiOra, TAGLIA,
  type LineaDellaCorsa, type Operazione,
} from "./vetture-nei-turni";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VETTURA_RE = /^[A-Za-z0-9_.-]{1,20}$/;
const uuids = (ids: string[]) => `{${ids.filter(x => UUID_RE.test(x)).join(",")}}`;
const rows = (r: any): any[] => r?.rows ?? [];

const NOTA = "stesse corse e stessi orari: cambiano le vetture (tipo, pezzi, corse) e i turni guida le seguono; nastro, lavoro e " +
  "verifica normativa sono rifatti con le regole del motore; il mezzo non supera mai quello che la linea ammette; costi e " +
  "punteggi restano quelli salvati, la relazione li rifà quando si rigenera";

export type Richiesta = { applica: boolean; scenarioId: string; operazioni: Operazione[]; descrizione: string[] };

/** Le operazioni come arrivano (orari "HH:MM", "nuova" per una vettura nuova). */
export function leggiRichiesta(body: unknown, vettureEsistenti: string[] = []):
  { ok: true; richiesta: Richiesta } | { ok: false; errore: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.applica !== undefined && typeof b.applica !== "boolean") return { ok: false, errore: "applica deve essere vero o falso" };
  if (typeof b.scenarioId !== "string" || !UUID_RE.test(b.scenarioId)) return { ok: false, errore: "scenarioId: l'id del turni macchina" };
  if (!Array.isArray(b.operazioni) || !b.operazioni.length || b.operazioni.length > 30) return { ok: false, errore: "operazioni: da 1 a 30" };
  const usate = new Set(vettureEsistenti);
  const nuovoId = () => {
    const pref = (vettureEsistenti.find(v => /^[A-Za-z]+\d+$/.test(v)) ?? "U").replace(/\d+$/, "") || "U";
    const larghezza = (vettureEsistenti.find(v => /^[A-Za-z]+\d+$/.test(v)) ?? "U000").replace(/^[A-Za-z]+/, "").length || 3;
    for (let n = 1; n < 10000; n++) { const id = `${pref}${String(n).padStart(larghezza, "0")}`; if (!usate.has(id)) { usate.add(id); return id; } }
    return `${pref}X`;
  };
  const ops: Operazione[] = [];
  const descrizione: string[] = [];
  for (const [i, raw] of (b.operazioni as unknown[]).entries()) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const dove = `operazione ${i + 1}`;
    const tipo = typeof o.tipo === "string" ? o.tipo : undefined;
    if (tipo !== undefined && !(tipo in TAGLIA)) return { ok: false, errore: `${dove}: tipo ${tipo} sconosciuto (${Object.keys(TAGLIA).join(", ")})` };
    if (o.op === "tipo") {
      if (typeof o.vettura !== "string" || !VETTURA_RE.test(o.vettura) || !tipo) return { ok: false, errore: `${dove}: servono vettura e tipo` };
      ops.push({ op: "tipo", vettura: o.vettura, tipo });
      descrizione.push(`${o.vettura} → ${tipo}`);
    } else if (o.op === "pezzo") {
      const dalle = typeof o.dalle === "string" ? minutiOra(o.dalle) : null;
      if (typeof o.vettura !== "string" || !VETTURA_RE.test(o.vettura) || dalle == null) return { ok: false, errore: `${dove}: servono vettura e dalle (HH:MM, l'uscita dal deposito)` };
      if (typeof o.verso !== "string" || !(o.verso === "nuova" || VETTURA_RE.test(o.verso))) return { ok: false, errore: `${dove}: verso è una vettura o "nuova"` };
      const verso = o.verso === "nuova" ? nuovoId() : o.verso;
      ops.push({ op: "pezzo", vettura: o.vettura, dalle, verso, ...(tipo ? { tipo } : {}) });
      descrizione.push(`${o.vettura} dalle ${o.dalle} → ${verso}`);
    } else if (o.op === "corsa") {
      if (typeof o.tripId !== "string" || !UUID_RE.test(o.tripId)) return { ok: false, errore: `${dove}: tripId è l'id della corsa` };
      if (typeof o.verso !== "string" || !VETTURA_RE.test(o.verso)) return { ok: false, errore: `${dove}: verso è la vettura di destinazione` };
      ops.push({ op: "corsa", tripId: o.tripId, verso: o.verso });
      descrizione.push(`corsa → ${o.verso}`);
    } else {
      return { ok: false, errore: `${dove}: op è «tipo», «pezzo» o «corsa»` };
    }
  }
  return { ok: true, richiesta: { applica: b.applica === true, scenarioId: b.scenarioId, operazioni: ops, descrizione } };
}

/** Linea, mezzi ammessi e mezzo preferito di ogni corsa. */
async function lineeDelleCorse(ex: Ex, tripIds: string[]): Promise<Map<string, LineaDellaCorsa>> {
  const out = new Map<string, LineaDellaCorsa>();
  const validi = [...new Set(tripIds.filter(x => UUID_RE.test(x)))];
  for (let i = 0; i < validi.length; i += 2000) {
    for (const r of rows(await ex.execute(sql`
      SELECT t.id::text AS trip, COALESCE(NULLIF(r.short_name, ''), r.long_name, r.id::text) AS nome,
             r.attributes->'vehicleTypes' AS vt
        FROM ps_trips t JOIN ps_routes r ON r.id = t.route_id
       WHERE t.id = ANY(${uuids(validi.slice(i, i + 2000))}::uuid[])`))) {
      const vt = r.vt && typeof r.vt === "object" ? r.vt : null;
      const ammesse = vt && Array.isArray(vt.ammesse) ? vt.ammesse.map(String) : [];
      out.set(String(r.trip), { nome: String(r.nome), ammesse, preferita: ammesse.length ? String(vt.preferita ?? ammesse[0]) : "12m" });
    }
  }
  return out;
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

export async function vettureNeiTurni(
  psProjectId: string, body: unknown,
  scrivibile: (schedulingProjectId: string) => Promise<boolean>,
  verifica: (shifts: any[], config: any) => Promise<Record<string, any>> = verificaTurni,
): Promise<EsitoRichiesta> {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (typeof b.scenarioId !== "string" || !UUID_RE.test(b.scenarioId)) return { ok: false, stato: 400, errore: "scenarioId: l'id del turni macchina" };
  const applica = b.applica === true;
  if (applica) {
    const giro = await giroInCorso(psProjectId);
    if (giro) return { ok: false, stato: 409, errore: `un giro dello scheduler è in corso su questo progetto (${giro.slice(0, 8)}): aspetta che finisca` };
  }
  class Rifiuto extends Error { constructor(public esito: EsitoRichiesta) { super("rifiuto"); } }

  const lavora = async (ex: Ex, scrivi: boolean): Promise<EsitoRichiesta> => {
    const blocca = scrivi ? sql`FOR UPDATE` : sql``;
    const s = rows(await ex.execute(sql`
      SELECT s.id::text, s.name, s.project_id::text AS progetto, COALESCE(s.is_operational, false) AS op,
             s.superseded_by::text AS superato, s.result, s.config, p.name AS nome_progetto
        FROM service_program_scenarios s JOIN scheduling_projects p ON p.id = s.project_id
       WHERE s.id = ${b.scenarioId}::uuid
         AND (p.planning_studio_project_id = ${psProjectId}::uuid
              OR p.validity_unit_id IN (SELECT id FROM ps_validity_units WHERE project_id = ${psProjectId}::uuid))
       ${blocca}`))[0];
    if (!s) return { ok: false, stato: 404, errore: "turni macchina non trovato in questo progetto" };
    if (!(await scrivibile(String(s.progetto)))) return { ok: false, stato: 403, errore: "serve il permesso di scrittura sul progetto di esercizio" };
    if (s.superato) return { ok: false, stato: 409, errore: "versione superata: si lavora sulla più recente" };
    if (s.op) return { ok: false, stato: 409, errore: "in esercizio: non si modifica" };
    const usi = await usiNelRoster({ spsId: String(s.id) }, ex);
    if (usi.assegnazioni + usi.giorniPubblicati > 0) return { ok: false, stato: 409, errore: "usato nel roster: le vetture dei giorni assegnati o pubblicati non si riscrivono" };

    const vettureEsistenti = (Array.isArray(s.result?.shifts) ? s.result.shifts : []).map((x: any) => String(x?.vehicleId ?? ""));
    const req = leggiRichiesta(b, vettureEsistenti);
    if (!req.ok) return { ok: false, stato: 400, errore: req.errore };

    const tg = rows(await ex.execute(sql`
      SELECT id::text, name, COALESCE(is_operational, false) AS op, superseded_by::text AS superato, result, config
        FROM driver_shift_scenarios
       WHERE service_program_scenario_id = ${s.id}::uuid AND superseded_by IS NULL
       ORDER BY created_at ${blocca}`));
    if (tg.some(d => d.op)) return { ok: false, stato: 409, errore: "un turni guida di questo turni macchina è in esercizio: non si modifica" };

    const tripIds: string[] = [];
    for (const sh of (Array.isArray(s.result?.shifts) ? s.result.shifts : [])) for (const t of (sh?.trips ?? [])) if (t?.type === "trip" && t.tripId) tripIds.push(String(t.tripId));
    const linee = await lineeDelleCorse(ex, tripIds);
    const vett = applicaAlleVetture(s.result, req.richiesta.operazioni, linee);

    // le linee che cambiano mezzo: corse per tipo prima e dopo
    const lineeToccate = new Set<string>();
    for (const id of vett.corse.keys()) { const n = linee.get(id)?.nome; if (n) lineeToccate.add(n); }
    const prima = mezziPerLinea(s.result, linee, lineeToccate), dopo = mezziPerLinea(vett.valore, linee, lineeToccate);
    const perLinea = [...lineeToccate].sort().map(l => ({ linea: l, prima: prima[l] ?? {}, dopo: dopo[l] ?? {} }));
    const vetturePrima = s.result?.summary?.byType ?? null;

    const turniGuida: any[] = [];
    const scritture: { id: string; valore: any }[] = [];
    const errori = [...vett.errori];
    for (const d of tg) {
      const g = applicaAiTurniGuida(d.result, vett);
      errori.push(...g.errori.map(e => `${d.name ?? "turni guida"}: ${e}`));
      const dShifts: any[] = Array.isArray(g.valore?.driverShifts) ? g.valore.driverShifts : [];
      const config = crewConfigDelDss(d.config) ?? crewConfigDelDss(s.config) ?? {};
      const esiti = !errori.length && dShifts.length ? await verifica(dShifts, config) : {};
      const toccati = new Set(g.turni);
      const cambiVerifica: any[] = [];
      for (const x of dShifts) {
        const cod = String(x?.driverId);
        const rr = esiti[cod];
        if (!rr || rr.error) {
          if (toccati.has(cod) && !errori.length) throw new Rifiuto({ ok: false, stato: 422, errore: `turno ${cod}: la verifica normativa non risponde (${rr?.error ?? "nessun esito"}), non è cambiato niente` });
          continue;
        }
        if (!toccati.has(cod) && !diversoDallaVerifica(x, rr)) continue;
        const p = { tipo: x.type ?? null, passa: x.bdsValidation ? !!x.bdsValidation.valid : null, nastro: x.nastroMin ?? null, lavoro: x.workMin ?? null };
        applicaVerifica(x, rr);
        toccati.add(cod);
        const passa = x.bdsValidation ? !!x.bdsValidation.valid : null;
        if (p.tipo !== x.type || p.passa !== passa || p.nastro !== x.nastroMin || p.lavoro !== x.workMin) {
          cambiVerifica.push({ codice: cod, tipoPrima: p.tipo, tipoDopo: x.type ?? null, passaPrima: p.passa, passaDopo: passa,
            nastroPrima: p.nastro, nastroDopo: x.nastroMin ?? null, lavoroPrima: p.lavoro, lavoroDopo: x.workMin ?? null,
            violazioni: (x.bdsValidation?.violations ?? []).map((v: any) => typeof v === "string" ? v : String(v?.message ?? v)).slice(0, 5) });
        }
      }
      ricalcolaRiepilogo(g.valore);
      const nonPassano = dShifts.filter(x => x?.bdsValidation && !x.bdsValidation.valid).map(x => String(x.driverId));
      turniGuida.push({ id: String(d.id), nome: String(d.name ?? d.id), turni: [...toccati].sort(), cambi: g.cambi, verifica: cambiVerifica, nonPassano });
      scritture.push({ id: String(d.id), valore: g.valore });
    }
    // i turni guida dentro il giro (relazione e stampa li usano se non c'è un turni guida salvato)
    if (vett.valore?.vcsp?.crew && typeof vett.valore.vcsp.crew === "object") {
      vett.valore.vcsp.crew = applicaAiTurniGuida(vett.valore.vcsp.crew, vett).valore;
    }

    const esito = {
      ok: true as const,
      applicato: false,
      turniMacchina: { id: String(s.id), nome: String(s.name ?? s.id), progetto: String(s.nome_progetto ?? ""),
        vetturePrima, vettureDopo: vett.valore?.summary?.byType ?? null, totaleDopo: vett.valore?.summary?.totalVehicles ?? null },
      operazioni: req.richiesta.descrizione,
      cambi: vett.cambi,
      perLinea,
      turniGuida: turniGuida.map(({ id: _id, ...x }) => x),
      errori,
      nota: NOTA,
    };
    if (errori.length) {
      if (scrivi) throw new Rifiuto({ ok: false, stato: 422, errore: `non si può fare: ${errori.slice(0, 5).join("; ")}` });
      return esito;
    }
    if (scrivi) {
      await ex.execute(sql`UPDATE service_program_scenarios SET result = ${JSON.stringify(vett.valore)}::jsonb WHERE id = ${s.id}::uuid`);
      for (const w of scritture) await ex.execute(sql`UPDATE driver_shift_scenarios SET result = ${JSON.stringify(w.valore)}::jsonb WHERE id = ${w.id}::uuid`);
      esito.applicato = true;
    }
    return { ...esito, _progetto: String(s.progetto), _turniGuida: scritture.map(w => w.id) };
  };

  if (!applica) {
    try { return pulito(await lavora(db as unknown as Ex, false)); }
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

function pulito(e: EsitoRichiesta): EsitoRichiesta {
  if (!e.ok) return e;
  const { _progetto, _turniGuida, ...resto } = e as any;
  return resto;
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

router.post("/planning-studio/projects/:id/vetture-nei-turni", async (req: Request, res: Response): Promise<void> => {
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
    const esito: any = await vettureNeiTurni(id, req.body, async (sp) => {
      if (admin) return true;
      const p = await loadProjectAccessible(sp, userId);
      return !!p && (p.my_role === "owner" || p.my_role === "editor");
    });
    if (!esito.ok) { res.status(esito.stato).json({ error: esito.errore }); return; }
    if (esito.applicato) {
      const payload = withVia({ turniMacchina: esito.turniMacchina?.id, turniGuida: esito._turniGuida ?? [], operazioni: esito.operazioni });
      try {
        await db.execute(sql`
          INSERT INTO ps_project_activity_log (project_id, user_id, action, target_type, target_id, payload)
          VALUES (${id}::uuid, ${userId}::uuid, 'ps.vetture_nei_turni', 'project', ${id}, ${JSON.stringify(payload)}::jsonb)`);
        if (esito._progetto) {
          await db.execute(sql`
            INSERT INTO project_activity_log (project_id, user_id, action, target_type, target_id, payload)
            VALUES (${esito._progetto}::uuid, ${userId}::uuid, 'scenari.vetture_nei_turni', 'project', ${esito._progetto}::uuid, ${JSON.stringify(payload)}::jsonb)`);
        }
      } catch (e: any) {
        req.log?.warn?.(e, "registro delle vetture nei turni non scritto");
      }
    }
    const { ok: _ok, _progetto, _turniGuida, ...corpo } = esito;
    res.json({ ok: true, ...corpo });
  } catch (e: any) {
    req.log?.error?.(e, "vetture nei turni");
    res.status(500).json({ error: "modifica delle vetture non riuscita: non è cambiato niente" });
  }
});

export default router;
