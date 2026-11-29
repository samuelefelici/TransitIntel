/**
 * Il Confronto Scenari a piani: i numeri di UN turno macchina e UN turno guida
 * scelti (lib/confronto-piani.ts), non la somma di quelli in esercizio.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { metricheDelPiano, leggiPiano } from "../lib/confronto-piani";
import { conLeRetiDiProva, senzaReti } from "./helpers/reti-di-prova";

beforeEach(conLeRetiDiProva);
afterAll(senzaReti);

const vsp = {
  summary: { totalVehicles: 2, totalServiceHours: 10.5, totalDeadheadKm: 12 },
  solverMetrics: { costEur: 300 },
  costBreakdown: { aggregated: { vcspPenalty: 40 } },
  shifts: [
    { trips: [{ type: "deadhead", deadheadKm: 5, depotLeg: "out" }, { type: "trip", tripId: "a", routeName: "1/4" }, { type: "deadhead", deadheadKm: 7, depotLeg: "in" }] },
    { trips: [{ type: "trip", tripId: "b", routeName: "1/4" }] },
  ],
};
const dss = {
  summary: { totalDriverShifts: 3, totalDailyCost: 600, totalCambi: 2 },
  driverShifts: [
    { type: "intero", workMin: 400, nastroMin: 410, costEuro: 200 },
    { type: "intero", workMin: 380, nastroMin: 380, costEuro: 200 },
    { type: "spezzato", workMin: 420, nastroMin: 620, costEuro: 200 },
    { type: "supplemento", workMin: 90, nastroMin: 90, costEuro: 50 },
  ],
};

describe("i numeri di un piano", () => {
  it("vetture al netto delle penalità d'arco, guida, incasso e margine", () => {
    const m = metricheDelPiano(vsp, dss, (id) => (id === "a" ? 10 : 8));
    expect(m.corse).toBe(2);
    expect(m.vetture).toBe(2);
    expect(m.costoVetture).toBe(260);           // 300 − 40 di penalità inventate
    expect(m.costoTotale).toBe(860);
    expect([m.turni, m.interi, m.spezzati, m.supplementi]).toEqual([3, 2, 1, 1]);
    expect(m.cambi).toBe(2);
    expect(m.kmLinea).toBe(18);
    expect(m.incasso).toBe(Math.round((18 + 12) * 2.6));
    expect(m.margine).toBe(Math.round((18 + 12) * 2.6) - 860);
  });
  it("senza km dei percorsi l'incasso non si inventa", () => {
    const m = metricheDelPiano(vsp, null, null);
    expect(m.incasso).toBeNull();
    expect(m.margine).toBeNull();
    expect(m.turni).toBe(0);
  });
  it("la chiave del piano: progetto, turni macchina, turni guida", () => {
    const u = "11111111-1111-4111-8111-111111111111", v = "22222222-2222-4222-8222-222222222222";
    expect(leggiPiano(`${u}:${v}:${u}`)).toEqual({ ps: u, scenario: v, dss: u });
    expect(leggiPiano(`${u}:${v}`)).toEqual({ ps: u, scenario: v, dss: null });
    expect(leggiPiano(`${u}`)).toBeNull();
    expect(leggiPiano(`${u}:x`)).toBeNull();
  });
});
