/**
 * I NUMERI DI UN PIANO per il Confronto Scenari: un piano è un progetto di
 * Planning Studio con UN turno macchina (service_program_scenarios) e UN turno
 * guida (driver_shift_scenarios) scelti, non la somma di quelli «in esercizio»
 * del progetto. Così nella stessa tabella stanno il servizio di oggi e tre
 * soluzioni dello stesso progetto.
 *
 * Funzione pura: i risultati salvati e i km delle corse li passa chi chiama.
 *
 * I COSTI SI CONTANO ALLO STESSO MODO PER TUTTI I PIANI. Quelli salvati non
 * sono confrontabili fra loro: l'ottimizzatore mette nel costo dei turni guida
 * le penalità di forma (sbilanciamento, frammentazione, sottoutilizzo) e in
 * quello delle vetture i termini del modello (bonus monolinea, penalità
 * d'arco), che non sono spesa; i turni importati dal file dell'azienda hanno
 * una stima vecchia delle vetture CHE COMPRENDE GIÀ gli autisti, e i turni
 * guida senza costo (contavano zero). Qui:
 *   • vetture = fisso giornaliero del mezzo + km in linea e km a vuoto per il
 *     costo al km del suo tipo + rientri in deposito (le tariffe della Fucina,
 *     ottimizza-veicoli/modello.ts);
 *   • guida = ore di lavoro × tariffa oraria, maggiorazione dello straordinario
 *     oltre il tetto dell'intero, indennità del supplemento (le tariffe del
 *     modello dei turni guida, scripts/cost_model.py).
 * Il costo dichiarato dal calcolo resta a parte, per chi vuole vederlo.
 * L'incasso è il corrispettivo chilometrico (lib/incasso). Accanto ai totali
 * i rapporti per persona, per vettura e per km: piani che non coprono le
 * stesse corse si confrontano lì, non sui totali.
 */
import { incassoDelPiano } from "./incasso";
import { caricoDelPiano } from "./carico-turni";
import {
  COST_VEHICLE_FIXED_DAY, COST_VEHICLE_PER_SERVICE_KM, COST_VEHICLE_PER_DEADHEAD_KM,
  COST_PER_DEPOT_RETURN, AVG_SERVICE_SPEED, type VehicleType,
} from "./ottimizza-veicoli/modello";

/** Le tariffe dei turni guida, le stesse del modello di costo (scripts/cost_model.py). */
export const TARIFFE_GUIDA = {
  /** €/ora di lavoro, retribuzione lorda e oneri */
  oraria: 27,
  /** maggiorazione dello straordinario: +30% */
  straordinario: 0.30,
  /** minuti di lavoro oltre i quali è straordinario (tetto dell'intero, 7h15) */
  tettoMin: 435,
  /** indennità fissa del turno supplemento */
  supplemento: 18,
} as const;

export interface MetrichePiano {
  corse: number;
  vetture: number;
  oreServizio: number;
  kmLinea: number;
  kmVuoto: number;
  /** km a vuoto che la rete paga col corrispettivo (impostazione dell'azienda): sono anche incasso */
  kmVuotoPagati: number | null;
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
  /** il costo che il calcolo aveva salvato (vetture al netto delle penalità d'arco + guida); null se mancava */
  costoDichiarato: number | null;
  /** turni guida più supplementi: le persone in servizio */
  persone: number;
  kmPerPersona: number | null;
  kmPerVettura: number | null;
  costoPerKm: number | null;
  costoGuidaPerKm: number | null;
  marginePerKm: number | null;
  /** i km in linea sono stimati dalle ore (mancano i percorsi di qualche corsa) */
  kmStimati: boolean;
  /**
   * IL CARICO DI LAVORO dei turni guida (lib/carico-turni.ts, la stessa regola
   * della relazione): indice 0–100 medio e del turno più pesante, quanti turni
   * pesanti (≥ 60) e leggeri (< 40), la parte del lavoro passata alla guida (%),
   * la guida più lunga senza scendere (soste < 5′) e senza una pausa di 15′ (min).
   * null senza turni guida.
   */
  caricoMedio: number | null;
  caricoMax: number | null;
  turniPesanti: number | null;
  turniLeggeri: number | null;
  quotaGuida: number | null;
  guidaSenzaScendereMax: number | null;
  turniOltre2hSenzaScendere: number | null;
  senzaPausaMax: number | null;
}

