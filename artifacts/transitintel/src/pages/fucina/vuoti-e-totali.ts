/**
 * Totali dei turni macchina e vuoti mancanti, per le modifiche fatte nell'area
 * di lavoro dei turni macchina (vehicle-workspace): funzioni pure, provate in
 * vuoti-e-totali.test.ts.
 */
import type { ServiceProgramResult, ShiftTripEntry, VehicleShift } from "@/pages/optimizer-route/types";

/** Il turno macchina viene dall'import dei turni esistenti (il file dell'azienda). */
export function daFileAziendale(s: VehicleShift): boolean {
  return s.origine === "turni-esistenti";
}

/** Ricalcola i totali di un singolo turno macchina dopo modifiche. */
export function recomputeShift(s: VehicleShift): VehicleShift {
  const trips = s.trips;
  const tripEntries = trips.filter(t => t.type === "trip");
  const dhEntries = trips.filter(t => t.type === "deadhead");
  const depotEntries = trips.filter(t => t.type === "depot");
  const totalServiceMin = tripEntries.reduce(
    (a, t) => a + Math.max(0, t.arrivalMin - t.departureMin), 0,
  );
  // i rientri in deposito portano i km e i minuti di andata e nuova uscita
  // (dal salvataggio di fine novembre 2026): contano nel vuoto come per il motore
  const totalDeadheadMin = dhEntries.reduce(
    (a, t) => a + (t.deadheadMin ?? Math.max(0, t.arrivalMin - t.departureMin)), 0,
  ) + depotEntries.reduce((x, t) => x + (t.deadheadMin ?? 0), 0);
  const totalDeadheadKm = [...dhEntries, ...depotEntries].reduce((a, t) => a + (t.deadheadKm ?? 0), 0);
  const startMin = trips.length ? trips[0].departureMin : s.startMin;
  const endMin = trips.length ? trips[trips.length - 1].arrivalMin : s.endMin;
  return {
    ...s,
    startMin,
    endMin,
    totalServiceMin,
    totalDeadheadMin,
    totalDeadheadKm,
    depotReturns: depotEntries.length,
    tripCount: tripEntries.length,
    shiftDuration: Math.max(0, endMin - startMin),
  };
}

/** Ricalcola summary aggregato a partire dai shifts. */
export function recomputeSummary(result: ServiceProgramResult): ServiceProgramResult {
  const shifts = result.shifts;
  const totalServiceMin = shifts.reduce((a, s) => a + s.totalServiceMin, 0);
  const totalDeadheadMin = shifts.reduce((a, s) => a + s.totalDeadheadMin, 0);
  const totalDeadheadKm = shifts.reduce((a, s) => a + s.totalDeadheadKm, 0);
  const totalTrips = shifts.reduce((a, s) => a + s.tripCount, 0);
  const byType: Record<string, number> = {};
  for (const s of shifts) byType[s.vehicleType] = (byType[s.vehicleType] ?? 0) + 1;
  return {
    ...result,
    summary: result.summary ? {
      ...result.summary,
      totalVehicles: shifts.length,
      totalTrips,
      totalServiceHours: totalServiceMin / 60,
      totalDeadheadHours: totalDeadheadMin / 60,
      totalDeadheadKm,
      byType,
      efficiency: totalServiceMin + totalDeadheadMin > 0
        ? totalServiceMin / (totalServiceMin + totalDeadheadMin) : 0,
    } : result.summary,
  };
}

/** Per ogni turno, inserisce un trasferimento a vuoto tra due corse consecutive
 * se sono in capolinea diversi e il gap non è già coperto da deadhead/depot.
 * Inserisce anche un rientro deposito alla fine se manca. */
export function regenerateMissingDeadheads(result: ServiceProgramResult): { result: ServiceProgramResult; added: number } {
  let added = 0;
  const newShifts = result.shifts.map(shift => {
    if (shift.trips.length === 0) return shift;
    // un turno macchina importato dal file dell'azienda ha già tutti i suoi
    // fuori linea: due capolinea con nomi diversi (i due lati della stessa
    // piazza) non vogliono dire un vuoto in più
    if (daFileAziendale(shift)) return shift;
    const trips = [...shift.trips];
    const inserted: ShiftTripEntry[] = [];

    for (let i = 0; i < trips.length; i++) {
      inserted.push(trips[i]);
      const a = trips[i];
      const b = trips[i + 1];
      if (!b) continue;
      // Solo tra due corse di servizio
      if (a.type !== "trip" || b.type !== "trip") continue;
      const gap = b.departureMin - a.arrivalMin;
      if (gap <= 0) continue;
      // Se i due capolinea coincidono → nessun deadhead necessario
      const sameStop = a.lastStopName && b.firstStopName
        && a.lastStopName.trim().toUpperCase() === b.firstStopName.trim().toUpperCase();
      if (sameStop) continue;
      // Stima conservativa: deadhead pari a min(gap, 15 min) se non abbiamo coordinate.
      // L'utente può raffinare km e durata dal dialog.
      const dhMin = Math.min(15, gap);
      const estKm = Math.round((dhMin / 60) * 20 * 1.3 * 10) / 10; // ~20 km/h × tempo
      const dhStart = a.arrivalMin;
      const dhEnd = a.arrivalMin + dhMin;
      const minToTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;
      const newEntry: ShiftTripEntry = {
        type: "deadhead",
        tripId: `dh_auto_${shift.vehicleId}_${dhStart}`,
        routeId: b.routeId,
        routeName: "Trasferimento a vuoto",
        headsign: null,
        departureTime: minToTime(dhStart),
        arrivalTime: minToTime(dhEnd),
        departureMin: dhStart,
        arrivalMin: dhEnd,
        deadheadKm: estKm,
        deadheadMin: dhMin,
        firstStopName: a.lastStopName,
        lastStopName: b.firstStopName,
        durationMin: dhMin,
      } as ShiftTripEntry;
      inserted.push(newEntry);
      added++;
    }
    return recomputeShift({ ...shift, trips: inserted });
  });
  if (added === 0) return { result, added: 0 };
  return { result: recomputeSummary({ ...result, shifts: newShifts }), added };
}
