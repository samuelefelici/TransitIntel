/**
 * CONFRONTO PROGETTI — "Planner Legacy".
 *
 * Confronta DUE progetti Planning Studio su ogni aspetto, per aiutare i capi a
 * capire quale scenario di servizio è migliore. Tutte le metriche sono
 * PROJECT-AWARE: ogni progetto è analizzato sul proprio feed materializzato
 * (`ps_projects.materialized_feed_id`), così due progetti diversi danno numeri
 * diversi anche sulle dimensioni che altrove sono globali (traffico, territorio,
 * coincidenza, intermodale).
 *
 *   GET /api/planning/compare?a=<psId>&b=<psId>
 *     → { a: ProjectMetrics, b: ProjectMetrics, generatedAt }
 *
 * PIANIFICAZIONE (feed-scoped):
 *   • rete: linee, corse, fermate, km di rete sviluppati
 *   • territorio & domanda: popolazione coperta (≤400 m da una fermata), comuni
 *   • traffico & rete: esposizione media al traffico delle fermate
 *   • zone di coincidenza + intermodale: nodi intermodali serviti, popolazione
 *     con accesso intermodale, fermate di interscambio (≥2 linee)
 * SCHEDULING (nativo, dagli scenari OPERATIVI del progetto):
 *   • turni macchina: veicoli, ore di servizio, km a vuoto, ratio deadhead, costo
 *   • turni guida: turni, ore lavoro/nastro, cambi vettura, % spezzati
 *   • UDP complete / con problemi, corse scoperte
 */
import type { Request, Response } from "express";
import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { haversineKm } from "./geo-utils";
import { hubDeiNodi } from "./nodi-scambio-store";
import { erroreLeggibile } from "../middlewares/errori-interni";
import { metricheDelPiano, leggiPiano } from "./confronto-piani";
import { lunghezzePercorsi } from "./km-programmati";
import { rileggiReti } from "./reti-lettura";

const router: IRouter = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;

/* ─── soglie ─── */
const COVERAGE_RADIUS_KM = 0.4;      // fermata "copre" popolazione entro 400 m
const HUB_STOP_RADIUS_KM = 0.3;      // fermata "serve" un nodo intermodale entro 300 m
const HUB_POP_RADIUS_KM = 0.8;       // popolazione con accesso intermodale entro 800 m dal nodo servito
const TRAFFIC_NEAR_KM = 0.3;         // segmento traffico "vicino" a una fermata entro 300 m
const CONGESTION_HI = 0.3;           // congestione ≥ 0.3 = fermata in area trafficata

function getUserId(req: Request): string | null {
  return (req as any).user?.id ?? (req as any).session?.userId ?? null;
}

interface CompareProject {
  id: string;
  name: string;
  feedId: string | null;
  materializedAt: string | null;
}

async function loadComparableProject(psId: string, userId: string): Promise<CompareProject | null> {
  const r = await db.execute(sql`
    SELECT p.id, p.name,
           p.materialized_feed_id AS feed_id,
           to_char(p.materialized_at, 'YYYY-MM-DD"T"HH24:MI:SSZ') AS materialized_at
      FROM ps_projects p
      LEFT JOIN ps_project_members pm ON pm.project_id = p.id AND pm.user_id = ${userId}::uuid
     WHERE p.id = ${psId}::uuid
       AND (p.owner_user_id = ${userId}::uuid OR pm.user_id IS NOT NULL)
     LIMIT 1`);
  const row = (r as any).rows?.[0];
  if (!row) return null;
  return { id: row.id, name: row.name, feedId: row.feed_id ?? null, materializedAt: row.materialized_at ?? null };
}

