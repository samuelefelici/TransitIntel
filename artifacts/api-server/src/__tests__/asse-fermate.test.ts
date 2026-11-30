import { describe, it, expect } from "vitest";
import { ancoraAllAsse, proiettaSuSpezzata, trattePerTappe, indiciInOrdine, metri, type LngLat } from "../lib/asse-fermate";

// Una strada principale dritta verso est e una traversa che sale a nord a metà.
const LAT = 43.6;
const principale: LngLat[] = [[13.5, LAT], [13.505, LAT], [13.51, LAT]];

describe("le fermate fuori asse tornano sulla strada principale", () => {
  it("una fermata a 28 m dalla strada, più vicina alla traversa, si aggancia alla principale", () => {
    const fermata: LngLat = [13.5052, LAT + 0.00025];
    // la traversa è più vicina: lo snap stradale la sceglierebbe
    expect(metri(fermata, [13.505, LAT + 0.00025])).toBeLessThan(metri(fermata, [13.5052, LAT]));
    const punti: LngLat[] = [[13.5, LAT], fermata, [13.51, LAT]];
    // raggio di default (30 m, come la verifica del tracciato)
    const e = ancoraAllAsse(punti, [false, true, false], () => principale);
    expect(e.spostate).toEqual([{ indice: 1, metri: 28 }]);
    expect(e.punti[1][1]).toBeCloseTo(LAT, 6);
    expect(e.punti[1][0]).toBeCloseTo(13.5052, 6);
    // gli altri punti non si toccano
    expect(e.punti[0]).toEqual(punti[0]);
    expect(e.punti[2]).toEqual(punti[2]);
  });

  it("una fermata lontana dalla strada resta dov'è: il bus devia davvero per servirla", () => {
    const punti: LngLat[] = [[13.5, LAT], [13.5052, LAT + 0.001], [13.51, LAT]];
    const e = ancoraAllAsse(punti, [false, true, false], () => principale, 40);
    expect(e.spostate).toEqual([]);
    expect(e.lontane).toEqual([{ indice: 1, metri: 111 }]);
    expect(e.punti[1]).toEqual(punti[1]);
  });

  it("i punti di passaggio, le fermate di testa e di coda e quelle senza strada non si spostano", () => {
    const punti: LngLat[] = [[13.5, LAT + 0.0002], [13.503, LAT + 0.0001], [13.51, LAT + 0.0002]];
    const e = ancoraAllAsse(punti, [true, false, true], () => principale, 40);
    expect(e.punti).toEqual(punti);
    const senza = ancoraAllAsse(punti, [false, true, false], () => null, 40);
    expect(senza.punti).toEqual(punti);
  });
});

describe("la strada passante dal percorso a tappe", () => {
  it("il percorso si divide nelle tratte fra tappe consecutive", () => {
    const geom: LngLat[] = [[13.5, LAT], [13.502, LAT], [13.504, LAT], [13.506, LAT], [13.508, LAT]];
    const tratte = trattePerTappe(geom, [[13.5, LAT], [13.504, LAT], [13.508, LAT]]);
    expect(tratte).toEqual([geom.slice(0, 3), geom.slice(2, 5)]);
  });

  it("andata e ritorno sulla stessa strada: ogni tappa sul suo passaggio", () => {
    const andata: LngLat[] = [[13.5, LAT], [13.502, LAT], [13.504, LAT]];
    const geom: LngLat[] = [...andata, [13.502, LAT], [13.5, LAT]];
    expect(indiciInOrdine(geom, [[13.5, LAT], [13.504, LAT], [13.5, LAT]])).toEqual([0, 2, 4]);
  });

  it("la proiezione dà il punto della strada più vicino", () => {
    const pr = proiettaSuSpezzata([13.5031, LAT - 0.0001], principale)!;
    expect(pr.punto[1]).toBeCloseTo(LAT, 7);
    expect(Math.round(pr.metri)).toBe(11);
  });
});
