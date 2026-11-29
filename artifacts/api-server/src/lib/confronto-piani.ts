/**
 * I NUMERI DI UN PIANO per il Confronto Scenari: un piano è un progetto di
 * Planning Studio con UN turno macchina (service_program_scenarios) e UN turno
 * guida (driver_shift_scenarios) scelti, non la somma di quelli «in esercizio»
 * del progetto. Così nella stessa tabella stanno il servizio di oggi e tre
 * soluzioni dello stesso progetto.
 *
 * Funzione pura: i risultati salvati e i km delle corse li passa chi chiama.
 * Il costo delle vetture è al netto delle penalità d'arco del ciclo integrato
 * (le inventa il motore, non sono spesa: come nella relazione); l'incasso è il
 * corrispettivo chilometrico (lib/incasso).
 */
import { incassoDelPiano } from "./incasso";

export interface MetrichePiano {
  corse: number;
  vetture: number;
  oreServizio: number;
  kmLinea: number;
  kmVuoto: number;
  costoVetture: number;
  turni: number;
  interi: number;
  semiunici: number;
  spezzati: number;
  supplementi: number;
  oreLavoro: number;
  oreNastro: number;
  cambi: number;
  costoGuida: number;
  costoTotale: number;
  incasso: number | null;
  margine: number | null;
  copertura: number | null;
}

const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const tondo = (x: number, c = 1) => { const f = 10 ** c; return Math.round(x * f) / f; };

export function metricheDelPiano(
  vsp: any,
  dss: any,
  kmCorsa: ((tripId: string) => number | null) | null,
): MetrichePiano {
  const shifts: any[] = Array.isArray(vsp?.shifts) ? vsp.shifts : [];
  const corse = shifts.reduce((s, sh) => s + (Array.isArray(sh?.trips) ? sh.trips.filter((t: any) => t?.type === "trip").length : 0), 0);
  const sm = vsp?.summary ?? {};
  const mm = vsp?.solverMetrics ?? {};
  const oreServizio = sm.totalServiceHours != null ? num(sm.totalServiceHours)
    : shifts.reduce((s, sh) => s + num(sh?.totalServiceMin), 0) / 60;
  const kmVuoto = sm.totalDeadheadKm != null ? num(sm.totalDeadheadKm)
    : num(mm.totalDeadheadKm) || shifts.reduce((s, sh) => s + num(sh?.totalDeadheadKm), 0);
  const ombra = Math.max(0, num(vsp?.costBreakdown?.aggregated?.vcspPenalty));
  const lordo = mm.costEur != null ? num(mm.costEur) : num(vsp?.costs?.totalDailyCost);
  const costoVetture = Math.max(0, lordo - ombra);

  const ds: any[] = Array.isArray(dss?.driverShifts) ? dss.driverShifts : [];
  const ss = dss?.summary ?? {};
  const tipo = (t: string) => ds.filter((d) => d?.type === t).length;
  const cambiInLinea = Array.isArray(dss?.handovers)
    ? dss.handovers.filter((h: any) => h?.kind !== "depot").length : null;
  const costoGuida = ss.totalDailyCost != null ? num(ss.totalDailyCost) : ds.reduce((s, d) => s + num(d?.costEuro), 0);
  const costoTotale = costoVetture + costoGuida;

  let kmLinea = 0, incasso: number | null = null;
  if (kmCorsa) {
    const inc = incassoDelPiano(shifts, kmCorsa);
    kmLinea = inc.totale.kmLinea;
    incasso = inc.reti.length > 0 ? inc.totale.euro : null;
  }
  return {
    corse,
    vetture: sm.totalVehicles != null ? num(sm.totalVehicles) : shifts.length,
    oreServizio: tondo(oreServizio),
    kmLinea: tondo(kmLinea),
    kmVuoto: tondo(kmVuoto),
    costoVetture: tondo(costoVetture, 0),
    turni: ss.totalDriverShifts != null ? num(ss.totalDriverShifts) : ds.filter((d) => d?.type !== "supplemento").length,
    interi: tipo("intero"), semiunici: tipo("semiunico"), spezzati: tipo("spezzato"), supplementi: tipo("supplemento"),
    oreLavoro: tondo(ds.reduce((s, d) => s + num(d?.workMin), 0) / 60),
    oreNastro: tondo(ds.reduce((s, d) => s + num(d?.nastroMin), 0) / 60),
    cambi: ss.totalCambi != null ? num(ss.totalCambi) : (cambiInLinea ?? 0),
    costoGuida: tondo(costoGuida, 0),
    costoTotale: tondo(costoTotale, 0),
    incasso: incasso == null ? null : tondo(incasso, 0),
    margine: incasso == null ? null : tondo(incasso - costoTotale, 0),
    copertura: incasso == null || costoTotale <= 0 ? null : tondo((100 * incasso) / costoTotale),
  };
}

/** "psId:scenarioId:dssId" → le tre parti; dssId facoltativo. */
export function leggiPiano(s: string): { ps: string; scenario: string; dss: string | null } | null {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const [ps, scenario, dss] = String(s ?? "").split(":");
  if (!ps || !scenario || !UUID.test(ps) || !UUID.test(scenario)) return null;
  if (dss && !UUID.test(dss)) return null;
  return { ps, scenario, dss: dss || null };
}