/* ─── griglia spaziale per join di prossimità O(n+m) ─── */
type Pt = { lat: number; lng: number; [k: string]: any };
class Grid {
  private cell: number;
  private map = new Map<string, Pt[]>();
  constructor(cellDeg: number) { this.cell = cellDeg; }
  private key(lat: number, lng: number) { return `${Math.floor(lat / this.cell)}:${Math.floor(lng / this.cell)}`; }
  add(p: Pt) {
    const k = this.key(p.lat, p.lng);
    const arr = this.map.get(k); if (arr) arr.push(p); else this.map.set(k, [p]);
  }
  /** punti nelle 9 celle attorno a (lat,lng) */
  near(lat: number, lng: number): Pt[] {
    const ci = Math.floor(lat / this.cell), cj = Math.floor(lng / this.cell);
    const out: Pt[] = [];
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const arr = this.map.get(`${ci + di}:${cj + dj}`);
      if (arr) out.push(...arr);
    }
    return out;
  }
}
/** true se esiste un punto della griglia entro radiusKm da (lat,lng) */
function hasWithin(grid: Grid, lat: number, lng: number, radiusKm: number): boolean {
  for (const p of grid.near(lat, lng)) if (haversineKm(lat, lng, p.lat, p.lng) <= radiusKm) return true;
  return false;
}
/** punto più vicino entro radiusKm (o null) */
function nearestWithin(grid: Grid, lat: number, lng: number, radiusKm: number): Pt | null {
  let best: Pt | null = null, bestD = radiusKm;
  for (const p of grid.near(lat, lng)) {
    const d = haversineKm(lat, lng, p.lat, p.lng);
    if (d <= bestD) { bestD = d; best = p; }
  }
  return best;
}

/* ════════════════════════ PIANIFICAZIONE (feed-scoped) ════════════════════════ */

interface PlanningMetrics {
  routes: number; trips: number; stops: number; networkKm: number;
  population: number; coveredPopulation: number; coveragePct: number;
  comuniServed: number;
  trafficStopsMeasured: number; avgCongestion: number; stopsInCongestionPct: number;
  intermodalHubsServed: number; intermodalHubsTotal: number;
  populationIntermodalAccess: number; interchangeStops: number;
}

const EMPTY_PLANNING: PlanningMetrics = {
  routes: 0, trips: 0, stops: 0, networkKm: 0,
  population: 0, coveredPopulation: 0, coveragePct: 0, comuniServed: 0,
  trafficStopsMeasured: 0, avgCongestion: 0, stopsInCongestionPct: 0,
  /* i nodi di scambio dell'azienda: li conta chi costruisce le metriche */
  intermodalHubsServed: 0, intermodalHubsTotal: 0,
  populationIntermodalAccess: 0, interchangeStops: 0,
};

/** La rete da misurare: conteggi, fermate (coordinate), km sviluppati, fermate di interscambio. */
interface BaseRete { routes: number; trips: number; stops: Pt[]; networkKm: number; interchangeStops: number }

/** Il territorio, letto una volta per richiesta: sezioni di censimento, traffico, nodi di scambio. */
interface Territorio {
  census: Array<{ istat: string; lat: number; lng: number; pop: number }>;
  segGrid: Grid;
  nodi: Array<{ lat: number; lng: number }>;
}

async function caricaTerritorio(): Promise<Territorio> {
  const censusR = await db.execute(sql`
    SELECT istat_code, centroid_lat AS lat, centroid_lng AS lng, population
      FROM census_sections WHERE population > 0`);
  const census = ((censusR as any).rows ?? [])
    .filter((r: any) => Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lng)))
    .map((r: any) => ({ istat: String(r.istat_code ?? ""), lat: Number(r.lat), lng: Number(r.lng), pop: Number(r.population) || 0 }));
  /* traffico: l'ultimo snapshot per segmento */
  const trafficR = await db.execute(sql`
    SELECT DISTINCT ON (segment_id) segment_id, lat, lng, congestion_level
      FROM traffic_snapshots
     ORDER BY segment_id, captured_at DESC`);
  const segGrid = new Grid(0.01);
  for (const r of ((trafficR as any).rows ?? [])) {
    const lat = Number(r.lat), lng = Number(r.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) segGrid.add({ lat, lng, cong: Number(r.congestion_level) || 0 });
  }
  const nodi = (await hubDeiNodi()).map((h: any) => ({ lat: Number(h.lat), lng: Number(h.lng) }));
  return { census, segGrid, nodi };
}

