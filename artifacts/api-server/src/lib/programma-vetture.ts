/**
 * LE VETTURE DEL PROGRAMMA DI OGGI, per la relazione.
 *
 * Le metriche che il calcolo dei turni macchina salva (solverMetrics: vetture,
 * km a vuoto, costo) fotografano il programma come è uscito dal motore. Dopo,
 * il programma si può ritoccare (vetture-nei-turni: una vettura in più, un
 * pezzo spostato, un mezzo cambiato) e quelle metriche restano ferme: la
 * relazione diceva 15 vetture su un programma che ne ha 16.
 *
 * Qui si contano dal programma salvato com'è adesso. Se il programma non è più
 * quello del calcolo (altre vetture o altri km a vuoto), il costo dichiarato
 * dal motore non vale più: lo si rifà con le tariffe uniche del Confronto
 * Scenari (fisso del mezzo, km in linea e a vuoto per tipo, rientri), così
 * relazione e confronto dicono lo stesso numero. Se il programma è quello del
 * calcolo, la relazione tiene il costo del motore, come prima.
 */
import { metricheDelPiano } from "./confronto-piani";

export interface ProgrammaVetture {
  vetture: number;
  kmVuoto: number;
  minVuoto: number;
  /** quello che il calcolo aveva salvato (null se non c'è) */
  calcolo: { vetture: number | null; kmVuoto: number | null };
  /** il programma non è più quello uscito dal calcolo */
  modificato: boolean;
  /** il costo vetture con le tariffe uniche (come il Confronto Scenari) */
  costoTariffe: number;
}

const num = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && v !== "" && Number.isFinite(n) ? n : null;
};

export function programmaVetture(
  result: any,
  shifts: any[],
  kmCorsa: ((tripId: string) => number | null) | null,
): ProgrammaVetture {
  const sm = result?.summary ?? {};
  const mm = result?.solverMetrics ?? {};
  const conKm = shifts.some((s) => num(s?.totalDeadheadKm) != null);
  const kmVuoto = conKm
    ? shifts.reduce((a, s) => a + (num(s?.totalDeadheadKm) ?? 0), 0)
    : num(sm.totalDeadheadKm) ?? num(mm.totalDeadheadKm) ?? 0;
  const minVuoto = shifts.reduce((a, s) => a + (num(s?.totalDeadheadMin) ?? 0), 0);
  const vetture = shifts.length || (num(sm.totalVehicles) ?? num(mm.vehicles) ?? 0);
  const calcolo = { vetture: num(mm.vehicles), kmVuoto: num(mm.totalDeadheadKm) };
  const modificato = shifts.length > 0 && calcolo.vetture != null
    && (vetture !== calcolo.vetture || (conKm && calcolo.kmVuoto != null && Math.abs(kmVuoto - calcolo.kmVuoto) > 0.5));
  const costoTariffe = metricheDelPiano({ ...result, shifts }, null, kmCorsa).costoVetture;
  return { vetture, kmVuoto: Math.round(kmVuoto * 10) / 10, minVuoto, calcolo, modificato, costoTariffe };
}
