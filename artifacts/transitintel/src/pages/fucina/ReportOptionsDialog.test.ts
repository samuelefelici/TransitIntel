/**
 * La relazione racconta UN turno guida: dallo scenario dei turni macchina si
 * propone il più recente salvato, e l'elenco delle linee resta quello delle
 * corse vere (niente fuorilinea).
 */
import { describe, it, expect } from "vitest";
import { lineeDelPiano, turnoGuidaProposto } from "./ReportOptionsDialog";

describe("relazione: quale turno guida", () => {
  it("propone il più recente salvato", () => {
    expect(turnoGuidaProposto([
      { id: "a", name: "30 turni", createdAt: "2026-11-28T18:00:58Z" },
      { id: "b", name: "32 interi", createdAt: "2026-11-29T11:55:53Z" },
      { id: "c", name: "31 turni", createdAt: "2026-11-28T19:18:22Z" },
    ])).toBe("b");
  });
  it("senza turni guida salvati non propone niente", () => {
    expect(turnoGuidaProposto([])).toBeNull();
    expect(turnoGuidaProposto(null)).toBeNull();
  });
});

describe("relazione: le linee del piano", () => {
  it("solo le corse, in ordine di quadro orario", () => {
    const turni = [{ trips: [
      { type: "deadhead", routeName: "Uscita Ancona (1.2 km)" },
      { type: "trip", routeId: "r3", routeName: "30" },
      { type: "trip", routeId: "r1", routeName: "1/4" },
      { type: "trip", routeName: "Vuoto (2.1 km)" },
      { type: "trip", routeId: "r2", routeName: "3" },
    ] }];
    expect(lineeDelPiano(turni)).toEqual(["1/4", "3", "30"]);
  });
});
