/**
 * Relazione di processo — dossier + documento per gli stakeholder.
 *
 * Ogni passaggio (pianificazione → turni macchina → turni guida → costi) viene
 * raccolto in un DOSSIER (JSON) a partire da ciò che il sistema ha già
 * registrato: scenario vetture (input, risultato, configurazione), scenario
 * turni guida collegato, progetto Planning Studio (linee, tracciati, fermate,
 * registro attività con attribuzione operatore/agente), campagna di scenari
 * dello stesso progetto e, se forniti dal chiamante (Argos), decisioni e piani
 * dell'agente. Il dossier alimenta scripts/report_builder.py che produce la
 * relazione HTML completa (testo tecnico, formule, grafici SVG, disegni,
 * costi), stampabile in PDF dal browser. Le relazioni generate sono
 * persistite (tabella process_reports, la creano le migrazioni) e apribili
 * da Cerbero.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { descriviUscita, eseguiPython, jsonDallUscita } from "../lib/lavori/python";
import { nomeFilePdf } from "../lib/nome-file-pdf";
import { getVehicleScenarioAccess, requireVehicleScenarioRead, vehicleScenariosAccessibleWhere } from "../lib/scenario-access";
import { coincidenceMapFor, resolveProjectFeedForRead } from "./service-program";
import { hasIsochroneProvider, fetchIsochronesMulti, isochroneFromCache, pointInIsoGeometry } from "../lib/isochrones";
import { incassoDelPiano } from "../lib/incasso";
import { programmaVetture } from "../lib/programma-vetture";
import { crewConfigDelDss } from "../lib/config-turni-guida";
import { lunghezzePercorsi } from "../lib/km-programmati";
import { rileggiReti } from "../lib/reti-lettura";
import { normalizzaColore } from "../lib/colore-linea";
import { orarioPercorsoDelPiano } from "../lib/orario-percorso-db";
import { tipoDelGiorno, tipoPerGiornoTipo } from "../lib/percorrenze-reali";
import { getLatestFeedId } from "./gtfs-helpers";

const router: IRouter = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;

function rows(r: any): any[] { return (r as any)?.rows ?? (Array.isArray(r) ? r : []); }

/** Array di uuid come parametro Postgres: il template `sql` espande un array JS
 *  in una tupla ($1, $2, …) e "(…)::uuid[]" non è SQL valido. */
/**
 * La copertura pedonale delle fermate di ogni percorso.
 *
 * Le isocrone vere costano una chiamata a testa: le fermate di un piano
 * urbano sono centinaia, e la prima relazione le pagherebbe tutte. La cache
 * su DB (isochrone_cache) le rende gratuite dalla seconda volta, quindi qui
 * si mette solo un tetto alle richieste NUOVE per singola relazione: quelle
 * oltre il tetto restano fuori e il documento lo dichiara, invece di far
 * scadere la generazione.
 */
const ISOCRONA_MINUTI = 10;
const ISOCRONE_NUOVE_MAX = 140;

async function isocroneDeiPercorsi(percorsi: any[], logger: { info: (...a: any[]) => void }): Promise<number> {
  if (!hasIsochroneProvider() || percorsi.length === 0) return 0;
  // una fermata sola, anche se la servono piu' percorsi
  const perChiave = new Map<string, { lat: number; lon: number }>();
  for (const p of percorsi) {
    for (const s of (p.stops ?? [])) {
      perChiave.set(`${s.lat.toFixed(4)},${s.lon.toFixed(4)}`, { lat: s.lat, lon: s.lon });
    }
  }
  const geom = new Map<string, any>();
  // il tetto conta le chiamate NUOVE al provider: quelle già in archivio si
  // prendono tutte, così ogni relazione completa la copertura della precedente
  let nuove = 0;
  for (const [chiave, punto] of perChiave) {
    try {
      const inArchivio = await isochroneFromCache(punto.lon, punto.lat, ISOCRONA_MINUTI);
      if (inArchivio) { geom.set(chiave, inArchivio); continue; }
      if (nuove >= ISOCRONE_NUOVE_MAX) continue;
      nuove++;
      const out = await fetchIsochronesMulti(punto.lon, punto.lat, [ISOCRONA_MINUTI]);
      const g = out?.[ISOCRONA_MINUTI];
      if (g) geom.set(chiave, g);
    } catch (e: any) {
      logger.info(`isocrona non calcolata per ${chiave}: ${e?.message ?? e}`);
    }
  }
  for (const p of percorsi) {
    const sue: any[] = [];
    for (const s of (p.stops ?? [])) {
      const g = geom.get(`${s.lat.toFixed(4)},${s.lon.toFixed(4)}`);
      if (g) sue.push({ minuti: ISOCRONA_MINUTI, geom: g, fermata: s.name });
    }
    if (sue.length > 0) p.isocrone = sue;
    // quante fermate del percorso hanno la loro area: sotto il totale, la
    // popolazione e i poli del percorso sono parziali e il documento lo dice
    p.fermateConIsocrona = sue.length;
  }
  return geom.size;
}

/**
 * Il territorio intorno alla rete: chi ci abita, come si muove, quanto e'
 * trafficato.
 *
 * I pendolari sono il Censimento ISTAT e stanno a livello COMUNALE: dicono chi
 * entra e chi esce, per quale motivo, con quale mezzo e in quale fascia — non
 * per fermata, e il documento lo dichiara invece di lasciarlo intendere.
 * Il comune del piano si ricava dalle sezioni censuarie sotto le fermate: le
 * prime sei cifre del codice ISTAT di una sezione sono il comune.
 */
async function contestoDelTerritorio(riquadro: [number, number, number, number],
                                     logger: { info: (...a: any[]) => void }): Promise<any> {
  const [X0, Y0, X1, Y1] = riquadro;
  const fuori: any = { comune: null, pendolari: null, traffico: null };
  try {
    const cc = rows(await db.execute(sql`
      SELECT substring(istat_code from 1 for 6) AS istat, SUM(population)::int AS pop
        FROM census_sections
       WHERE centroid_lng BETWEEN ${X0} AND ${X1} AND centroid_lat BETWEEN ${Y0} AND ${Y1}
         AND istat_code IS NOT NULL
       GROUP BY 1 ORDER BY pop DESC LIMIT 1
    `));
    const istat = cc[0]?.istat ? String(cc[0].istat) : null;
    if (istat) {
      const nome = rows(await db.execute(sql`
        SELECT dest_name AS nome FROM istat_commuting_od WHERE dest_istat = ${istat} LIMIT 1
      `));
      fuori.comune = { istat, nome: nome[0]?.nome ?? null, abitanti: Number(cc[0]?.pop ?? 0) };

      const verso = async (entrano: boolean) => rows(await db.execute(sql`
        SELECT ${entrano ? sql`origin_name` : sql`dest_name`} AS controparte,
               reason, mode, time_slot, SUM(flow)::int AS flusso
          FROM istat_commuting_od
         WHERE ${entrano ? sql`dest_istat = ${istat} AND origin_istat <> ${istat}`
                         : sql`origin_istat = ${istat} AND dest_istat <> ${istat}`}
         GROUP BY 1, 2, 3, 4
      `));
      const dentroIl = rows(await db.execute(sql`
        SELECT mode, SUM(flow)::int AS flusso FROM istat_commuting_od
         WHERE origin_istat = ${istat} AND dest_istat = ${istat} GROUP BY 1
      `));

      const riassumi = (righe: any[]) => {
        const somma = (chiave: string) => {
          const m = new Map<string, number>();
          for (const r of righe) {
            const k = String(r[chiave] ?? "").trim() || "non dichiarato";
            m.set(k, (m.get(k) ?? 0) + Number(r.flusso ?? 0));
          }
          return [...m.entries()].map(([nome, n]) => ({ nome, n })).sort((a, b) => b.n - a.n);
        };
        return {
          totale: righe.reduce((t, r) => t + Number(r.flusso ?? 0), 0),
          comuni: somma("controparte").slice(0, 10),
          motivi: somma("reason"), mezzi: somma("mode"), fasce: somma("time_slot"),
        };
      };
      const entrano = await verso(true);
      const escono = await verso(false);
      if (entrano.length > 0 || escono.length > 0) {
        fuori.pendolari = {
          fonte: "Censimento ISTAT, matrice degli spostamenti pendolari",
          livello: "comunale",
          entrano: riassumi(entrano), escono: riassumi(escono),
          interni: {
            totale: dentroIl.reduce((t, r) => t + Number(r.flusso ?? 0), 0),
            mezzi: dentroIl.map((r: any) => ({ nome: String(r.mode ?? "non dichiarato"), n: Number(r.flusso ?? 0) }))
                     .sort((a: any, b: any) => b.n - a.n),
          },
        };
      }
    }
  } catch (e: any) {
    logger.info(`pendolari non disponibili: ${e?.message ?? e}`);
  }

  try {
    const perOra = rows(await db.execute(sql`
      SELECT EXTRACT(HOUR FROM captured_at AT TIME ZONE 'Europe/Rome')::int AS ora,
             AVG(congestion_level)::float AS congestione,
             AVG(speed)::float AS velocita, AVG(freeflow_speed)::float AS libera,
             COUNT(*)::int AS rilievi
        FROM traffic_snapshots
       WHERE lng BETWEEN ${X0} AND ${X1} AND lat BETWEEN ${Y0} AND ${Y1}
       GROUP BY 1 ORDER BY 1
    `));
    const peggiori = rows(await db.execute(sql`
      SELECT segment_id, AVG(congestion_level)::float AS congestione,
             AVG(speed)::float AS velocita, AVG(freeflow_speed)::float AS libera,
             COUNT(*)::int AS rilievi
        FROM traffic_snapshots
       WHERE lng BETWEEN ${X0} AND ${X1} AND lat BETWEEN ${Y0} AND ${Y1}
       GROUP BY 1 HAVING COUNT(*) >= 3 ORDER BY congestione DESC LIMIT 12
    `));
    if (perOra.length > 0) {
      fuori.traffico = {
        perOra: perOra.map((r: any) => ({ ora: Number(r.ora), congestione: Number(r.congestione),
                                          velocita: Number(r.velocita), libera: Number(r.libera),
                                          rilievi: Number(r.rilievi) })),
        peggiori: peggiori.map((r: any) => ({ segmento: String(r.segment_id), congestione: Number(r.congestione),
                                              velocita: Number(r.velocita), libera: Number(r.libera),
                                              rilievi: Number(r.rilievi) })),
        rilievi: perOra.reduce((t: number, r: any) => t + Number(r.rilievi ?? 0), 0),
      };
    }
  } catch (e: any) {
    logger.info(`traffico non disponibile: ${e?.message ?? e}`);
  }
  return fuori;
}

