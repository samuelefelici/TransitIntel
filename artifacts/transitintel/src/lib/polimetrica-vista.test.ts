import { describe, it, expect } from "vitest";
import {
  caselleCheNonTornano, fasceDalCapolinea, matriceBigliettazione, nodiDelPercorso, nodoDi, puntiCheTornanoIndietro, riassuntoVista, righePerCoppia,
} from "./polimetrica-vista";
import type { PuntoUfficiale, RigaUfficiale } from "./polimetrica-confronto";
import type { FasciaKm } from "./fasce-km";

/* dati inventati: quattro fasce da 6 km */
const FASCE: FasciaKm[] = [6, 12, 18, 24].map((a, i) => ({ fascia: i + 1, kmFrom: a - 6, kmTo: a, price: 1 + i }));

const punto = (ordine: number, codice: string, nome: string, km: number, nodo: string | null = null): PuntoUfficiale => ({ ordine, codice, nome, nodo, km });
const riga = (da: string, a: string, km: number | null, fascia: number | null, altro: Partial<RigaUfficiale> = {}): RigaUfficiale =>
  ({ percorso: "1", direzione: "A", da, a, km, tariffario: "EXT", fascia, forzata: false, ...altro });

/*
 * Borgo Alto (0) · Borgo scuole (0,4, fa capo a Borgo Alto) · Ponte Nuovo (5) · Molino (9) · Fornace (14).
 * Le righe sono fra i nodi: 100 Borgo Alto, 200 Ponte Nuovo, 300 Molino, 400 Fornace.
 */
const PUNTI: PuntoUfficiale[] = [
  punto(1, "100", "Borgo Alto", 0),
  punto(2, "110", "Borgo scuole", 0.4, "100"),
  punto(3, "200", "Ponte Nuovo", 5),
  punto(4, "300", "Molino", 9),
  punto(5, "400", "Fornace", 14),
];
const PERCORSO = { percorso: "1", direzione: "A", punti: PUNTI };

describe("i nodi del percorso", () => {
  it("una località fa capo al suo nodo; senza nodo è nodo di sé stessa", () => {
    expect(nodoDi({ codice: "110", nodo: "100" })).toBe("100");
    expect(nodoDi({ codice: "110", nodo: null })).toBe("110");
    expect(nodoDi({ codice: "110", nodo: "  " })).toBe("110");
  });

  it("raccoglie le località sotto il loro nodo, nell'ordine del percorso", () => {
    const nodi = nodiDelPercorso([...PUNTI].reverse());
    expect(nodi.map((n) => n.nodo)).toEqual(["100", "200", "300", "400"]);
    expect(nodi[0]!.localita.map((x) => x.codice)).toEqual(["100", "110"]);
    expect(nodi[0]!.km).toBe(0);
  });

  it("i km e il nome del nodo sono quelli del suo punto, anche se prima passa una località che fa capo a lui", () => {
    const nodi = nodiDelPercorso([punto(1, "110", "Borgo scuole", 0, "100"), punto(2, "100", "Borgo Alto", 0.4), punto(3, "200", "Ponte Nuovo", 5)]);
    expect(nodi[0]).toMatchObject({ nodo: "100", nome: "Borgo Alto", km: 0.4, punto: 2, ripassa: false });
  });

  it("un nodo che torna dopo altri nodi vale al primo passaggio, e lo dice", () => {
    const nodi = nodiDelPercorso([
      punto(1, "110", "Borgo scuole", 0, "100"), punto(2, "200", "Ponte Nuovo", 3), punto(3, "100", "Borgo Alto", 6),
    ]);
    expect(nodi.map((n) => n.nodo)).toEqual(["100", "200"]);
    expect(nodi[0]).toMatchObject({ km: 0, punto: 1, ripassa: true, nome: "Borgo scuole" });
  });
});

describe("le righe di un percorso", () => {
  it("prende le sue e quelle per tutti; la sua vale di più", () => {
    const righe = [
      riga("100", "200", 5, 1, { percorso: "", direzione: "" }),
      riga("100", "200", 5, 2),
      riga("100", "300", 9, 2, { percorso: "", direzione: "" }),
      riga("100", "400", 14, 3, { direzione: "B" }),
    ];
    const m = righePerCoppia(PERCORSO, righe);
    expect(m.get("100\u0000200")?.fascia).toBe(2);
    expect(m.get("100\u0000300")?.fascia).toBe(2);
    expect(m.has("100\u0000400")).toBe(false);
  });
});