/** Le metriche di pianificazione di una rete: territorio, traffico, intermodalità. */
function metricheDellaRete(b: BaseRete, t: Territorio): PlanningMetrics {
  const m: PlanningMetrics = { ...EMPTY_PLANNING };
  m.routes = b.routes;
  m.trips = b.trips;
  m.stops = b.stops.length;
  m.networkKm = Math.round(b.networkKm * 10) / 10;
  m.interchangeStops = b.interchangeStops;
  const stopGrid = new Grid(0.01); // ~1.1 km celle
  for (const s of b.stops) stopGrid.add(s);

  /* territorio & domanda: popolazione coperta + comuni serviti */
  let totalPop = 0, coveredPop = 0;
  const comuniServed = new Set<string>();
  for (const s of t.census) {
    totalPop += s.pop;
    if (b.stops.length && hasWithin(stopGrid, s.lat, s.lng, COVERAGE_RADIUS_KM)) {
      coveredPop += s.pop;
      if (s.istat) comuniServed.add(s.istat.slice(0, 6)); // primi 6 char ≈ codice comune ISTAT
    }
  }
  m.population = totalPop;
  m.coveredPopulation = coveredPop;
  m.coveragePct = totalPop > 0 ? Math.round((coveredPop / totalPop) * 1000) / 10 : 0;
  m.comuniServed = comuniServed.size;

  /* traffico & rete: esposizione media al traffico delle fermate */
  let measured = 0, congSum = 0, congHi = 0;
  for (const s of b.stops) {
    const seg = nearestWithin(t.segGrid, s.lat, s.lng, TRAFFIC_NEAR_KM);
    if (seg) { measured++; congSum += seg.cong as number; if ((seg.cong as number) >= CONGESTION_HI) congHi++; }
  }
  m.trafficStopsMeasured = measured;
  m.avgCongestion = measured > 0 ? Math.round((congSum / measured) * 1000) / 1000 : 0;
  m.stopsInCongestionPct = measured > 0 ? Math.round((congHi / measured) * 1000) / 10 : 0;

  /* intermodale: nodi serviti e popolazione entro HUB_POP_RADIUS_KM da un nodo servito */
  m.intermodalHubsTotal = t.nodi.length;
  const servedHubs: Pt[] = [];
  for (const hub of t.nodi) {
    if (b.stops.length && hasWithin(stopGrid, hub.lat, hub.lng, HUB_STOP_RADIUS_KM)) servedHubs.push({ lat: hub.lat, lng: hub.lng });
  }
  m.intermodalHubsServed = servedHubs.length;
  if (servedHubs.length > 0) {
    const hubGrid = new Grid(0.01);
    for (const h of servedHubs) hubGrid.add(h);
    let popIntermodal = 0;
    for (const s of t.census) if (hasWithin(hubGrid, s.lat, s.lng, HUB_POP_RADIUS_KM)) popIntermodal += s.pop;
    m.populationIntermodalAccess = popIntermodal;
  }
  return m;
}

