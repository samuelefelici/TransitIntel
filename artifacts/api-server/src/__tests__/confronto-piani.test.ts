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
  it("i costi con le tariffe uniche, il costo dichiarato a parte, incasso e margine", () => {
    const m = metricheDelPiano(vsp, dss, (id) => (id === "a" ? 10 : 8));
    expect(m.corse).toBe(2);
    expect(m.vetture).toBe(2);
    // 2 mezzi da 12 m (42 € l'uno) + 18 km in linea × 0,95 + 12 km a vuoto × 0,80
    expect(m.costoVetture).toBe(Math.round(84 + 18 * 0.95 + 12 * 0.8));
    // 1.290 minuti di lavoro a 27 €/ora, più l'indennità del supplemento
    expect(m.costoGuida).toBe(Math.round(1290 * 27 / 60 + 18));
    expect(m.costoTotale).toBe(709);
    // quello che il calcolo aveva salvato: vetture al netto delle penalità d'arco (300 − 40) + guida (600)
    expect(m.costoDichiarato).toBe(860);
    expect([m.turni, m.interi, m.spezzati, m.supplementi, m.persone]).toEqual([3, 2, 1, 1, 4]);
    expect(m.cambi).toBe(2);
    expect(m.kmLinea).toBe(18);
    // la rete di prova paga anche i vuoti: i 12 km a vuoto sono incasso
    expect(m.kmVuotoPagati).toBe(12);
    expect(m.incasso).toBe(Math.round((18 + 12) * 2.6));
    expect(m.margine).toBe(Math.round((18 + 12) * 2.6 - 709.2));
    expect([m.kmPerPersona, m.kmPerVettura]).toEqual([4.5, 9]);
    expect(m.costoPerKm).toBeCloseTo(709.2 / 18, 2);
    expect(m.marginePerKm).toBeCloseTo((78 - 709.2) / 18, 2);
    expect(m.kmStimati).toBe(false);
  });

  it("i turni importati dal file dell'azienda: la stima vecchia comprende gli autisti, i turni guida non hanno costo", () => {
    // come li salva l'import (turni-esistenti): costs.totalDailyCost con dentro gli autisti, nessun costEuro
    const importati = {
      summary: { totalVehicles: 1, totalServiceHours: 6, totalDeadheadKm: 4 },
      costs: { vehicleTotalCost: 150, driverCost: 170, totalDailyCost: 335 },
      shifts: [{ vehicleType: "10m", totalDeadheadKm: 4, depotReturns: 1,
        trips: [{ type: "trip", tripId: "a", routeName: "1/4", departureMin: 420, arrivalMin: 460 }] }],
    };
    const turni = { summary: { totalDriverShifts: 1, totalCambi: 0 }, driverShifts: [{ type: "intero", workMin: 450, nastroMin: 450 }] };
    const m = metricheDelPiano(importati, turni, () => 12);
    // vetture: 32 € il 10 m + 12 km × 0,75 + 4 km × 0,65 + un rientro da 15 €
    expect(m.costoVetture).toBe(Math.round(32 + 12 * 0.75 + 4 * 0.65 + 15));
    // guida: 450 minuti a 27 €/ora + il 30% sui 15 minuti oltre il tetto di 7h15 (prima valeva zero)
    expect(m.costoGuida).toBe(Math.round(450 * 0.45 + 15 * 0.45 * 0.3));
    // senza costo dei turni guida non c'è un costo dichiarato da mettere accanto
    expect(m.costoDichiarato).toBeNull();
  });

  it("il carico di lavoro dei turni guida, con la stessa regola della relazione", () => {
    // un turno a staffetta: dodici corse dalle 07:55 alle 13:54 con soste di 1–3′, 6h31 di lavoro
    const corse = [[475, 505], [508, 534], [535, 565], [568, 594], [595, 625], [628, 654],
      [655, 685], [688, 714], [715, 745], [748, 774], [775, 805], [808, 834]];
    const staffetta = { type: "intero", workMin: 391, nastroMin: 391, nastroStartMin: 453, nastroEndMin: 844,
      riprese: [{ trips: corse.map(([a, b]) => ({ departureMin: a, arrivalMin: b })) }] };
    const m = metricheDelPiano(vsp, { summary: {}, driverShifts: [staffetta] }, null);
    expect([m.caricoMedio, m.caricoMax, m.turniPesanti, m.turniLeggeri]).toEqual([84, 84, 1, 0]);
    expect(m.quotaGuida).toBeCloseTo(85.9, 1);
    expect([m.guidaSenzaScendereMax, m.turniOltre2hSenzaScendere, m.senzaPausaMax]).toEqual([359, 1, 359]);
    // senza turni guida il carico non c'è (null, non zero)
    const solo = metricheDelPiano(vsp, null, null);
    expect([solo.caricoMedio, solo.turniPesanti, solo.guidaSenzaScendereMax]).toEqual([null, null, null]);
  });

  it("senza percorsi delle corse: km stimati dalla durata, e lo si dice", () => {
    const v = { summary: { totalVehicles: 1 }, shifts: [{ vehicleType: "12m", trips: [{ type: "trip", tripId: "x", departureMin: 600, arrivalMin: 660 }] }] };
    const m = metricheDelPiano(v, null, null);
    expect(m.kmStimati).toBe(true);
    expect(m.costoVetture).toBe(Math.round(42 + 18 * 0.95));   // un'ora a 18 km/h
    expect(m.kmPerVettura).toBe(18);
    expect(m.persone).toBe(0);
    expect(m.costoGuidaPerKm).toBeNull();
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