/**
 * I PASSAGGI ALLE FERMATE DI CONTROLLO delle corse che finiscono nei fogli
 * turno. Il foglio che il conducente si porta in servizio non elenca solo
 * partenza e arrivo: sotto la corsa ci sono i punti orari, che sono quelli su
 * cui si regola la marcia. Senza, il foglio in relazione sarebbe una versione
 * piu' povera di quello vero, e l'operatore avrebbe due documenti diversi.
 *
 * Si tengono i timepoint quando ci sono (altrimenti tutte le intermedie), al
 * massimo PASSAGGI_PER_CORSA_MAX per corsa: il dossier finisce in archivio e
 * un quadro orario intero per ogni corsa lo farebbe pesare per niente.
 */
const PASSAGGI_CORSE_MAX = 1200;
const PASSAGGI_PER_CORSA_MAX = 8;

async function passaggiDelleCorse(psId: string, tripIds: string[],
                                  logger: { info: (...a: any[]) => void }): Promise<Record<string, any[]>> {
  const ids = [...new Set(tripIds.map((t) => String(t ?? "")).filter(Boolean))].slice(0, PASSAGGI_CORSE_MAX);
  if (!psId || ids.length === 0) return {};
  try {
    const righe = rows(await db.execute(sql`
      SELECT st.trip_id, st.stop_seq, st.timepoint, s.name AS fermata,
             COALESCE(st.departure_time, st.arrival_time) AS ora
        FROM ps_stop_times st
        JOIN ps_stops s ON s.id = st.stop_id
        JOIN ps_trips t ON t.id = st.trip_id
       WHERE st.trip_id = ANY(${uuidArray(ids)})
         AND t.project_id = ${psId}::uuid
       ORDER BY st.trip_id, st.stop_seq
    `));
    const perCorsa = new Map<string, any[]>();
    for (const r of righe) {
      const k = String(r.trip_id);
      if (!perCorsa.has(k)) perCorsa.set(k, []);
      perCorsa.get(k)!.push({ fermata: String(r.fermata ?? ""),
                              ora: String(r.ora ?? "").slice(0, 5),
                              punto: Number(r.timepoint ?? 0) === 1 });
    }
    const out: Record<string, any[]> = {};
    for (const [k, v] of perCorsa) {
      // capolinea esclusi: partenza e arrivo stanno gia' ai due capi della scheda
      const mezzo = v.slice(1, -1).filter((x) => x.ora);
      const punti = mezzo.filter((x) => x.punto);
      const scelti = punti.length > 0 ? punti : mezzo;
      out[k] = scelti.length <= PASSAGGI_PER_CORSA_MAX ? scelti
        : Array.from({ length: PASSAGGI_PER_CORSA_MAX },
                     (_, i) => scelti[Math.floor((i * scelti.length) / PASSAGGI_PER_CORSA_MAX)]);
    }
    logger.info(`fogli turno: passaggi per ${Object.keys(out).length} corse su ${ids.length} richieste`);
    return out;
  } catch (e: any) {
    logger.info(`passaggi delle corse non disponibili: ${e?.message ?? e}`);
    return {};
  }
}

