/**
 * Il carico di lavoro dei turni guida (lib/carico-turni.ts) sui casi comuni con
 * scripts/carico_turni.py: le due implementazioni devono dare gli stessi numeri,
 * così il Confronto Scenari e la relazione dello stesso piano non si contraddicono.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { caricoDelTurno, caricoDelPiano, classeDelCarico } from "../lib/carico-turni";

const CASI = JSON.parse(readFileSync(
  resolve(__dirname, "../../../../scripts/tests/fixtures/carico_turni_casi.json"), "utf-8",
)) as { casi: { nome: string; turno: unknown; atteso: any }[]; piano: Record<string, unknown> };

describe("il carico di un turno, sui casi comuni con la relazione", () => {
  for (const caso of CASI.casi) {
    it(caso.nome, () => {
      const k = caricoDelTurno(caso.turno);
      const a = caso.atteso;
      expect([k.indice, k.classe]).toEqual([a.indice, a.classe]);
      expect(k.guida).toBeCloseTo(a.guida, 6);
      expect(k.staffetta).toBeCloseTo(a.staffetta, 6);
      expect(k.senzaPausa).toBeCloseTo(a.senzaPausa, 6);
      expect(k.pause).toBe(a.pause);
      expect(k.quotaGuida).toBeCloseTo(a.quotaGuida, 6);
      for (const [parte, v] of Object.entries(a.punti as Record<string, number>)) {
        expect(k.punti[parte as keyof typeof k.punti]).toBeCloseTo(v, 6);
      }
    });
  }
});

describe("il carico del piano", () => {
  it("gli stessi numeri del riepilogo della relazione", () => {
    const p = caricoDelPiano(CASI.casi.map((c) => c.turno));
    expect(p).not.toBeNull();
    for (const k of ["n", "indiceMedio", "indiceMax", "pesanti", "medi", "leggeri", "quotaGuida",
      "staffettaMax", "senzaPausaMax", "oltre2hSenzaScendere", "oltre4hSenzaPausa"] as const) {
      expect(p![k]).toBeCloseTo(CASI.piano[k] as number, 6);
    }
  });

  it("senza turni guida non c'è un carico da dire", () => {
    expect(caricoDelPiano([])).toBeNull();
    expect(caricoDelPiano(null)).toBeNull();
  });

  it("le soglie delle classi", () => {
    expect([classeDelCarico(59), classeDelCarico(60), classeDelCarico(39), classeDelCarico(40)])
      .toEqual(["medio", "pesante", "leggero", "medio"]);
  });
});