const TIPI: readonly VehicleType[] = ["autosnodato", "12m", "10m", "pollicino"];
const tipoVettura = (t: unknown): VehicleType => (TIPI.includes(t as VehicleType) ? (t as VehicleType) : "12m");

/** Il costo di un turno guida con le tariffe uniche: lavoro, straordinario, supplemento. */
export function costoDelTurno(d: any): number {
  const lavoro = Math.max(0, Number(d?.workMin) || 0);
  const perMin = TARIFFE_GUIDA.oraria / 60;
  let c = lavoro * perMin;
  if (lavoro > TARIFFE_GUIDA.tettoMin) c += (lavoro - TARIFFE_GUIDA.tettoMin) * perMin * TARIFFE_GUIDA.straordinario;
  if (d?.type === "supplemento") c += TARIFFE_GUIDA.supplemento;
  return c;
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
  // il costo che il calcolo dichiarava (solo per chi vuole vederlo): le vetture
  // al netto delle penalità d'arco; per i turni importati la stima vecchia
  // comprende già gli autisti, quindi lì vale come tutto
  const ombra = Math.max(0, num(vsp?.costBreakdown?.aggregated?.vcspPenalty));
  const vettureDichiarate = mm.costEur != null ? Math.max(0, num(mm.costEur) - ombra)
    : vsp?.costs?.vehicleTotalCost != null ? num(vsp.costs.vehicleTotalCost) : null;

  // le vetture con le tariffe uniche: fisso del mezzo, km in linea (dai
  // percorsi delle corse) e a vuoto al costo del suo tipo, rientri in deposito
  let costoVetture = 0, kmLineaVetture = 0, kmStimati = false, kmVuotoTurni = 0;
  for (const sh of shifts) {
    const tipo = tipoVettura(sh?.vehicleType);
    costoVetture += COST_VEHICLE_FIXED_DAY[tipo];
    for (const t of Array.isArray(sh?.trips) ? sh.trips : []) {
      if (t?.type !== "trip") continue;
      let km = kmCorsa ? kmCorsa(String(t?.tripId ?? "")) : null;
      if (km == null || !Number.isFinite(km) || km <= 0) {
        // senza percorso: dalla durata, alla velocità media urbana
        const durata = Math.max(0, num(t?.arrivalMin) - num(t?.departureMin)) || num(t?.durationMin);
        km = (durata / 60) * AVG_SERVICE_SPEED.urbano;
        if (km > 0) kmStimati = true;
      }
      kmLineaVetture += km;
      costoVetture += km * COST_VEHICLE_PER_SERVICE_KM[tipo];
    }
    const vuoto = num(sh?.totalDeadheadKm);
    kmVuotoTurni += vuoto;
    costoVetture += vuoto * COST_VEHICLE_PER_DEADHEAD_KM[tipo];
    costoVetture += num(sh?.depotReturns) * COST_PER_DEPOT_RETURN;
  }
  // km a vuoto solo nel riepilogo (turni senza il dettaglio): al costo del 12 m
  if (kmVuotoTurni === 0 && kmVuoto > 0) costoVetture += kmVuoto * COST_VEHICLE_PER_DEADHEAD_KM["12m"];

  const ds: any[] = Array.isArray(dss?.driverShifts) ? dss.driverShifts : [];
  const ss = dss?.summary ?? {};
  const tipo = (t: string) => ds.filter((d) => d?.type === t).length;
  const cambiInLinea = Array.isArray(dss?.handovers)
    ? dss.handovers.filter((h: any) => h?.kind !== "depot").length : null;
  const guidaDichiarata = ss.totalDailyCost != null ? num(ss.totalDailyCost)
    : ds.some((d) => d?.costEuro != null) ? ds.reduce((s, d) => s + num(d?.costEuro), 0) : null;
  const costoGuida = ds.reduce((s, d) => s + costoDelTurno(d), 0);
  const costoTotale = costoVetture + costoGuida;
  const costoDichiarato = vettureDichiarate == null ? null
    : !dss ? vettureDichiarate
    : guidaDichiarata == null ? null : vettureDichiarate + guidaDichiarata;

  let kmLinea = 0, incasso: number | null = null, kmVuotoPagati: number | null = null;
  if (kmCorsa) {
    const inc = incassoDelPiano(shifts, kmCorsa);
    kmLinea = inc.totale.kmLinea;
    incasso = inc.reti.length > 0 ? inc.totale.euro : null;
    kmVuotoPagati = inc.reti.length > 0 ? inc.totale.kmVuotoPagati : null;
  }
  const turni = ss.totalDriverShifts != null ? num(ss.totalDriverShifts) : ds.filter((d) => d?.type !== "supplemento").length;
  const supplementi = ds.filter((d) => d?.type === "supplemento").length;
  const persone = dss ? turni + supplementi : 0;
  const vetture = sm.totalVehicles != null ? num(sm.totalVehicles) : shifts.length;
  // i rapporti si fanno sui km dei percorsi; se mancano, su quelli stimati
  const kmRif = kmLinea > 0 ? kmLinea : kmLineaVetture;
  const perKm = (x: number | null) => (x == null || kmRif <= 0 ? null : tondo(x / kmRif, 2));
  const margine = incasso == null ? null : incasso - costoTotale;
  const carico = dss ? caricoDelPiano(ds) : null;
  return {
    corse,
    vetture,
    oreServizio: tondo(oreServizio),
    kmLinea: tondo(kmLinea),
    kmVuoto: tondo(kmVuoto),
    kmVuotoPagati: kmVuotoPagati == null ? null : tondo(kmVuotoPagati),
    costoVetture: tondo(costoVetture, 0),
    turni,
    interi: tipo("intero"), semiunici: tipo("semiunico"), spezzati: tipo("spezzato"), supplementi,
    oreLavoro: tondo(ds.reduce((s, d) => s + num(d?.workMin), 0) / 60),
    oreNastro: tondo(ds.reduce((s, d) => s + num(d?.nastroMin), 0) / 60),
    cambi: ss.totalCambi != null ? num(ss.totalCambi) : (cambiInLinea ?? 0),
    costoGuida: tondo(costoGuida, 0),
    costoTotale: tondo(costoTotale, 0),
    incasso: incasso == null ? null : tondo(incasso, 0),
    margine: margine == null ? null : tondo(margine, 0),
    copertura: incasso == null || costoTotale <= 0 ? null : tondo((100 * incasso) / costoTotale),
    costoDichiarato: costoDichiarato == null ? null : tondo(costoDichiarato, 0),
    persone,
    kmPerPersona: persone > 0 && kmRif > 0 ? tondo(kmRif / persone) : null,
    kmPerVettura: vetture > 0 && kmRif > 0 ? tondo(kmRif / vetture) : null,
    costoPerKm: perKm(costoTotale),
    costoGuidaPerKm: dss ? perKm(costoGuida) : null,
    marginePerKm: perKm(margine),
    kmStimati: kmLinea <= 0 && kmStimati,
    caricoMedio: carico ? tondo(carico.indiceMedio) : null,
    caricoMax: carico ? carico.indiceMax : null,
    turniPesanti: carico ? carico.pesanti : null,
    turniLeggeri: carico ? carico.leggeri : null,
    quotaGuida: carico ? tondo(carico.quotaGuida * 100) : null,
    guidaSenzaScendereMax: carico ? carico.staffettaMax : null,
    turniOltre2hSenzaScendere: carico ? carico.oltre2hSenzaScendere : null,
    senzaPausaMax: carico ? carico.senzaPausaMax : null,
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