/** "08:12:00" o "8:12" in minuti dalla mezzanotte; oltre le 24 resta oltre. */
function minutiDaOrario(x: unknown): number | null {
  const t = String(x ?? "").trim();
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Il rettangolo che contiene una geometria, per scartare in fretta i punti fuori. */
function riquadroDi(geom: any): [number, number, number, number] | null {
  const anelli: any[] = geom?.type === "Polygon" ? (geom.coordinates ?? [])
    : geom?.type === "MultiPolygon" ? (geom.coordinates ?? []).flat() : [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const anello of anelli) {
    for (const c of anello ?? []) {
      if (!Array.isArray(c) || c.length < 2) continue;
      const [x, y] = [Number(c[0]), Number(c[1])];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return Number.isFinite(x0) ? [x0, y0, x1, y1] : null;
}

/**
 * Che cosa serve davvero ogni percorso: quanta popolazione ha a portata di
 * piedi, e quali poli attrattori.
 *
 * Il conto si fa DENTRO le isocrone gia' calcolate — strade vere, non raggio in
 * linea d'aria — e una sezione censuaria o un POI contano una volta sola per
 * percorso, anche quando piu' fermate li raggiungono entrambe.
 */
async function coperturaDeiPercorsi(percorsi: any[], logger: { info: (...a: any[]) => void }): Promise<void> {
  const conIso = percorsi.filter((p) => (p.isocrone ?? []).length > 0);
  if (conIso.length === 0) return;

  // il rettangolo di tutto, per non caricare il territorio intero
  let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
  for (const p of conIso) {
    for (const iso of p.isocrone) {
      const r = riquadroDi(iso.geom);
      if (!r) continue;
      X0 = Math.min(X0, r[0]); Y0 = Math.min(Y0, r[1]);
      X1 = Math.max(X1, r[2]); Y1 = Math.max(Y1, r[3]);
    }
  }
  if (!Number.isFinite(X0)) return;

  const sezioni = rows(await db.execute(sql`
    SELECT istat_code, centroid_lng AS lng, centroid_lat AS lat, population
      FROM census_sections
     WHERE centroid_lng BETWEEN ${X0} AND ${X1} AND centroid_lat BETWEEN ${Y0} AND ${Y1}
       AND population > 0
  `));
  const poi = rows(await db.execute(sql`
    SELECT name, category, lng, lat FROM points_of_interest
     WHERE lng BETWEEN ${X0} AND ${X1} AND lat BETWEEN ${Y0} AND ${Y1}
  `));
  logger.info(`copertura: ${sezioni.length} sezioni censuarie e ${poi.length} POI nell'area del piano`);

  for (const p of conIso) {
    const aree = (p.isocrone ?? []).map((iso: any) => ({ geom: iso.geom, bb: riquadroDi(iso.geom) }))
      .filter((a: any) => a.bb);
    const dentro = (lng: number, lat: number) => aree.some((a: any) =>
      lng >= a.bb[0] && lng <= a.bb[2] && lat >= a.bb[1] && lat <= a.bb[3]
      && pointInIsoGeometry(lng, lat, a.geom));

    let abitanti = 0, sezioniDentro = 0;
    for (const sz of sezioni) {
      if (dentro(Number(sz.lng), Number(sz.lat))) { abitanti += Number(sz.population) || 0; sezioniDentro++; }
    }
    const perCategoria = new Map<string, number>();
    let poiDentro = 0;
    for (const q of poi) {
      if (!dentro(Number(q.lng), Number(q.lat))) continue;
      poiDentro++;
      const c = String(q.category ?? "").trim() || "altro";
      perCategoria.set(c, (perCategoria.get(c) ?? 0) + 1);
    }
    p.copertura = {
      abitanti, sezioni: sezioniDentro, poi: poiDentro,
      categorie: [...perCategoria.entries()].map(([nome, n]) => ({ nome, n }))
                   .sort((a, b) => b.n - a.n || a.nome.localeCompare(b.nome)),
    };
  }
}


function uuidArray(ids: string[]) {
  return sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`;
}

async function runReportBuilder(dossier: unknown, logger: { info: (...a: any[]) => void }): Promise<{ html: string; summary: any }> {
  const esito = await eseguiPython({ script: "report_builder.py", argv: ["--json"], ingresso: dossier, timeoutMs: 30 * 60 * 1000 });
  if (esito.motivo === "avvio") throw new Error(`report_builder non avviabile: ${esito.erroreAvvio}`);
  if (esito.motivo !== "uscito" || esito.codice !== 0) {
    logger.info(`report_builder stderr: ${esito.stderrCoda.slice(-1500)}`);
    throw new Error(`report_builder terminato con codice ${esito.codice ?? esito.motivo}: ${esito.stderrCoda.slice(-400)}`);
  }
  const j = jsonDallUscita(esito);
  if (!j.ok) throw new Error(`report_builder: uscita non JSON (${j.errore})`);
  const out = j.valore;
  if (!out || typeof out.html !== "string") throw new Error("report_builder: uscita senza html");
  return { html: out.html, summary: out.summary ?? null };
}

function minOf(t: string | null | undefined): number | null {
  if (!t) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function fmtDate(v: any): string {
  try { return new Date(v).toISOString().slice(0, 16).replace("T", " "); } catch { return String(v ?? ""); }
}

/** KPI compatti di uno scenario (vetture + guida) per la campagna. */
function runKpi(result: any, config: any): any {
  const s = result?.summary ?? {};
  const v = result?.vcsp;
  const kpi: any = { vehicles: s.totalVehicles ?? null };
  if (v && Array.isArray(v.rounds) && v.rounds.length > 0) {
    const sel = result?.vcspSelectedRound ?? v.bestRound ?? null;
    const r = v.rounds.find((x: any) => x.round === sel) ?? v.rounds[v.rounds.length - 1];
    Object.assign(kpi, {
      vehicles: r.vehicles ?? kpi.vehicles, duties: r.duties ?? null, violations: r.bdsViolations ?? null,
      vehicleCostEur: r.vehicleCostEur ?? null, crewCostEur: r.crewCostEur ?? null, totalCostEur: r.totalCostEur ?? null,
      selectionScoreEur: r.selectionScoreEur ?? null, round: r.round ?? null, probe: !!r.probe,
      byType: v.crew?.summary?.byType ?? null,
    });
  } else {
    Object.assign(kpi, {
      vehicleCostEur: result?.costs?.vehicleTotalCost ?? null,
      totalCostEur: result?.costs?.totalDailyCost ?? null,
    });
  }
  if (config?.crewConfig?.weights) kpi.weights = config.crewConfig.weights;
  return kpi;
}

interface DossierExtra {
  title?: string; subtitle?: string; author?: string; company?: string;
  isTest?: boolean; testNote?: string;
  decisions?: { kind?: string; content?: string }[];
  plans?: { id?: any; at?: string; goal?: string; summary?: string; status?: string }[];
  /** Le linee di cui l'operatore vuole vedere le coincidenze (vuoto = tutte). */
  coincidenzeLinee?: string[];
  /** Il dossier serve a un CONFRONTO fra due piani: senza le analisi pesanti
   *  che il confronto non mostra (isocrone, territorio, coincidenze, passaggi
   *  delle corse), che due volte costerebbero minuti e chiamate esterne. */
  perConfronto?: boolean;
  logger?: { info: (...a: any[]) => void };
}

/** Costruisce il dossier di processo per uno scenario vetture (+ DSS). */
export async function buildProcessDossier(scenarioId: string, dssIdReq: string | null, extra: DossierExtra): Promise<any> {
  const scR = await db.execute(sql`
    SELECT id, name, date, feed_id, input, result, created_at, project_id, depots, config
      FROM service_program_scenarios WHERE id = ${scenarioId}::uuid
  `);
  const sc = rows(scR)[0];
  if (!sc) throw new Error("Scenario non trovato");
  const input = sc.input ?? {};
  const result = sc.result ?? {};
  const config = sc.config ?? {};

  // Turni guida collegati: quello richiesto o il più recente
  let dss: any = null;
  if (dssIdReq && UUID_RE.test(dssIdReq)) {
    dss = rows(await db.execute(sql`SELECT id, name, result, config, created_at FROM driver_shift_scenarios WHERE id = ${dssIdReq}::uuid AND service_program_scenario_id = ${scenarioId}::uuid`))[0] ?? null;
  }
  if (!dss) {
    dss = rows(await db.execute(sql`SELECT id, name, result, config, created_at FROM driver_shift_scenarios WHERE service_program_scenario_id = ${scenarioId}::uuid ORDER BY created_at DESC LIMIT 1`))[0] ?? null;
  }
  const crew = dss?.result ?? result?.vcsp?.crew ?? null;

  // Progetto di scheduling → progetto Planning Studio + UDP
  let sp: any = null, ps: any = null, vu: any = null, dayType: any = null;
  if (sc.project_id) {
    sp = rows(await db.execute(sql`SELECT id, name, planning_studio_project_id, validity_unit_id FROM scheduling_projects WHERE id = ${sc.project_id}::uuid`))[0] ?? null;
    if (sp?.planning_studio_project_id) {
      ps = rows(await db.execute(sql`SELECT id, name FROM ps_projects WHERE id = ${sp.planning_studio_project_id}::uuid`))[0] ?? null;
    }
    if (sp?.validity_unit_id) {
      vu = rows(await db.execute(sql`SELECT id, name, trip_count, day_count, representative_dates, day_type_id FROM ps_validity_units WHERE id = ${sp.validity_unit_id}::uuid`))[0] ?? null;
      if (vu?.day_type_id) {
        dayType = rows(await db.execute(sql`SELECT code, name FROM ps_day_types WHERE id = ${vu.day_type_id}::uuid`))[0] ?? null;
      }
    }
  }
  const psId: string | null = ps?.id ?? null;

  // Linee del giro
  const routeIds: string[] = Array.isArray(input.routes)
    ? input.routes.map((r: any) => String(r?.routeId ?? "")).filter((x: string) => UUID_RE.test(x)) : [];
  const routeStats: any[] = Array.isArray(result.routeStats) ? result.routeStats : [];
  const shifts: any[] = Array.isArray(result.shifts) ? result.shifts : [];

  // km e cadenza per linea dalle corse del risultato (stessa fonte dei turni)
  const perRoute = new Map<string, { name: string; trips: number; first: number | null; last: number | null; deps: number[]; vehicleType: string | null }>();
  for (const s of shifts) {
    for (const t of s.trips ?? []) {
      if (t.type !== "trip") continue;
      const key = String(t.routeId ?? t.routeName ?? "?");
      let e = perRoute.get(key);
      if (!e) { e = { name: String(t.routeName ?? key), trips: 0, first: null, last: null, deps: [], vehicleType: s.vehicleType ?? null }; perRoute.set(key, e); }
      e.trips += 1;
      const dep = Number(t.departureMin);
      if (Number.isFinite(dep)) {
        e.deps.push(dep);
        e.first = e.first == null ? dep : Math.min(e.first, dep);
        e.last = e.last == null ? dep : Math.max(e.last, dep);
      }
    }
  }
  const headwayOf = (deps: number[]): string | null => {
    if (deps.length < 3) return null;
    const d = [...deps].sort((a, b) => a - b);
    const gaps: number[] = [];
    for (let i = 1; i < d.length; i++) { const gp = d[i] - d[i - 1]; if (gp > 0 && gp <= 180) gaps.push(gp); }
    if (gaps.length === 0) return null;
    const cnt = new Map<number, number>();
    for (const gp of gaps) cnt.set(gp, (cnt.get(gp) ?? 0) + 1);
    const mode = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return `${mode}′`;
  };

  let psRoutes: any[] = [];
  let polylines: any[] = [];
  let stops: any[] = [];
  let flex: any[] = [];
  let stopsCount: number | null = null;
  const percorsi: any[] = [];
  let clusters: { name: string; stops: any[] }[] = [];
  if (psId) {
    const rr = rows(await db.execute(sql`
      SELECT id, short_name, long_name, color, attributes FROM ps_routes
       WHERE project_id = ${psId}::uuid ${routeIds.length > 0 ? sql`AND id = ANY(${uuidArray(routeIds)})` : sql``}
       ORDER BY sort_order, short_name
    `));
    psRoutes = rr;
    flex = rr.filter((r: any) => Number(r.attributes?.flexMin) > 0).map((r: any) => ({ line: r.short_name, flexMin: Number(r.attributes.flexMin) }));
    const routeSet = new Set(rr.map((r: any) => r.id));
    if (routeSet.size > 0) {
      const ids = [...routeSet];
      const vr = rows(await db.execute(sql`
        SELECT v.id, v.route_id, v.name, v.direction, v.is_default FROM ps_route_variants v
         WHERE v.project_id = ${psId}::uuid AND v.route_id = ANY(${uuidArray(ids)})
         ORDER BY v.route_id, v.direction ASC, v.is_default DESC, v.created_at ASC
      `));
      // una variante per direzione per linea (la predefinita), per un disegno leggibile
      const chosen: any[] = [];
      const seen = new Set<string>();
      for (const v of vr) { const k = `${v.route_id}|${v.direction}`; if (!seen.has(k)) { seen.add(k); chosen.push(v); } }
      const vids = chosen.map((v: any) => v.id);
      const shapes = new Map<string, any>();
      for (const s of rows(await db.execute(sql`SELECT variant_id, geometry FROM ps_shapes WHERE variant_id = ANY(${uuidArray(vids)})`))) shapes.set(s.variant_id, s.geometry);
      const vstops = rows(await db.execute(sql`
        SELECT vs.variant_id, vs.seq, s.id AS stop_id, s.name, s.lat, s.lon FROM ps_variant_stops vs
          JOIN ps_stops s ON s.id = vs.stop_id
         WHERE vs.variant_id = ANY(${uuidArray(vids)}) ORDER BY vs.variant_id, vs.seq
      `));
      const byV = new Map<string, any[]>();
      for (const s of vstops) { let a = byV.get(s.variant_id); if (!a) { a = []; byV.set(s.variant_id, a); } a.push(s); }
      const routeName = new Map(rr.map((r: any) => [r.id, r.short_name]));
      // Il colore con cui l'azienda pubblica la linea: le mappe devono usare
      // quello, non una tinta di comodo presa da una tavolozza.
      const routeColor = new Map(rr.map((r: any) => [r.id, normalizzaColore(r.color)]));
      const clusterNames: string[] = Array.isArray(crew?.clusters) ? crew.clusters.map((c: any) => String(c?.name ?? "").toUpperCase()).filter(Boolean) : [];
      const stopSeen = new Map<string, any>();
      for (const v of chosen) {
        const geom = shapes.get(v.id);
        let points: number[][] = [];
        if (geom && geom.type === "LineString" && Array.isArray(geom.coordinates)) {
          points = geom.coordinates.map((c: any) => [Number(c[1]), Number(c[0])]).filter((p: number[]) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
        } else if (geom && geom.type === "MultiLineString" && Array.isArray(geom.coordinates)) {
          points = geom.coordinates.flat().map((c: any) => [Number(c[1]), Number(c[0])]).filter((p: number[]) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
        }
        const vs = byV.get(v.id) ?? [];
        if (points.length < 2) points = vs.map((s: any) => [Number(s.lat), Number(s.lon)]).filter((p: number[]) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
        // Andata E ritorno: con la sola direzione 0 il disegno della rete mostrava
        // mezza rete, e i rami che esistono in un verso solo sparivano del tutto.
        if (points.length >= 2) polylines.push({ name: routeName.get(v.route_id) ?? v.name, points,
                                                 color: routeColor.get(v.route_id) ?? null,
                                                 direction: Number(v.direction ?? 0) });
        // Ogni singolo percorso, andata e ritorno: il disegno della rete tiene
        // una variante per linea per restare leggibile, ma la relazione deve
        // poter mostrare anche il tracciato di ciascuna variante da solo.
        if (points.length >= 2) {
          percorsi.push({
            line: routeName.get(v.route_id) ?? v.name,
            color: routeColor.get(v.route_id) ?? null,
            variant: v.name ?? null,
            direction: Number(v.direction ?? 0),
            isDefault: !!v.is_default,
            points,
            stops: vs.map((s: any) => ({ name: s.name, lat: Number(s.lat), lon: Number(s.lon) }))
                     .filter((x: any) => Number.isFinite(x.lat) && Number.isFinite(x.lon)),
          });
        }
        for (const s of vs) {
          if (!stopSeen.has(s.stop_id) && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lon))) {
            const up = String(s.name ?? "").toUpperCase();
            const node = clusterNames.some(cn => cn && (up === cn || up.startsWith(cn) || cn.startsWith(up)));
            stopSeen.set(s.stop_id, { name: s.name, lat: Number(s.lat), lon: Number(s.lon), node });
          }
        }
      }
      stops = [...stopSeen.values()];
      stopsCount = stops.length;
      // se lo stesso nodo compare più volte (fermate omonime), tienine uno solo come nodo
      const nodeNames = new Set<string>();
      for (const s of stops) { if (s.node) { if (nodeNames.has(s.name)) s.node = false; else nodeNames.add(s.name); } }

      // ── I nodi di interscambio che contano ──
      // La configurazione aziendale elenca i cluster di TUTTA la rete: su un
      // piano urbano di Ancona finivano in relazione anche Jesi, Osimo,
      // Chiaravalle e Castelferretti, che nessuna di queste linee tocca, e lo
      // stesso nodo compariva otto volte perché otto cluster portano quel nome.
      // Qui si tiene solo ciò che le linee del piano attraversano davvero, e i
      // cluster che raggruppano le stesse fermate diventano uno solo.
      const normalizza = (x: string) => String(x ?? "").toUpperCase()
        .replace(/[.'`]/g, "").replace(/\s+/g, " ").trim();
      const perFirma = new Map<string, { name: string; stops: any[] }>();
      for (const c of (Array.isArray(crew?.clusters) ? crew.clusters : [])) {
        const cn = normalizza(c?.name);
        if (!cn) continue;
        const mie = stops.filter((s: any) => {
          const sn = normalizza(s.name);
          return sn === cn || sn.startsWith(cn) || cn.startsWith(sn);
        });
        if (mie.length === 0) continue;   // nessuna fermata di queste linee: fuori perimetro
        const firma = mie.map((s: any) => s.name).sort().join("|");
        const gia = perFirma.get(firma);
        // a parità di fermate raggruppate tiene il nome più esteso, che è
        // quello scritto per intero ("Stazione F.S." batte "Stazione Fs")
        if (!gia || String(c.name).length > gia.name.length) {
          perFirma.set(firma, { name: String(c.name), stops: mie });
        }
      }
      clusters = [...perFirma.values()].sort((a, b) => b.stops.length - a.stops.length || a.name.localeCompare(b.name));
    }
  }
  // L'INCASSO: il corrispettivo €/km di ogni rete sui km in linea VERI (il
  // percorso di ogni corsa, non la stima durata × velocità del motore) e, dove
  // la rete li paga, sui km a vuoto. Un errore qui non costa la relazione: il
  // capitolo dei costi dice che l'incasso non è stato calcolato.
  let incasso: any = null;
  const kmPerCorsa = new Map<string, number>();
  try {
    await rileggiReti();
    const idCorse = [...new Set(shifts.flatMap((s: any) => (s?.trips ?? [])
      .filter((t: any) => t?.type === "trip").map((t: any) => String(t?.tripId ?? ""))))]
      .filter((x) => UUID_RE.test(x));
    if (psId && idCorse.length > 0) {
      const lunghezze = await lunghezzePercorsi(String(psId));
      const varianti = rows(await db.execute(sql`
        SELECT id, variant_id FROM ps_trips
         WHERE project_id = ${psId}::uuid AND id = ANY(${uuidArray(idCorse)})`));
      for (const r of varianti) {
        const m = lunghezze.get(String(r.variant_id));
        if (m && m > 0) kmPerCorsa.set(String(r.id), m / 1000);
      }
    }
    incasso = incassoDelPiano(shifts, (id) => kmPerCorsa.get(id) ?? null);
  } catch (e: any) {
    (extra.logger ?? { info: () => {} }).info(`incasso non calcolato: ${e?.message ?? e}`);
    incasso = { errore: `incasso non calcolato: ${e?.message ?? e}` };
  }
  // LE VETTURE DI OGGI: le metriche del calcolo restano quelle del motore anche
  // dopo un ritocco del programma; vetture, km a vuoto e (se il programma è
  // cambiato) costo si rifanno dai turni macchina salvati.
  let programma: any = null;
  try {
    programma = programmaVetture(result, shifts, (id) => kmPerCorsa.get(id) ?? null);
  } catch (e: any) {
    (extra.logger ?? { info: () => {} }).info(`vetture del programma non contate: ${e?.message ?? e}`);
  }

  // La copertura pedonale di ogni percorso: un errore qui non deve costare la
  // relazione, e senza provider il capitolo esce senza le aree.
  let isocroneCalcolate = 0;
  try {
    if (!extra.perConfronto) {
      isocroneCalcolate = await isocroneDeiPercorsi(percorsi, extra.logger ?? { info: () => {} });
      await coperturaDeiPercorsi(percorsi, extra.logger ?? { info: () => {} });
    }
  } catch (e: any) {
    (extra.logger ?? { info: () => {} }).info(`copertura pedonale non calcolata: ${e?.message ?? e}`);
  }
  // Le corse nello spazio e nel tempo, per il diagramma del capitolo 8.
  // I punti orari delle corse che finiscono nei fogli turno in allegato.
  const passaggi = extra.perConfronto ? {} : await passaggiDelleCorse(
    psId ? String(psId) : "",
    (crew?.driverShifts ?? []).flatMap((d: any) =>
      (d?.riprese ?? []).flatMap((r: any) => (r?.trips ?? []).map((t: any) => t?.tripId))),
    extra.logger ?? { info: () => {} });

  // Il territorio intorno alla rete: chi ci abita, come si muove, il traffico.
  let territorio: any = null;
  try {
    if (stops.length > 0 && !extra.perConfronto) {
      const lons = stops.map((x: any) => Number(x.lon)), lats = stops.map((x: any) => Number(x.lat));
      const m = 0.02;   // ~2 km di contorno, il territorio non finisce all'ultima fermata
      territorio = await contestoDelTerritorio(
        [Math.min(...lons) - m, Math.min(...lats) - m, Math.max(...lons) + m, Math.max(...lats) + m],
        extra.logger ?? { info: () => {} });
    }
  } catch (e: any) {
    (extra.logger ?? { info: () => {} }).info(`contesto del territorio non calcolato: ${e?.message ?? e}`);
  }
  // L'ORARIO-PERCORSO di ogni linea (capitolo 2): la corsa tipica del piano,
  // programmato contro i passaggi osservati nelle giornate dello stesso tipo
  // (lo stesso calcolo della pagina Tempi di percorrenza). Un errore qui non
  // costa la relazione: il capitolo esce senza i diagrammi e lo dice.
  let orarioPercorso: any = null;
  try {
    if (psId && !extra.perConfronto) {
      const corseDelPiano = shifts.flatMap((s: any) => (s?.trips ?? [])
        .filter((t: any) => t?.type === "trip").map((t: any) => String(t?.tripId ?? "")));
      const data = sc.date ? `${String(sc.date).slice(0, 4)}-${String(sc.date).slice(4, 6)}-${String(sc.date).slice(6, 8)}` : null;
      const tipo = dayType ? tipoPerGiornoTipo(`${dayType.code ?? ""} ${dayType.name ?? ""}`)
        : data && /^\d{4}-\d{2}-\d{2}$/.test(data) ? tipoDelGiorno(data) : "feriale";
      orarioPercorso = await orarioPercorsoDelPiano(String(psId), corseDelPiano, tipo, { feedId: await getLatestFeedId() });
    }
  } catch (e: any) {
    (extra.logger ?? { info: () => {} }).info(`orario-percorso non calcolato: ${e?.message ?? e}`);
    orarioPercorso = { errore: `orario-percorso non calcolato: ${e?.message ?? e}` };
  }
  const lines =(psRoutes.length > 0 ? psRoutes : [...perRoute.keys()].map(k => ({ id: k, short_name: perRoute.get(k)!.name, attributes: {} })))
    .map((r: any) => {
      const pr = perRoute.get(r.id) ?? [...perRoute.values()].find(e => e.name === r.short_name);
      const rs = routeStats.find((x: any) => x.routeId === r.id || x.routeName === r.short_name);
      return {
        name: r.short_name, routeId: r.id, longName: r.long_name ?? null,
        color: normalizzaColore(r.color),
        trips: pr?.trips ?? rs?.tripsCount ?? 0,
        firstDep: pr?.first != null ? `${String(Math.floor(pr.first / 60)).padStart(2, "0")}:${String(pr.first % 60).padStart(2, "0")}` : rs?.firstDeparture ?? null,
        lastDep: pr?.last != null ? `${String(Math.floor(pr.last / 60)).padStart(2, "0")}:${String(pr.last % 60).padStart(2, "0")}` : null,
        headway: pr ? headwayOf(pr.deps) : null,
        vehicleType: rs?.vehicleType ?? pr?.vehicleType ?? null,
        vehiclesNeeded: rs?.vehiclesNeeded ?? null,
        flexMin: Number(r.attributes?.flexMin) > 0 ? Number(r.attributes.flexMin) : null,
        km: null as number | null,
      };
    });
  // km per linea: la somma dei percorsi veri delle sue corse, gli stessi km
  // dell'incasso e del capitolo dei turni macchina. Prima era la media dei
  // tracciati di TUTTE le varianti della linea (anche quelle senza corse quel
  // giorno) per il numero di corse: 2.068 km contro i 2.384 del resto.
  const kmPerLinea = new Map<string, number>();
  for (const s of shifts) {
    for (const t of (s?.trips ?? [])) {
      if (t?.type !== "trip") continue;
      const km = kmPerCorsa.get(String(t?.tripId ?? ""));
      if (km == null) continue;
      const k = String(t?.routeName ?? "");
      kmPerLinea.set(k, (kmPerLinea.get(k) ?? 0) + km);
    }
  }
  for (const l of lines) {
    const km = kmPerLinea.get(String(l.name ?? ""));
    if (km != null && km > 0) l.km = Math.round(km * 10) / 10;
  }
  // dove i percorsi non ci sono: distanza media dei tracciati × corse
  if (psId && lines.some((l) => l.km == null)) {
    const kmR = rows(await db.execute(sql`
      SELECT v.route_id, AVG(COALESCE(sh.distance_m, 0))::float AS avg_m
        FROM ps_route_variants v LEFT JOIN ps_shapes sh ON sh.variant_id = v.id
       WHERE v.project_id = ${psId}::uuid GROUP BY v.route_id
    `));
    const avgM = new Map(kmR.map((x: any) => [x.route_id, Number(x.avg_m) || 0]));
    for (const l of lines) {
      if (l.km != null) continue;
      const m = avgM.get(l.routeId); if (m && l.trips) l.km = Math.round((m * l.trips) / 100) / 10;
    }
  }

  // Registro attività del progetto di pianificazione (con attribuzione)
  let timeline: any[] = [];
  const activityCounts: Record<string, number> = {};
  if (psId) {
    const ar = rows(await db.execute(sql`
      SELECT a.action, a.target_type, a.target_id, a.payload, a.at, u.full_name, u.email
        FROM ps_project_activity_log a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.project_id = ${psId}::uuid ORDER BY a.at ASC LIMIT 2000
    `));
    for (const a of ar) {
      activityCounts[a.action] = (activityCounts[a.action] ?? 0) + 1;
    }
    // Cronologia compatta: raggruppa le raffiche (stessa azione, stesso autore, entro 10 minuti)
    const grouped: any[] = [];
    for (const a of ar) {
      const prev = grouped[grouped.length - 1];
      const at = new Date(a.at).getTime();
      const who = a.full_name || a.email || "operatore";
      const via = a.payload?.via ?? null;
      if (prev && prev.action === a.action && prev.who === who && prev.via === via && at - prev._last <= 10 * 60 * 1000) {
        prev.count += 1; prev._last = at;
      } else {
        grouped.push({ at: fmtDate(a.at), action: a.action, who, via, count: 1, _last: at,
          detail: a.payload?.count != null ? `(${a.payload.count})` : "" });
      }
    }
    timeline = grouped.map(x => ({ at: x.at, action: x.action, who: x.who, via: x.via, detail: x.count > 1 ? `×${x.count} ${x.detail}`.trim() : x.detail }));
  }

  // Campagna: tutti gli scenari dello stesso progetto di scheduling
  let runs: any[] = [];
  if (sc.project_id) {
    const rr = rows(await db.execute(sql`
      SELECT id, name, created_at, config,
             jsonb_build_object(
               'summary', result->'summary', 'costs', result->'costs',
               'vcspSelectedRound', result->'vcspSelectedRound',
               'vcsp', CASE WHEN result ? 'vcsp' THEN jsonb_build_object(
                  'rounds', result->'vcsp'->'rounds', 'bestRound', result->'vcsp'->'bestRound',
                  'crew', jsonb_build_object('summary', result->'vcsp'->'crew'->'summary'),
                  'probe', jsonb_build_object('shiftedTrips', result->'vcsp'->'probe'->'shiftedTrips', 'accepted', jsonb_array_length(COALESCE(result->'vcsp'->'probe'->'accepted', '[]'::jsonb)))
               ) ELSE NULL END
             ) AS res
        FROM service_program_scenarios WHERE project_id = ${sc.project_id}::uuid ORDER BY created_at ASC
    `));
    runs = rr.map((r: any) => ({
      scenarioId: r.id, name: r.name, at: fmtDate(r.created_at), selected: r.id === scenarioId,
      kpi: runKpi(r.res, r.config), probe: r.res?.vcsp?.probe ?? null,
      params: { vcsp: r.config?.vcsp ?? null, weights: r.config?.crewConfig?.weights ?? null },
    }));
  }

  // Parametri e provenienza
  // I turni guida della relazione sono quelli del dss: le loro impostazioni
  // (pesi, vincoli, regole) vengono prima di quelle con cui girò lo scenario.
  const delDss = crewConfigDelDss(dss?.config);
  const crewConfig = delDss ?? config?.crewConfig ?? null;
  const metrics = crew?.metrics ?? {};
  const params = {
    vcsp: input?.vcsp ?? config?.vcsp ?? null,
    crewConfig,
    weights: crewConfig?.weights ?? null,
    weightFactors: metrics?.optimizerParams?.weightFactors ?? metrics?.weightFactors ?? null,
    shiftRules: crewConfig?.bds?.shiftRules ?? null,
    costRates: crewConfig?.costRates ?? null,
    vehicleCosts: config?.vehicleCosts ?? null,
    vspAdvanced: config?.vspAdvanced ?? null,
    companyCars: crew?.summary?.companyCarsCap ?? config?.companyCars ?? metrics?.companyCars ?? null,
    segmentation: metrics?.segmentation ?? null,
    provenance: {
      crewConfig: delDss ? "turni guida" : (config?.crewConfig ? "scenario" : "default del motore (non registrato nello scenario)"),
      vehicleCosts: config?.vehicleCosts ? "scenario" : "default del motore (non registrato nello scenario)",
    },
  };

  const serviceDate = sc.date ? `${String(sc.date).slice(0, 4)}-${String(sc.date).slice(4, 6)}-${String(sc.date).slice(6, 8)}` : null;

  // LA MAPPA DELLE COINCIDENZE sullo stesso feed e sulla stessa data del
  // piano: quali relazioni fra linee l'orario realizza davvero, quali si
  // manca per pochi minuti, e quali traslazioni le guadagnerebbero. È
  // l'analisi che viene PRIMA di ogni spostamento di corsa, e senza di lei
  // la relazione racconta il piano senza dire che servizio produce. Se non si
  // riesce a calcolarla il documento esce lo stesso, dichiarando il motivo.
  let coincidenze: any = null;
  if (extra.perConfronto) {
    coincidenze = null;
  } else if (sc.feed_id && sc.date) {
    try {
      coincidenze = await coincidenceMapFor(String(sc.feed_id), {
        date: serviceDate ?? "", psProjectId: ps?.id ? String(ps.id) : null,
      }, { info: () => {}, warn: () => {} });
      // Il feed con cui il giro ha lavorato può non esserci più (l'UDP si
      // rimaterializza dopo una modifica all'orario): zero corse non vuol dire
      // zero coincidenze. Si riprova col feed in vigore del progetto, e il
      // documento dice quale ha usato.
      if (!(Number(coincidenze?.corse) > 0) && ps?.id) {
        const vigore = await resolveProjectFeedForRead(String(ps.id));
        if (vigore.feedId && String(vigore.feedId) !== String(sc.feed_id)) {
          const altra = await coincidenceMapFor(String(vigore.feedId), {
            date: serviceDate ?? "", psProjectId: String(ps.id),
          }, { info: () => {}, warn: () => {} });
          if (Number(altra?.corse) > 0) coincidenze = { ...altra, feedInVigore: true };
        }
      }
    } catch (e: any) {
      coincidenze = { errore: `mappa non calcolata: ${e?.message ?? e}` };
    }
  } else {
    coincidenze = { errore: "lo scenario non porta il feed o la data: mappa non calcolabile" };
  }

  // La scelta dell'operatore viaggia col dossier, ma NON taglia il dato: la
  // mappa delle coincidenze resta intera in archivio, si restringe il documento.
  const lineeScelte = (extra.coincidenzeLinee ?? [])
    .map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 60);
  if (lineeScelte.length > 0 && coincidenze && typeof coincidenze === "object") {
    (coincidenze as any).lineeScelte = lineeScelte;
  }

  return {
    meta: {
      title: extra.title ?? null, subtitle: extra.subtitle ?? null, author: extra.author ?? null, company: extra.company ?? null,
      generatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
      projectName: ps?.name ?? sp?.name ?? null, schedulingProjectName: sp?.name ?? null,
      udpName: vu?.name ?? null, udpTrips: vu?.trip_count ?? null, udpDays: vu?.day_count ?? null,
      serviceDate, dayType: dayType ? `${dayType.name} (${dayType.code})` : null,
      scenarioName: sc.name, scenarioId: sc.id, scenarioCreatedAt: fmtDate(sc.created_at),
      dssName: dss?.name ?? null, dssId: dss?.id ?? null,
      isTest: !!extra.isTest, testNote: extra.testNote ?? null,
      source: input?.source ?? null, mode: input?.mode ?? result?.solver ?? null,
    },
    network: { lines, stopsCount, nodes: clusters.map((c) => c.name), clusters, polylines, percorsi, stops,
               coperturaPedonale: { minuti: ISOCRONA_MINUTI, fermateCoperte: isocroneCalcolate,
                                    tetto: ISOCRONE_NUOVE_MAX, disponibile: hasIsochroneProvider() } },
    planning: {
      timeline, activityCounts,
      decisions: Array.isArray(extra.decisions) ? extra.decisions : [],
      plans: Array.isArray(extra.plans) ? extra.plans : [],
      validities: vu ? [{ name: vu.name, trips: vu.trip_count, dayTypes: dayType ? [dayType.name] : [] , days: vu.day_count }] : [],
      flex,
    },
    runs,
    final: {
      vsp: { metrics: result?.solverMetrics ?? null, summary: result?.summary ?? null, costs: result?.costs ?? null,
             costBreakdown: result?.costBreakdown ?? null, vehicleShifts: shifts, advisories: result?.advisories ?? [], programma },
      crew: crew ? { summary: crew.summary ?? null, metrics: crew.metrics ?? null, driverShifts: crew.driverShifts ?? [], handovers: crew.handovers ?? [], clusters: crew.clusters ?? [], passaggi } : null,
      vcsp: result?.vcsp ? { rounds: result.vcsp.rounds ?? [], bestRound: result.vcsp.bestRound ?? null, selectedRound: result?.vcspSelectedRound ?? null,
                             probe: result.vcsp.probe ?? null, feedback: result.vcsp.feedback ?? null,
                             // Le manopole con cui il ciclo ha davvero girato (passo, ancora,
                             // seme, pazienza, controllo): senza queste il capitolo 7 racconta
                             // che cosa e' successo ma non con quali regole d'ingaggio.
                             ciclo: result.vcsp.ciclo ?? null } : null,
      params,
    },
    costs: { unit: [], notes: [] },
    incasso,
    // Le analisi che accompagnano il piano ma non nascono dai solver.
    analisi: { coincidenze, territorio, orarioPercorso },
  };
}