/** La rete di un feed GTFS materializzato (confronto fra progetti). */
async function computePlanning(feedId: string, territorio?: Territorio): Promise<PlanningMetrics> {
  const cnt = await db.execute(sql`
    SELECT
      (SELECT COUNT(*) FROM gtfs_routes WHERE feed_id = ${feedId}::uuid)::int AS routes,
      (SELECT COUNT(*) FROM gtfs_trips  WHERE feed_id = ${feedId}::uuid)::int AS trips`);
  const c = (cnt as any).rows?.[0] ?? {};
  /* km di rete: somma lunghezze delle shape (una volta per shape) */
  const shapesR = await db.execute(sql`
    SELECT geojson FROM gtfs_shapes WHERE feed_id = ${feedId}::uuid`);
  let networkKm = 0;
  for (const row of ((shapesR as any).rows ?? [])) {
    const g = row.geojson;
    const coords: number[][] | null =
      g?.type === "LineString" && Array.isArray(g.coordinates) ? g.coordinates :
      g?.geometry?.type === "LineString" && Array.isArray(g.geometry.coordinates) ? g.geometry.coordinates :
      null;
    if (!coords || coords.length < 2) continue;
    for (let i = 1; i < coords.length; i++) {
      networkKm += haversineKm(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
    }
  }
  const stopsR = await db.execute(sql`
    SELECT stop_id, stop_lat AS lat, stop_lon AS lng FROM gtfs_stops WHERE feed_id = ${feedId}::uuid`);
  const stops: Pt[] = ((stopsR as any).rows ?? [])
    .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
    .map((s: any) => ({ stopId: s.stop_id, lat: Number(s.lat), lng: Number(s.lng) }));
  /* fermate di interscambio: servite da ≥2 linee distinte */
  const interR = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM (
      SELECT st.stop_id
        FROM gtfs_stop_times st
        JOIN gtfs_trips t ON t.feed_id = st.feed_id AND t.trip_id = st.trip_id
       WHERE st.feed_id = ${feedId}::uuid
       GROUP BY st.stop_id
      HAVING COUNT(DISTINCT t.route_id) >= 2
    ) q`);
  return metricheDellaRete({
    routes: Number(c.routes) || 0, trips: Number(c.trips) || 0, stops, networkKm,
    interchangeStops: Number((interR as any).rows?.[0]?.n) || 0,
  }, territorio ?? await caricaTerritorio());
}

/**
 * La rete DI UN PIANO, dalle corse dei suoi turni in Planning Studio: le linee
 * e le fermate che quelle corse servono, i km sviluppati dei loro percorsi (una
 * volta per percorso), le fermate dove passano almeno due linee. Non serve il
 * feed GTFS del progetto, e due piani dello stesso progetto che fanno servizi
 * diversi danno numeri diversi.
 */
async function pianificazioneDelleCorse(
  psId: string, tripIds: string[], lunghezze: Map<string, number>, territorio: Territorio,
): Promise<PlanningMetrics | null> {
  if (tripIds.length === 0) return null;
  const ids = `{${tripIds.join(",")}}`;
  const corse = ((await db.execute(sql`
    SELECT id::text, route_id::text AS route, variant_id::text AS variant FROM ps_trips
     WHERE project_id = ${psId}::uuid AND id = ANY(${ids}::uuid[])`)) as any).rows ?? [];
  if (corse.length === 0) return null;
  const varianti = new Set<string>(corse.map((c: any) => c.variant).filter(Boolean));
  let networkKm = 0;
  for (const v of varianti) networkKm += (lunghezze.get(v) ?? 0) / 1000;
  const fermate = ((await db.execute(sql`
    SELECT DISTINCT s.id::text AS id, s.lat, s.lon
      FROM ps_stop_times st JOIN ps_stops s ON s.id = st.stop_id
     WHERE st.trip_id = ANY(${ids}::uuid[]) AND s.project_id = ${psId}::uuid`)) as any).rows ?? [];
  const inter = ((await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM (
      SELECT st.stop_id FROM ps_stop_times st JOIN ps_trips t ON t.id = st.trip_id
       WHERE st.trip_id = ANY(${ids}::uuid[]) AND t.project_id = ${psId}::uuid
       GROUP BY st.stop_id HAVING COUNT(DISTINCT t.route_id) >= 2) q`)) as any).rows?.[0];
  return metricheDellaRete({
    routes: new Set(corse.map((c: any) => c.route).filter(Boolean)).size,
    trips: corse.length,
    stops: fermate.filter((f: any) => Number.isFinite(Number(f.lat)) && Number.isFinite(Number(f.lon)))
      .map((f: any) => ({ stopId: f.id, lat: Number(f.lat), lng: Number(f.lon) })),
    networkKm,
    interchangeStops: Number(inter?.n) || 0,
  }, territorio);
}

/* ════════════════════════ SCHEDULING (nativo per progetto) ════════════════════════ */

interface SchedulingMetrics {
  hasOperational: boolean;
  vehicles: number; serviceHours: number; deadheadKm: number; deadheadRatioPct: number; dailyCost: number;
  driverDuties: number; workHours: number; nastroHours: number; cambi: number; spezzatoPct: number;
  udpTotal: number; udpComplete: number; udpWithIssues: number; uncoveredTrips: number;
}

const EMPTY_SCHEDULING: SchedulingMetrics = {
  hasOperational: false,
  vehicles: 0, serviceHours: 0, deadheadKm: 0, deadheadRatioPct: 0, dailyCost: 0,
  driverDuties: 0, workHours: 0, nastroHours: 0, cambi: 0, spezzatoPct: 0,
  udpTotal: 0, udpComplete: 0, udpWithIssues: 0, uncoveredTrips: 0,
};

const num = (v: any): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

