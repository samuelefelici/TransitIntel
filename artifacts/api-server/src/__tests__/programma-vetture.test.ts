/**
 * Le vetture del programma di oggi per la relazione (lib/programma-vetture.ts):
 * dopo un ritocco del programma le metriche del calcolo restano quelle del
 * motore, e la relazione diceva 15 vetture su un programma che ne ha 16.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { programmaVetture } from "../lib/programma-vetture";
import { metricheDelPiano } from "../lib/confronto-piani";
import { conLeRetiDiProva, senzaReti } from "./helpers/reti-di-prova";

beforeEach(conLeRetiDiProva);
afterAll(senzaReti);

const turno = (id: string, km: number, tipo = "12m") => ({
  vehicleId: id, vehicleType: tipo, totalDeadheadKm: km, totalDeadheadMin: km * 2, depotReturns: 0,
  trips: [{ type: "trip", tripId: `${id}-1`, routeName: "1/4", departureMin: 420, arrivalMin: 450 }],
});
const calcolo = (shifts: any[]) => ({
  summary: { totalVehicles: shifts.length },
  solverMetrics: { vehicles: 2, totalDeadheadKm: 12, costEur: 300 },
  shifts,
});
const km = () => 10;

describe("le vetture del programma di oggi", () => {
  it("il programma del calcolo: stessi numeri, il costo resta quello del motore", () => {
    const shifts = [turno("U1", 5), turno("U2", 7)];
    const p = programmaVetture(calcolo(shifts), shifts, km);
    expect(p).toMatchObject({ vetture: 2, kmVuoto: 12, minVuoto: 24, modificato: false });
    expect(p.calcolo).toEqual({ vetture: 2, kmVuoto: 12 });
  });

  it("una vettura in più dopo il calcolo: si contano dai turni e il costo si rifà con le tariffe", () => {
    const shifts = [turno("U1", 5), turno("U2", 4), turno("U3", 1, "10m")];
    const p = programmaVetture(calcolo(shifts), shifts, km);
    expect(p).toMatchObject({ vetture: 3, kmVuoto: 10, modificato: true });
    // lo stesso costo del Confronto Scenari
    expect(p.costoTariffe).toBe(metricheDelPiano({ ...calcolo(shifts), shifts }, null, km).costoVetture);
    expect(p.costoTariffe).toBeGreaterThan(0);
  });

  it("stesse vetture ma altri km a vuoto (un pezzo spostato): è un altro programma", () => {
    const shifts = [turno("U1", 5), turno("U2", 4)];
    expect(programmaVetture(calcolo(shifts), shifts, km).modificato).toBe(true);
    const quasi = [turno("U1", 5), turno("U2", 7.3)];
    expect(programmaVetture(calcolo(quasi), quasi, km).modificato).toBe(false);
  });

  it("senza le metriche del calcolo non si può dire che sia cambiato", () => {
    const shifts = [turno("U1", 5)];
    const p = programmaVetture({ summary: {}, shifts }, shifts, null);
    expect(p).toMatchObject({ vetture: 1, kmVuoto: 5, modificato: false });
  });
});