function isAdmin(req: Request): boolean { return req.user?.role === "admin"; }

async function canReadReport(req: Request, row: any): Promise<boolean> {
  if (!req.user) return false;
  if (isAdmin(req) || (row.owner_user_id && row.owner_user_id === req.user.id)) return true;
  if (row.scenario_id) {
    const acc = await getVehicleScenarioAccess(row.scenario_id, req.user.id, false);
    return !!acc;
  }
  return false;
}

/** POST /api/service-program/scenarios/:id/report — genera (e salva) la relazione */
router.post("/service-program/scenarios/:id/report", async (req: Request, res: Response) => {
  try {
    const acc = await requireVehicleScenarioRead(req, res, String(req.params.id));
    if (!acc) return;
    const b = (req.body ?? {}) as Record<string, any>;
    const extra: DossierExtra = {
      title: typeof b.title === "string" ? b.title.slice(0, 200) : undefined,
      subtitle: typeof b.subtitle === "string" ? b.subtitle.slice(0, 300) : undefined,
      author: typeof b.author === "string" ? b.author.slice(0, 120) : (req.user?.fullName ?? req.user?.email ?? undefined),
      company: typeof b.company === "string" ? b.company.slice(0, 120) : undefined,
      isTest: !!b.isTest, testNote: typeof b.testNote === "string" ? b.testNote.slice(0, 500) : undefined,
      decisions: Array.isArray(b.decisions) ? b.decisions.slice(0, 100) : undefined,
      plans: Array.isArray(b.plans) ? b.plans.slice(0, 100) : undefined,
      coincidenzeLinee: Array.isArray(b.coincidenzeLinee)
        ? b.coincidenzeLinee.map((x: unknown) => String(x ?? "").slice(0, 40)) : undefined,
      logger: req.log,
    };
    const dossier = await buildProcessDossier(String(req.params.id), typeof b.dssId === "string" ? b.dssId : null, extra);
    const built = await runReportBuilder(dossier, req.log);
    // Il titolo salvato è quello stampato sulla relazione (progetto e giorno di
    // servizio, «Rete festiva · domenica 29 novembre 2026»): lo decide il
    // Python (report_ufficiale.titolo_completo) e arriva nel summary. Il nome
    // dell'UdP no: porta il «(340 corse)» di quando è stata creata.
    const titoloStampato = typeof built.summary?.title === "string" ? built.summary.title.trim().slice(0, 200) : "";
    const title = dossier.meta.title || titoloStampato
      || `Relazione · ${dossier.meta.projectName ?? dossier.meta.scenarioName ?? ""}`.trim();
    if (b.persist === false) {
      res.json({ title, summary: built.summary, html: built.html, dossier: b.includeDossier ? dossier : undefined });
      return;
    }
    const ins = rows(await db.execute(sql`
      INSERT INTO process_reports (scenario_id, dss_id, project_id, ps_project_id, owner_user_id, title, is_test, summary, dossier, html)
      VALUES (${String(req.params.id)}::uuid, ${dossier.meta.dssId ?? null}::uuid, ${acc.projectId ?? null}::uuid,
              ${(dossier.meta as any).psProjectId ?? null}::uuid, ${req.user!.id}::uuid, ${title}, ${!!extra.isTest},
              ${JSON.stringify(built.summary ?? {})}::jsonb, ${JSON.stringify(dossier)}::jsonb, ${built.html})
      RETURNING id, created_at
    `));
    const id = ins[0]?.id;
    res.json({ reportId: id, title, createdAt: ins[0]?.created_at, path: `/fucina/relazioni/${id}`, htmlPath: `/api/service-program/reports/${id}/html`, pdfPath: `/api/service-program/reports/${id}/pdf`,
               summary: built.summary, sizeChars: built.html.length });
  } catch (err: any) {
    req.log.error(err, "process report generation failed");
    res.status(500).json({ error: err?.message ?? "errore generazione relazione" });
  }
});