async function computeScheduling(psId: string): Promise<SchedulingMetrics> {
  const m: SchedulingMetrics = { ...EMPTY_SCHEDULING };
  try {
    /* scenari VEICOLO operativi del progetto (via UDP → scheduling_projects) */
    const vR = await db.execute(sql`
      SELECT sps.result AS result
        FROM service_program_scenarios sps
        JOIN scheduling_projects sp ON sp.id = sps.project_id
        JOIN ps_validity_units u ON u.id = sp.validity_unit_id
       WHERE u.project_id = ${psId}::uuid AND sps.is_operational = true`);
    let svcKm = 0, deadKm = 0;
    for (const row of ((vR as any).rows ?? [])) {
      const s = row.result?.summary ?? {};
      const cost = row.result?.costs ?? {};
      m.vehicles += num(s.totalVehicles ?? s.numVehicles);
      m.serviceHours += num(s.totalServiceHours);
      m.deadheadKm += num(s.totalDeadheadKm);
      m.dailyCost += num(cost.totalDailyCost);
      // km servizio per il ratio deadhead (somma per tipo veicolo se disponibile)
      const byT = cost.byVehicleType ?? {};
      for (const k of Object.keys(byT)) { svcKm += num(byT[k]?.serviceKm); deadKm += num(byT[k]?.deadheadKm); }
    }
    m.serviceHours = Math.round(m.serviceHours * 10) / 10;
    m.deadheadKm = Math.round(m.deadheadKm * 10) / 10;
    m.dailyCost = Math.round(m.dailyCost);
    const totKm = svcKm + deadKm;
    m.deadheadRatioPct = totKm > 0 ? Math.round((deadKm / totKm) * 1000) / 10 : 0;

    /* scenari GUIDA operativi del progetto */
    const dR = await db.execute(sql`
      SELECT dss.result AS result
        FROM driver_shift_scenarios dss
        JOIN service_program_scenarios sps ON sps.id = dss.service_program_scenario_id
        JOIN scheduling_projects sp ON sp.id = sps.project_id
        JOIN ps_validity_units u ON u.id = sp.validity_unit_id
       WHERE u.project_id = ${psId}::uuid AND dss.is_operational = true`);
    let spezzatoWeighted = 0, dutyForPct = 0;
    for (const row of ((dR as any).rows ?? [])) {
      const s = row.result?.summary ?? {};
      const duties = num(s.totalDriverShifts ?? s.totalShifts);
      m.driverDuties += duties;
      m.workHours += num(s.totalWorkHours);
      m.nastroHours += num(s.totalNastroHours);
      m.cambi += num(s.totalCambi);
      if (duties > 0 && s.spezzatoPct != null) { spezzatoWeighted += num(s.spezzatoPct) * duties; dutyForPct += duties; }
    }
    m.workHours = Math.round(m.workHours * 10) / 10;
    m.nastroHours = Math.round(m.nastroHours * 10) / 10;
    m.spezzatoPct = dutyForPct > 0 ? Math.round((spezzatoWeighted / dutyForPct) * 10) / 10 : 0;
    m.hasOperational = m.vehicles > 0 || m.driverDuties > 0;
  } catch {
    /* tabelle scenari non presenti (nessuna ottimizzazione lanciata): metriche a zero */
  }

  /* UDP: complete / con problemi / corse scoperte */
  try {
    const unitsR = await db.execute(sql`
      SELECT id, COALESCE(jsonb_array_length(trip_ids), 0) AS tc
        FROM ps_validity_units WHERE project_id = ${psId}::uuid`);
    const units: any[] = (unitsR as any).rows ?? [];
    m.udpTotal = units.length;
    for (const u of units) {
      const spR = await db.execute(sql`
        SELECT sp.id FROM scheduling_projects sp WHERE sp.validity_unit_id = ${u.id}::uuid
         ORDER BY sp.created_at DESC LIMIT 1`);
      const spId = (spR as any).rows?.[0]?.id;
      let complete = false;
      if (spId) {
        const vR2 = await db.execute(sql`
          SELECT id, COALESCE(jsonb_array_length(result->'unassigned'), 0) AS unc
            FROM service_program_scenarios WHERE project_id = ${spId}::uuid AND is_operational = true LIMIT 1`);
        const v2 = (vR2 as any).rows?.[0];
        if (v2) {
          m.uncoveredTrips += num(v2.unc);
          const dR2 = await db.execute(sql`
            SELECT 1 FROM driver_shift_scenarios
             WHERE service_program_scenario_id = ${v2.id}::uuid AND is_operational = true LIMIT 1`);
          complete = ((dR2 as any).rows?.length ?? 0) > 0;
        }
      }
      if (complete) m.udpComplete++;
    }
    m.udpWithIssues = m.udpTotal - m.udpComplete;

    /* corse del programma non incluse in nessuna UDP */
    const progUncR = await db.execute(sql`
      SELECT COUNT(*)::int AS c FROM ps_trips t
       WHERE t.project_id = ${psId}::uuid AND COALESCE(t.is_active, true) = true
         AND NOT (t.id::text = ANY (
           SELECT jsonb_array_elements_text(trip_ids) FROM ps_validity_units WHERE project_id = ${psId}::uuid
         ))`);
    m.uncoveredTrips += num((progUncR as any).rows?.[0]?.c);
  } catch { /* ps_validity_units assente */ }

  return m;
}