describe("la matrice della bigliettazione", () => {
  const RIGHE: RigaUfficiale[] = [
    riga("100", "200", 5, 1),            // giusta
    riga("100", "300", 9, 1),            // 9 km sono fascia 2: fascia sbagliata
    riga("100", "400", 14, 3),           // giusta
    riga("200", "300", 4, 2, { forzata: true }), // scritta a mano, 4 km sono fascia 1
    riga("300", "200", 99, null),        // al contrario: la coppia 200-300 ha già la sua riga
    riga("200", "400", 7.5, 2),          // i punti dicono 9 km: km diversi, ma la fascia dei suoi km torna
    // 300-400: manca
  ];
  const m = matriceBigliettazione(PERCORSO, RIGHE, FASCE);
  const cella = (da: string, a: string) => m.celle.flat().find((c) => c.da.nodo === da && c.a.nodo === a)!;

  it("ha una casella per ogni coppia di nodi, a gradoni", () => {
    expect(m.nodi).toHaveLength(4);
    expect(m.celle.map((r) => r.length)).toEqual([0, 1, 2, 3]);
  });

  it("dice cosa non torna in ogni casella", () => {
    expect(cella("100", "200").problemi).toEqual([]);
    expect(cella("100", "300")).toMatchObject({ fascia: 1, fasciaDeiKm: 2, problemi: ["fascia"] });
    expect(cella("100", "400").problemi).toEqual([]);
    expect(cella("200", "300")).toMatchObject({ fascia: 2, fasciaDeiKm: 1, problemi: ["forzata"] });
    expect(cella("200", "400")).toMatchObject({ kmPunti: 9, fascia: 2, fasciaDeiKm: 2, problemi: ["km"] });
    expect(cella("300", "400")).toMatchObject({ riga: null, kmPunti: 5, fasciaDeiKm: 1, problemi: ["manca"] });
  });

  it("una riga al contrario vale per la coppia", () => {
    const solo = matriceBigliettazione(PERCORSO, [riga("200", "100", 5, 1)], FASCE);
    expect(solo.celle[1]![0]!.riga?.fascia).toBe(1);
  });

  it("una riga senza fascia è spenta, e i suoi km si guardano lo stesso", () => {
    const spenta = matriceBigliettazione(PERCORSO, [riga("100", "200", 8, 0)], FASCE).celle[1]![0]!;
    expect(spenta.problemi).toEqual(["spenta", "km"]);
  });

  it("i km sotto i 100 metri di differenza tornano", () => {
    const quasi = matriceBigliettazione(PERCORSO, [riga("100", "200", 5.09, 1)], FASCE).celle[1]![0]!;
    expect(quasi.problemi).toEqual([]);
  });

  it("senza le fasce dell'azienda non giudica le fasce, ma i km sì", () => {
    const senza = matriceBigliettazione(PERCORSO, RIGHE, []);
    expect(senza.celle.flat().find((c) => c.da.nodo === "100" && c.a.nodo === "300")!.problemi).toEqual([]);
    expect(senza.celle.flat().find((c) => c.da.nodo === "200" && c.a.nodo === "400")!.problemi).toEqual(["km"]);
  });

  it("riassume e mette in fila quello che non torna", () => {
    const r = riassuntoVista(m, PUNTI);
    expect(r).toMatchObject({ nodi: 4, localita: 5, coppie: 6, coerenti: 2, indietro: 0 });
    expect(r.perProblema).toEqual({ fascia: 1, manca: 1, spenta: 0, km: 1, forzata: 1 });
    expect(caselleCheNonTornano(m).map((c) => `${c.da.nodo}-${c.a.nodo}`)).toEqual(["100-300", "200-300", "200-400", "300-400"]);
    expect(caselleCheNonTornano(m, "manca").map((c) => `${c.da.nodo}-${c.a.nodo}`)).toEqual(["300-400"]);
  });
});

describe("i punti", () => {
  it("trova i punti coi km più bassi di quello prima", () => {
    const storti = [punto(1, "100", "A", 0), punto(2, "200", "B", 6), punto(3, "300", "C", 4), punto(4, "400", "D", 8)];
    expect(puntiCheTornanoIndietro(storti).map((x) => x.codice)).toEqual(["300"]);
  });

  it("dà la fascia di ogni punto contata dal primo", () => {
    const spostati = PUNTI.map((x) => ({ ...x, km: x.km + 2 }));
    expect(fasceDalCapolinea(spostati, FASCE)).toEqual([1, 1, 1, 2, 3]);
    expect(fasceDalCapolinea(PUNTI, [])).toEqual([null, null, null, null, null]);
  });
});