/**
 * GET /api/service-program/scenarios/:id/comparabili — i piani con cui
 * confrontare questo: gli scenari di turni macchina dello stesso progetto di
 * scheduling che l'utente può aprire, ciascuno coi suoi turni guida salvati.
 */
router.get("/service-program/scenarios/:id/comparabili", async (req: Request, res: Response) => {
  try {
    const acc = await requireVehicleScenarioRead(req, res, String(req.params.id));
    if (!acc) return;
    const sc = rows(await db.execute(sql`SELECT id, project_id FROM service_program_scenarios WHERE id = ${String(req.params.id)}::uuid`))[0];
    const scenari = rows(await db.execute(sql`
      SELECT s.id, s.name, s.date, s.created_at FROM service_program_scenarios s
       WHERE ${sc?.project_id ? sql`s.project_id = ${sc.project_id}::uuid` : sql`s.id = ${String(req.params.id)}::uuid`}
         AND ${vehicleScenariosAccessibleWhere(req.user!.id, isAdmin(req))}
       ORDER BY s.created_at DESC LIMIT 50`));
    const ids = scenari.map((x: any) => String(x.id));
    const turni = ids.length === 0 ? [] : rows(await db.execute(sql`
      SELECT id, name, created_at, service_program_scenario_id,
             (result->'summary'->>'totalDriverShifts')::int AS turni
        FROM driver_shift_scenarios WHERE service_program_scenario_id = ANY(${uuidArray(ids)})
       ORDER BY created_at DESC`));
    res.json({ scenari: scenari.map((x: any) => ({
      id: x.id, name: x.name, date: x.date, createdAt: x.created_at,
      turniGuida: turni.filter((t: any) => String(t.service_program_scenario_id) === String(x.id))
        .map((t: any) => ({ id: t.id, name: t.name, createdAt: t.created_at, turni: t.turni ?? null })),
    })) });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "errore" });
  }
});