/* ════════════════════════ Endpoint ════════════════════════ */

router.get("/planning/compare", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const aId = String(req.query.a ?? "");
  const bId = String(req.query.b ?? "");
  if (!UUID_RE.test(aId) || !UUID_RE.test(bId)) { res.status(400).json({ error: "parametri a/b (uuid) richiesti" }); return; }
  if (aId === bId) { res.status(400).json({ error: "seleziona due progetti diversi" }); return; }

  try {
    const [pa, pb] = await Promise.all([
      loadComparableProject(aId, userId),
      loadComparableProject(bId, userId),
    ]);
    if (!pa || !pb) { res.status(404).json({ error: "progetto non trovato o non accessibile" }); return; }

    const build = async (p: CompareProject) => ({
      id: p.id,
      name: p.name,
      materialized: !!p.feedId,
      materializedAt: p.materializedAt,
      planning: p.feedId ? await computePlanning(p.feedId) : { ...EMPTY_PLANNING, intermodalHubsTotal: (await hubDeiNodi()).length },
      scheduling: await computeScheduling(p.id),
    });

    const [a, b] = await Promise.all([build(pa), build(pb)]);
    res.json({ a, b });
  } catch (e: any) {
    console.error("[planning.compare] error:", e?.message || e);
    erroreLeggibile(res, 500, "Errore nel calcolo del confronto");
  }
});

/* ════════════════ Confronto a piani (fino a 4) ════════════════
 * Un PIANO è un progetto con un turno macchina e un turno guida scelti: nella
 * stessa tabella il servizio di oggi e più soluzioni dello stesso progetto.
 *
 *   GET /api/planning/piani?ps=<psId>
 *     → i turni macchina del progetto (di tutte le sue UDP) coi turni guida
 *   GET /api/planning/compare-piani?p=<ps>:<scenario>:<dss>&p=…   (da 2 a 4)
 *     → { piani: [{ chiave, nome, progetto, …, planning, metriche }] }
 */
router.get("/planning/piani", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const ps = String(req.query.ps ?? "");
  if (!UUID_RE.test(ps)) { res.status(400).json({ error: "ps (uuid) richiesto" }); return; }
  try {
    const p = await loadComparableProject(ps, userId);
    if (!p) { res.status(404).json({ error: "progetto non trovato o non accessibile" }); return; }
    const sc = ((await db.execute(sql`
      SELECT sps.id, sps.name, sps.created_at, sps.is_operational,
             sps.result->'summary'->>'totalVehicles' AS vetture, u.name AS udp
        FROM service_program_scenarios sps
        JOIN scheduling_projects sp ON sp.id = sps.project_id
        JOIN ps_validity_units u ON u.id = sp.validity_unit_id
       WHERE u.project_id = ${ps}::uuid
       ORDER BY sps.created_at DESC LIMIT 100`)) as any).rows ?? [];
    const ids = sc.map((x: any) => x.id);
    const tg = ids.length === 0 ? [] : ((await db.execute(sql`
      SELECT id, name, created_at, is_operational, service_program_scenario_id AS sc,
             result->'summary'->>'totalDriverShifts' AS turni
        FROM driver_shift_scenarios
       WHERE service_program_scenario_id = ANY(${`{${ids.join(",")}}`}::uuid[]) AND superseded_by IS NULL
       ORDER BY created_at DESC`)) as any).rows ?? [];
    res.json({
      progetto: { id: p.id, name: p.name },
      scenari: sc.map((x: any) => ({
        id: x.id, name: x.name, createdAt: x.created_at, operativo: !!x.is_operational, udp: x.udp,
        vetture: x.vetture != null ? Number(x.vetture) : null,
        turniGuida: tg.filter((t: any) => t.sc === x.id).map((t: any) => ({
          id: t.id, name: t.name, createdAt: t.created_at, operativo: !!t.is_operational,
          turni: t.turni != null ? Number(t.turni) : null,
        })),
      })),
    });
  } catch (e: any) {
    console.error("[planning.piani] error:", e?.message || e);
    erroreLeggibile(res, 500, "Errore nella lettura dei piani del progetto");
  }
});

