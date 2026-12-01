/**
 * Vuoti mancanti dopo una modifica nell'area dei turni macchina: fra due corse
 * con capolinea di nome diverso si aggiunge un trasferimento, tranne nei turni
 * importati dal file dell'azienda, che hanno già tutti i loro fuori linea.
 */
import { describe, it, expect } from "vitest";
import { regenerateMissingDeadheads, recomputeShift } from "./vuoti-e-totali";
import type { ServiceProgramResult, ShiftTripEntry, VehicleShift } from "@/pages/optimizer-route/types";

const hh = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;
function corsa(id: string, p: number, a: number, da: string, verso: string): ShiftTripEntry {
  return { type: "trip", tripId: id, routeId: "r1", routeName: "L1", headsign: null,
    departureTime: hh(p), arrivalTime: hh(a), departureMin: p, arrivalMin: a, firstStopName: da, lastStopName: verso };
}
function vuoto(p: number, a: number, da: string, verso: string, km: number): ShiftTripEntry {
  return { type: "deadhead", tripId: "", routeId: "", routeName: "Uscita", headsign: null,
    departureTime: hh(p), arrivalTime: hh(a), departureMin: p, arrivalMin: a, deadheadMin: a - p, deadheadKm: km,
    firstStopName: da, lastStopName: verso };
}
function turno(vehicleId: string, trips: ShiftTripEntry[], origine?: string): VehicleShift {
  return recomputeShift({
    vehicleId, vehicleType: "12m", category: "urbano", trips, startMin: 0, endMin: 0,
    totalServiceMin: 0, totalDeadheadMin: 0, totalDeadheadKm: 0, depotReturns: 0, tripCount: 0,
    fifoOrder: 1, firstOut: 0, lastIn: 0, shiftDuration: 0, downsizedTrips: 0, ...(origine ? { origine } : {}),
  });
}
/* i due lati dello stesso capolinea hanno nomi diversi: «Piazza A» all'arrivo, «Piazza A lato mare» alla partenza */
const giornata = [
  vuoto(370, 380, "Deposito", "Piazza A lato mare", 3.2),
  corsa("c1", 380, 410, "Piazza A lato mare", "Capolinea C"),
  corsa("c2", 415, 445, "Capolinea C", "Piazza A"),
  corsa("c3", 450, 480, "Piazza A lato mare", "Capolinea C"),
];
const risultato = (s: VehicleShift[]): ServiceProgramResult =>
  ({ shifts: s, summary: { totalVehicles: s.length } } as unknown as ServiceProgramResult);

describe("vuoti mancanti dopo una modifica", () => {
  it("in un turno calcolato, capolinea di nome diverso: un trasferimento a vuoto", () => {
    const { result, added } = regenerateMissingDeadheads(risultato([turno("1", giornata)]));
    expect(added).toBe(1);
    expect(result.shifts[0]!.trips.filter(t => t.type === "deadhead")).toHaveLength(2);
  });

  it("in un turno del file dell'azienda nessun vuoto inventato: km e ore restano quelli del file", () => {
    const importato = turno("1001", giornata, "turni-esistenti");
    const { result, added } = regenerateMissingDeadheads(risultato([importato]));
    expect(added).toBe(0);
    expect(result.shifts[0]).toBe(importato);
    expect(result.shifts[0]!).toMatchObject({ totalDeadheadKm: 3.2, totalDeadheadMin: 10 });
  });
});