/**
 * POST /api/service-program/reports/compare — la relazione di CONFRONTO fra
 * due piani (turni macchina + turni guida), anche dello stesso scenario di
 * turni macchina. Corpo: { a: {scenarioId, dssId}, b: {scenarioId, dssId}, title? }.
 * Si salva fra le relazioni, sullo scenario del piano A.
 */
router.post("/service-program/reports/compare", async (req: Request, res: Response) => {
  try {
    const b = (req.body ?? {}) as Record<string, any>;
    const parte = (x: any) => ({
      scenarioId: String(x?.scenarioId ?? ""),
      dssId: typeof x?.dssId === "string" && UUID_RE.test(x.dssId) ? x.dssId : null,
    });
    const A = parte(b.a), B = parte(b.b);
    if (!UUID_RE.test(A.scenarioId) || !UUID_RE.test(B.scenarioId)) {
      res.status(400).json({ error: "servono due piani: a e b, ciascuno con scenarioId (e dssId dei turni guida)" }); return;
    }
    if (A.scenarioId === B.scenarioId && A.dssId === B.dssId) {
      res.status(400).json({ error: "i due piani sono lo stesso: scegli un altro turno guida o un altro scenario" }); return;
    }
    const accA = await requireVehicleScenarioRead(req, res, A.scenarioId);
    if (!accA) return;
    const accB = await requireVehicleScenarioRead(req, res, B.scenarioId);
    if (!accB) return;
    const extra: DossierExtra = { perConfronto: true, logger: req.log };
    const da = await buildProcessDossier(A.scenarioId, A.dssId, extra);
    const dbb = await buildProcessDossier(B.scenarioId, B.dssId, extra);
    // un turno guida chiesto che non è di quello scenario non si sostituisce in silenzio
    for (const [chiesto, dos] of [[A.dssId, da], [B.dssId, dbb]] as const) {
      if (chiesto && dos?.meta?.dssId !== chiesto) {
        res.status(400).json({ error: "il turno guida indicato non appartiene a quello scenario di turni macchina" }); return;
      }
    }
    const titolo = typeof b.title === "string" && b.title.trim() ? b.title.slice(0, 200)
      : `Confronto · ${da.meta?.dssName ?? da.meta?.scenarioName ?? "A"} / ${dbb.meta?.dssName ?? dbb.meta?.scenarioName ?? "B"}`;
    const dossier = {
      meta: { title: titolo, generatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
              author: req.user?.fullName ?? req.user?.email ?? null, company: typeof b.company === "string" ? b.company.slice(0, 120) : null },
      confronto: { a: da, b: dbb },
    };
    const built = await runReportBuilder(dossier, req.log);
    const ins = rows(await db.execute(sql`
      INSERT INTO process_reports (scenario_id, dss_id, project_id, ps_project_id, owner_user_id, title, is_test, summary, dossier, html)
      VALUES (${A.scenarioId}::uuid, ${da.meta?.dssId ?? null}::uuid, ${accA.projectId ?? null}::uuid,
              ${null}::uuid, ${req.user!.id}::uuid, ${titolo}, ${false},
              ${JSON.stringify(built.summary ?? {})}::jsonb, ${JSON.stringify(dossier)}::jsonb, ${built.html})
      RETURNING id, created_at
    `));
    const id = ins[0]?.id;
    res.json({ reportId: id, title: titolo, createdAt: ins[0]?.created_at, path: `/fucina/relazioni/${id}`,
               htmlPath: `/api/service-program/reports/${id}/html`, pdfPath: `/api/service-program/reports/${id}/pdf`, summary: built.summary, sizeChars: built.html.length });
  } catch (err: any) {
    req.log.error(err, "compare report generation failed");
    res.status(500).json({ error: err?.message ?? "errore generazione confronto" });
  }
});

