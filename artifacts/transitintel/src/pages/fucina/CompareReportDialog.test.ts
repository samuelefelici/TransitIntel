/**
 * Relazione di confronto: il piano B si sceglie fra tutti i turni guida del
 * progetto tranne A, prima quelli sugli stessi turni macchina.
 */
import { describe, it, expect } from "vitest";
import { sceltePerB } from "./CompareReportDialog";

const scenari = [
  { id: "sc-340", name: "340 corse", turniGuida: [{ id: "t31", name: "31 turni", turni: 31 }] },
  { id: "sc-337", name: "337 corse", turniGuida: [
    { id: "t32", name: "32 turni tutti interi", turni: 32 },
    { id: "t30", name: "30 turni", turni: 30 },
  ] },
];

describe("confronto: le scelte per il piano B", () => {
  it("tutti i turni guida tranne A, prima quelli sugli stessi turni macchina", () => {
    const s = sceltePerB(scenari, { scenarioId: "sc-337", dssId: "t32" });
    expect(s.map(x => x.dssId)).toEqual(["t30", "t31"]);
    expect(s[0]!.stessoScenario).toBe(true);
    expect(s[1]!.stessoScenario).toBe(false);
    expect(s[0]!.etichetta).toBe("30 turni · 30 turni");
  });
  it("senza altri turni guida, niente da scegliere", () => {
    expect(sceltePerB([{ id: "a", name: "A", turniGuida: [{ id: "x", name: "X" }] }], { scenarioId: "a", dssId: "x" })).toEqual([]);
  });
});