router.get("/planning/compare-piani", async (req: Request, res: Response): Promise<void> => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: "auth required" }); return; }
  const grezzi = ([] as unknown[]).concat(req.query.p ?? []).map(String);
  const piani = grezzi.map(leggiPiano);
  if (piani.length < 2 || piani.length > 4 || piani.some((x) => !x)) {
    res.status(400).json({ error: "da 2 a 4 piani: p=<progetto>:<turni macchina>:<turni guida>" }); return;
  }
  try {
    await rileggiReti().catch(() => {});
    const progetti = new Map<string, any>();
    const km = new Map<string, Map<string, number>>();
    let territorio: Territorio | null = null;
    const out: any[] = [];
    for (const piano of piani as { ps: string; scenario: string; dss: string | null }[]) {
      if (!progetti.has(piano.ps)) {
        const p = await loadComparableProject(piano.ps, userId);
        if (!p) { res.status(404).json({ error: "progetto non trovato o non accessibile" }); return; }
        progetti.set(piano.ps, p);
        km.set(piano.ps, await lunghezzePercorsi(piano.ps).catch(() => new Map<string, number>()));
      }
      const p = progetti.get(piano.ps);
      const sc = ((await db.execute(sql`
        SELECT sps.id, sps.name, sps.result
          FROM service_program_scenarios sps
          JOIN scheduling_projects sp ON sp.id = sps.project_id
          JOIN ps_validity_units u ON u.id = sp.validity_unit_id
         WHERE sps.id = ${piano.scenario}::uuid AND u.project_id = ${piano.ps}::uuid`)) as any).rows?.[0];
      if (!sc) { res.status(404).json({ error: "turni macchina non trovati nel progetto indicato" }); return; }
      const dss = piano.dss ? ((await db.execute(sql`
        SELECT id, name, result FROM driver_shift_scenarios
         WHERE id = ${piano.dss}::uuid AND service_program_scenario_id = ${piano.scenario}::uuid`)) as any).rows?.[0] : null;
      if (piano.dss && !dss) { res.status(404).json({ error: "turni guida non trovati sui turni macchina indicati" }); return; }
      // i km di ogni corsa: dal percorso (variant_id) delle corse del progetto
      const shifts: any[] = Array.isArray(sc.result?.shifts) ? sc.result.shifts : [];
      const tripIds = [...new Set(shifts.flatMap((s: any) => (s?.trips ?? []).filter((t: any) => t?.type === "trip")
        .map((t: any) => String(t?.tripId ?? ""))).filter((x: string) => UUID_RE.test(x)))];
      const kmPerCorsa = new Map<string, number>();
      if (tripIds.length > 0) {
        const vr = ((await db.execute(sql`
          SELECT id, variant_id FROM ps_trips
           WHERE project_id = ${piano.ps}::uuid AND id = ANY(${`{${tripIds.join(",")}}`}::uuid[])`)) as any).rows ?? [];
        const lung = km.get(piano.ps)!;
        for (const r of vr) { const m = lung.get(String(r.variant_id)); if (m && m > 0) kmPerCorsa.set(String(r.id), m / 1000); }
      }
      // la pianificazione del piano: dalle corse dei suoi turni (il feed del progetto non serve)
      territorio ??= await caricaTerritorio();
      const pian = await pianificazioneDelleCorse(piano.ps, tripIds, km.get(piano.ps)!, territorio);
      out.push({
        chiave: `${piano.ps}:${piano.scenario}:${piano.dss ?? ""}`,
        nome: dss?.name ?? sc.name,
        progetto: { id: p.id, name: p.name }, turniMacchina: { id: sc.id, name: sc.name },
        turniGuida: dss ? { id: dss.id, name: dss.name } : null,
        // «materialized» resta per compatibilità: vuol dire «la pianificazione c'è»
        materialized: pian != null, materializedAt: p.materializedAt,
        pianificazioneDa: pian != null ? "corse" : null,
        planning: pian ?? { ...EMPTY_PLANNING, intermodalHubsTotal: territorio.nodi.length },
        metriche: metricheDelPiano(sc.result, dss?.result ?? null, kmPerCorsa.size > 0 ? (id) => kmPerCorsa.get(id) ?? null : null),
      });
    }
    res.json({ piani: out, generatedAt: new Date().toISOString() });
  } catch (e: any) {
    console.error("[planning.compare-piani] error:", e?.message || e);
    erroreLeggibile(res, 500, "Errore nel calcolo del confronto");
  }
});

export default router;