/** GET /api/service-program/reports — elenco relazioni accessibili */
router.get("/service-program/reports", async (req: Request, res: Response) => {
  try {
    if (!req.user) { res.status(401).json({ error: "Non autenticato" }); return; }
    const scenarioId = typeof req.query.scenarioId === "string" && UUID_RE.test(req.query.scenarioId) ? req.query.scenarioId : null;
    const projectId = typeof req.query.projectId === "string" && UUID_RE.test(req.query.projectId) ? req.query.projectId : null;
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "30"), 10) || 30));
    const accessible = sql`(r.owner_user_id = ${req.user.id}::uuid OR ${isAdmin(req) ? sql`TRUE` : sql`FALSE`}
      OR EXISTS (SELECT 1 FROM service_program_scenarios s WHERE s.id = r.scenario_id AND ${vehicleScenariosAccessibleWhere(req.user.id, isAdmin(req))}))`;
    const rr = rows(await db.execute(sql`
      SELECT r.id, r.scenario_id, r.dss_id, r.project_id, r.title, r.is_test, r.summary, r.created_at, length(r.html) AS size_chars
        FROM process_reports r
       WHERE ${accessible}
         ${scenarioId ? sql`AND r.scenario_id = ${scenarioId}::uuid` : sql``}
         ${projectId ? sql`AND r.project_id = ${projectId}::uuid` : sql``}
       ORDER BY r.created_at DESC LIMIT ${limit}
    `));
    res.json({ total: rr.length, reports: rr.map((r: any) => ({ id: r.id, scenarioId: r.scenario_id, dssId: r.dss_id, projectId: r.project_id, title: r.title, isTest: r.is_test,
      summary: r.summary, createdAt: r.created_at, sizeChars: Number(r.size_chars), path: `/fucina/relazioni/${r.id}` })) });
  } catch (err: any) {
    res.status(500).json({ error: err?.message });
  }
});

