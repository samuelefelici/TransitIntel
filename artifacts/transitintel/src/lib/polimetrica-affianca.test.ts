import { describe, it, expect } from "vitest";
import { affianca, salvatiPerLinea, testoDegliAbbinati } from "./polimetrica-affianca";
import type { FermataPercorso, RigaPunto } from "./polimetrica-confronto";

/* dati inventati */
const FERMATE: FermataPercorso[] = [
  { stopId: "S1", nome: "Borgo Alto", km: 0 },
  { stopId: "S2", nome: "Borgo Basso", km: 1.1 },
  { stopId: "S3", nome: "Ponte Nuovo", km: 4.8 },
  { stopId: "S4", nome: "Molino", km: 9.6 },
  { stopId: "S5", nome: "Fornace", km: 13.9 },
];
const punto = (ordine: number, nome: string, km: number, fermata: number | null, altro: Partial<RigaPunto> = {}): RigaPunto => {
  const f = fermata == null ? null : FERMATE[fermata]!;
  const kmNuovo = f ? f.km : null;
  return {
    ordine, codice: String(100 * ordine), nome, nodo: String(100 * ordine), kmUfficiale: km,
    fermata: f, kmNuovo, differenza: kmNuovo == null ? null : Math.round((kmNuovo - km) * 1000) / 1000, fuoriOrdine: false, ...altro,
  };
};

describe("le due colonne affiancate", () => {
  it("un punto con la sua fermata sta alla sua altezza: la linea è dritta", () => {
    const a = affianca([punto(1, "Borgo Alto", 0, 0), punto(2, "Ponte Nuovo", 5, 2), punto(3, "Fornace", 14, 4)], FERMATE, 10);
    expect(a.punti.map((p) => p.y)).toEqual([0, 20, 40]);
    expect(a.legami.map((l) => [l.y1, l.y2])).toEqual([[5, 5], [25, 25], [45, 45]]);
    expect(a.altezza).toBe(50);
  });

  it("un punto senza fermata va subito sotto quello prima, senza linea", () => {
    const a = affianca([punto(1, "Borgo Alto", 0, 0), punto(2, "Case Sparse", 2, null), punto(3, "Molino", 9, 3)], FERMATE, 10);
    expect(a.punti.map((p) => p.y)).toEqual([0, 10, 30]);
    expect(a.punti[1]!.stato).toBe("senzaFermata");
    expect(a.legami.map((l) => l.ordine)).toEqual([1, 3]);
  });

  it("le righe non si sovrappongono: se i punti sono più delle fermate, scendono", () => {
    const a = affianca([punto(1, "Borgo Alto", 0, 0), punto(2, "Borgo scuole", 0.3, 0), punto(3, "Borgo Basso", 1, 1)], FERMATE, 10);
    expect(a.punti.map((p) => p.y)).toEqual([0, 10, 20]);
    expect(a.legami.map((l) => [l.y1, l.y2])).toEqual([[5, 5], [15, 5], [25, 15]]);
    expect(a.fermate[0]!.ordini).toEqual([1, 2]);
  });

  it("un punto fuori ordine resta in fila e la linea risale alla sua fermata", () => {
    const a = affianca([punto(1, "Ponte Nuovo", 5, 2), punto(2, "Borgo Basso", 6, 1, { fuoriOrdine: true })], FERMATE, 10);
    expect(a.punti.map((p) => p.y)).toEqual([20, 30]);
    expect(a.legami[1]).toMatchObject({ indice: 1, y1: 35, y2: 15, stato: "fuoriOrdine" });
  });

  it("la fermata si ritrova anche da una copia con lo stesso codice", () => {
    const copia = { ...FERMATE[3]! };
    const a = affianca([{ ...punto(1, "Molino", 9, null), fermata: copia, kmNuovo: 9.6, differenza: 0.6 }], FERMATE, 10);
    expect(a.punti[0]!.indice).toBe(3);
  });

  it("più punti che fermate: l'altezza è quella della colonna più lunga", () => {
    const tanti = Array.from({ length: 8 }, (_, i) => punto(i + 1, `Punto ${i + 1}`, i, null));
    expect(affianca(tanti, FERMATE, 10).altezza).toBe(80);
    expect(affianca([], FERMATE, 10).altezza).toBe(50);
    expect(affianca([], [], 10).altezza).toBe(10);
  });

  it("il riassunto in una frase", () => {
    expect(testoDegliAbbinati(affianca([punto(1, "Borgo Alto", 0, 0)], FERMATE))).toBe("1 punto su 1 con la sua fermata");
    expect(testoDegliAbbinati(affianca([punto(1, "Borgo Alto", 0, 0), punto(2, "Case Sparse", 2, null)], FERMATE))).toBe("1 punto su 2 con la sua fermata");
    expect(testoDegliAbbinati(affianca([punto(1, "Borgo Alto", 0, 0), punto(2, "Molino", 9, 3)], FERMATE))).toBe("2 punti su 2 con la loro fermata");
  });
});

describe("i percorsi salvati di ogni linea", () => {
  it("conta i salvati e il totale, linea per linea", () => {
    const per = salvatiPerLinea([
      { linea: "A1", stato: "salvato" }, { linea: "A1", stato: "proposta" },
      { linea: "B2", stato: "salvato" }, { linea: "B2", stato: "salvato" }, { linea: "C3", stato: "senza" },
    ]);
    expect(Object.fromEntries(per)).toEqual({ A1: { salvati: 1, totale: 2 }, B2: { salvati: 2, totale: 2 }, C3: { salvati: 0, totale: 1 } });
  });
});
