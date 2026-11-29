/**
 * Confronto Scenari a piani: le scelte di un progetto, il migliore di una riga,
 * le vittorie di ogni piano.
 */
import { describe, it, expect } from "vitest";
import { scelteDelProgetto, migliore, vittorie, type Riga } from "./confronto-righe";

describe("confronto a piani", () => {
  it("ogni turno guida col suo turno macchina, e il turno macchina da solo", () => {
    const s = scelteDelProgetto([{ id: "sc", name: "337 corse", vetture: 15, operativo: false,
      turniGuida: [{ id: "t32", name: "32 interi", turni: 32 }, { id: "t30", name: "VCSP round 1", turni: 30, operativo: true }] }]);
    expect(s[0]!.gruppo).toBe("337 corse · 15 vetture");
    expect(s[0]!.voci.map((v) => v.valore)).toEqual(["sc|t32", "sc|t30", "sc|"]);
    expect(s[0]!.voci[1]!.etichetta).toBe("VCSP round 1 · 30 turni · in esercizio");
  });
  it("il migliore: per direzione, mai a pari merito, mai sui neutri", () => {
    const r = (valori: (number | null)[], dir: Riga["dir"]): Riga => ({ label: "x", valori, dir, fmt: String });
    expect(migliore(r([21, 15, 15, 16], "down"))).toBeNull();
    expect(migliore(r([21, 15, 16, null], "down"))).toBe(1);
    expect(migliore(r([-5000, -4700, null, null], "up"))).toBe(1);
    expect(migliore(r([1, 2], "neutral"))).toBeNull();
    expect(vittorie([r([38, 32, 31], "down"), r([1, 2, 3], "up"), r([5, 5, 6], "down")], 3)).toEqual([0, 0, 2]);
  });
});