/** GET /api/service-program/reports/:id — metadati + dossier */
router.get("/service-program/reports/:id", async (req: Request, res: Response) => {
  try {
    if (!UUID_RE.test(String(req.params.id))) { res.status(400).json({ error: "id non valido" }); return; }
    const row = rows(await db.execute(sql`SELECT id, scenario_id, dss_id, project_id, owner_user_id, title, is_test, summary, dossier, created_at FROM process_reports WHERE id = ${String(req.params.id)}::uuid`))[0];
    if (!row || !(await canReadReport(req, row))) { res.status(404).json({ error: "Relazione non trovata o non accessibile" }); return; }
    const withDossier = String(req.query.dossier ?? "") === "1";
    res.json({ id: row.id, scenarioId: row.scenario_id, dssId: row.dss_id, projectId: row.project_id, title: row.title, isTest: row.is_test,
               summary: row.summary, createdAt: row.created_at, path: `/fucina/relazioni/${row.id}`, ...(withDossier ? { dossier: row.dossier } : { meta: row.dossier?.meta ?? null }) });
  } catch (err: any) {
    res.status(500).json({ error: err?.message });
  }
});

/** GET /api/service-program/reports/:id/html — il documento */
router.get("/service-program/reports/:id/html", async (req: Request, res: Response) => {
  try {
    if (!UUID_RE.test(String(req.params.id))) { res.status(400).send("id non valido"); return; }
    const row = rows(await db.execute(sql`SELECT id, scenario_id, owner_user_id, title, html FROM process_reports WHERE id = ${String(req.params.id)}::uuid`))[0];
    if (!row || !(await canReadReport(req, row))) { res.status(404).send("Relazione non trovata o non accessibile"); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="relazione-${row.id.slice(0, 8)}.html"`);
    res.send(row.html);
  } catch (err: any) {
    res.status(500).send(err?.message ?? "errore");
  }
});

// ── Il PDF fatto dal server ────────────────────────────────────────────────
// Lo stampa scripts/report_pdf.py con Chromium (Playwright), in un processo suo
// per ogni richiesta, come ogni calcolo (lavori/python.ts): separato dall'API
// e dai processi del CP-SAT, con l'ambiente ristretto e un timeout. Chromium
// usa qualche centinaio di MB: al massimo PDF_INSIEME stampe alla volta, le
// altre richieste ricevono 429 e riprovano. Senza Chromium nell'immagine lo
// script esce con 3 e qui si risponde 503: l'app stampa dal browser.
const PDF_INSIEME = 2;
const PDF_TIMEOUT_MS = 60_000;
let pdfInCorso = 0;

/** GET /api/service-program/reports/:id/pdf — il documento in PDF A4 */
router.get("/service-program/reports/:id/pdf", async (req: Request, res: Response) => {
  if (!UUID_RE.test(String(req.params.id))) { res.status(400).json({ error: "id non valido" }); return; }
  if (pdfInCorso >= PDF_INSIEME) {
    res.setHeader("Retry-After", "10");
    res.status(429).json({ error: "Il server sta già preparando altri PDF: riprova fra qualche secondo." });
    return;
  }
  pdfInCorso++;
  try {
    const row = rows(await db.execute(sql`SELECT id, scenario_id, owner_user_id, title, html FROM process_reports WHERE id = ${String(req.params.id)}::uuid`))[0];
    if (!row || !(await canReadReport(req, row))) { res.status(404).json({ error: "Relazione non trovata o non accessibile" }); return; }
    const esito = await eseguiPython({ script: "report_pdf.py", ingresso: { html: row.html }, timeoutMs: PDF_TIMEOUT_MS });
    const j = jsonDallUscita(esito);
    if (esito.motivo === "uscito" && esito.codice === 3) {
      res.status(503).json({ error: "Il PDF dal server non è disponibile su questa installazione: stampa dal browser.", codice: "chromium_assente" });
      return;
    }
    if (esito.motivo !== "uscito" || esito.codice !== 0 || !j.ok || typeof j.valore?.pdf !== "string") {
      req.log.error({ motivo: descriviUscita(esito), errore: j.ok ? j.valore?.error : j.errore, stderr: esito.stderrCoda?.slice(-400) }, "PDF della relazione non riuscito");
      res.status(500).json({ error: "Il PDF non è riuscito: stampa dal browser." });
      return;
    }
    const pdf = Buffer.from(j.valore.pdf, "base64");
    req.log.info({ ms: j.valore.ms, kb: Math.round(pdf.length / 1024), bloccate: (j.valore.bloccate ?? []).length }, "relazione in PDF");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${nomeFilePdf(row.title, row.id)}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(pdf);
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "errore" });
  } finally {
    pdfInCorso--;
  }
});

/** DELETE /api/service-program/reports/:id */
router.delete("/service-program/reports/:id", async (req: Request, res: Response) => {
  try {
    if (!UUID_RE.test(String(req.params.id)) || !req.user) { res.status(400).json({ error: "id non valido" }); return; }
    const row = rows(await db.execute(sql`SELECT id, owner_user_id FROM process_reports WHERE id = ${String(req.params.id)}::uuid`))[0];
    if (!row) { res.status(404).json({ error: "Relazione non trovata" }); return; }
    if (!isAdmin(req) && row.owner_user_id !== req.user.id) { res.status(403).json({ error: "Solo chi l'ha generata (o un admin) può eliminarla" }); return; }
    await db.execute(sql`DELETE FROM process_reports WHERE id = ${String(req.params.id)}::uuid`);
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message });
  }
});

export default router;
