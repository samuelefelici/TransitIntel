/**
 * L'orario-percorso del piano: la corsa tipica di ogni linea e verso,
 * programmato contro osservato — collaudo delle regole (senza database).
 */
import { describe, it, expect } from "vitest";
import { Osservato, secondi, type FermataCorsa } from "../lib/percorrenze-reali";
import { orarioPercorso, type CorsaDiLinea } from "../lib/orario-percorso";

const F = (id: string, nome: string, ora: string): FermataCorsa => ({
  stopId: id, gtfsId: `g${id}`, nome, clusterId: null, lat: null, lon: null,
  arrivoS: secondi(ora), partenzaS: secondi(ora),
});
const corsa = (id: string, linea: string, direzione: number, variante: string, fermate: FermataCorsa[]): CorsaDiLinea => ({
  tripId: id, variantId: variante, direzione, linea, colore: "#112233", variante: `percorso ${variante}`, fermate,
});
const stat = (medianaS: number, n = 20) => ({ n, giorni: 6, medianaS, p85S: medianaS + 30 });

/* Andata A→B→C in 10′ (4′ + 6′); il reale ci mette 5′ e 7′30″. */
const andata = (id: string, h: string) => corsa(id, "7", 0, "v7a", [
  F("a", "Capolinea Nord", `${h}:00`), F("b", "Piazza Centrale", `${h}:04`), F("c", "Capolinea Sud", `${h}:10`),
]);

describe("orario-percorso", () => {
  it("cumula programmato e reale fermata per fermata, e dà lo scarto al capolinea", () => {
    const oss = new Osservato();
    oss.aggiungi("ga", "gb", null, stat(300));
    oss.aggiungi("gb", "gc", null, stat(450));
    const [v] = orarioPercorso([andata("t1", "08"), andata("t2", "09")], oss);
    expect(v.linea).toBe("7");
    expect(v.punti.map(p => [p.fermata, p.progS, p.realeS, p.osservato])).toEqual([
      ["Capolinea Nord", 0, 0, true],
      ["Piazza Centrale", 240, 300, true],
      ["Capolinea Sud", 600, 750, true],
    ]);
    expect(v.progTotS).toBe(600);
    expect(v.realeTotS).toBe(750);
    expect(v.scartoS).toBe(150);
    expect(v.coperturaPct).toBe(100);
    expect(v.corse).toBe(2);
    expect(v.da).toBe("Capolinea Nord");
    expect(v.a).toBe("Capolinea Sud");
  });

  it("un tratto senza dati (o con pochi campioni) vale l'orario e il punto si dichiara non osservato", () => {
    const oss = new Osservato();
    oss.aggiungi("ga", "gb", null, stat(300));
    oss.aggiungi("gb", "gc", null, stat(900, 3));   // sotto i campioni minimi
    const [v] = orarioPercorso([andata("t1", "08")], oss);
    expect(v.punti.map(p => p.realeS)).toEqual([0, 300, 660]);
    expect(v.punti.map(p => p.osservato)).toEqual([true, true, false]);
    expect(v.coperturaPct).toBe(50);
    expect(v.scartoS).toBe(60);
  });

  it("per ogni verso disegna il percorso con più corse; le linee in ordine naturale", () => {
    const oss = new Osservato();
    const breve = (id: string) => corsa(id, "7", 0, "v7b", [F("a", "Capolinea Nord", "10:00"), F("b", "Piazza Centrale", "10:04")]);
    const ritorno = corsa("r1", "7", 1, "v7r", [F("c", "Capolinea Sud", "08:15"), F("a", "Capolinea Nord", "08:25")]);
    const dieci = corsa("x1", "10", 0, "v10", [F("d", "Fermata Uno", "07:00"), F("e", "Fermata Due", "07:05")]);
    const due = corsa("y1", "2", 0, "v2", [F("d", "Fermata Uno", "07:00"), F("e", "Fermata Due", "07:05")]);
    const versi = orarioPercorso([dieci, andata("t1", "08"), breve("b1"), andata("t2", "09"), ritorno, due], oss);
    expect(versi.map(v => `${v.linea}/${v.direzione}`)).toEqual(["2/0", "7/0", "7/1", "10/0"]);
    const a7 = versi.find(v => v.linea === "7" && v.direzione === 0)!;
    expect(a7.variante).toBe("percorso v7a");
    expect(a7.corse).toBe(2);
    expect(a7.corseDelVerso).toBe(3);
    expect(a7.coperturaPct).toBe(0);
    expect(a7.scartoS).toBe(0);   // senza dati il reale coincide con l'orario
  });

  it("le corse con una fermata sola non fanno un verso", () => {
    const oss = new Osservato();
    expect(orarioPercorso([corsa("z", "9", 0, "v9", [F("a", "Capolinea Nord", "08:00")])], oss)).toEqual([]);
  });
});
