import { describe, it, expect } from "vitest";
import {
  proiettaInOrdine, posizioniInOrdine, indiceViaSulTracciato, indiceViaPiuEconomico, waypointDelleFermate,
  infoTratti, riquadro, descriviProblema, type LngLat,
} from "./tratti-editor";

// Una linea dritta verso est di 10 tratti da ~120 m (0,0015° di longitudine),
// un vertice ogni 0,0005°: le fermate sono ai vertici 0, 3, 6, … 30.
const LAT = 43.6;
const coords: LngLat[] = Array.from({ length: 31 }, (_, i) => [13.5 + i * 0.0005, LAT]);
const fermate = Array.from({ length: 11 }, (_, k) => ({ lng: 13.5 + k * 0.0015, lat: LAT, stopId: `s${k}` }));

describe("il tratto giusto, anche a metà linea", () => {
  it("le fermate si proiettano sui loro vertici, in ordine", () => {
    expect(proiettaInOrdine(coords, fermate)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30]);
  });

  it("un punto afferrato fra la sesta e la settima fermata entra lì, non nel tratto accanto", () => {
    const proj = posizioniInOrdine(coords, fermate);
    // poco dopo la sesta fermata (vertice 15): le km delle tratte non contano più
    const p: LngLat = [13.5 + 15.2 * 0.0005, LAT + 0.00005];
    expect(indiceViaSulTracciato(coords, proj, fermate, p)).toBe(6);
    // poco prima della sesta fermata: fra la quinta e la sesta
    const q: LngLat = [13.5 + 14.8 * 0.0005, LAT - 0.00005];
    expect(indiceViaSulTracciato(coords, proj, fermate, q)).toBe(5);
  });

  it("dove la linea passa due volte sulla stessa strada vince il tratto selezionato", () => {
    // andata verso est per 6 vertici e ritorno sulla stessa strada
    const andata: LngLat[] = Array.from({ length: 7 }, (_, i) => [13.5 + i * 0.0005, LAT]);
    const giro: LngLat[] = [...andata, ...andata.slice(0, -1).reverse()];
    const wpts = [
      { lng: 13.5, lat: LAT, stopId: "a" },
      { lng: 13.503, lat: LAT, stopId: "b" },
      { lng: 13.5, lat: LAT, stopId: "c" },
    ];
    expect(proiettaInOrdine(giro, wpts)).toEqual([0, 6, 12]);
    const proj = posizioniInOrdine(giro, wpts);
    expect(proj).toEqual([0, 6, 12]);
    const p: LngLat = [13.5012, LAT];
    // senza selezione vince il primo passaggio (andata)
    expect(indiceViaSulTracciato(giro, proj, wpts, p)).toBe(1);
    // col ritorno selezionato il punto entra nel ritorno
    expect(indiceViaSulTracciato(giro, proj, wpts, p, [1, 2])).toBe(2);
  });

  it("con i punti di passaggio già nel tratto, quello nuovo entra fra i due giusti", () => {
    const wpts = [
      fermate[4],
      { lng: 13.5 + 12.5 * 0.0005, lat: LAT },
      { lng: 13.5 + 13.5 * 0.0005, lat: LAT },
      fermate[5],
    ];
    const proj = posizioniInOrdine(coords, wpts);
    expect(proj.map(x => Math.round(x * 10) / 10)).toEqual([12, 12.5, 13.5, 15]);
    const p: LngLat = [13.5 + 13.1 * 0.0005, LAT];
    expect(indiceViaSulTracciato(coords, proj, wpts, p, [0, 3])).toBe(2);
  });
});

describe("il punto di passaggio messo col clic", () => {
  it("entra fra la coppia che allunga meno il giro", () => {
    const wpts = [
      { lng: 13.5, lat: LAT }, { lng: 13.501, lat: LAT }, { lng: 13.502, lat: LAT }, { lng: 13.503, lat: LAT },
    ];
    // a nord del pezzo fra il secondo e il terzo punto
    expect(indiceViaPiuEconomico(wpts, 0, 3, [13.5015, LAT + 0.0003])).toBe(2);
    // limitato al primo pezzo, resta lì
    expect(indiceViaPiuEconomico(wpts, 0, 1, [13.5025, LAT + 0.0003])).toBe(1);
  });
});

describe("i numeri dei tratti per l'elenco", () => {
  it("km, modo e punti di passaggio di ogni tratto", () => {
    const wpts = [
      { stopId: "a" }, { stopId: null }, { stopId: "b", legMode: "manual" as const },
      { stopId: null, legMode: "manual" as const }, { stopId: "c" },
    ];
    const t = infoTratti(wpts, ["a", "b", "c"], [100, 150, 80, 70]);
    expect(t).toEqual([
      { k: 0, range: [0, 2], metri: 250, manuale: false, punti: 1 },
      { k: 1, range: [2, 4], metri: 150, manuale: true, punti: 1 },
    ]);
  });

  it("una fermata senza waypoint non fa saltare i tratti dopo", () => {
    expect(waypointDelleFermate([{ stopId: "a" }, { stopId: "c" }], ["a", "b", "c"])).toEqual([0, -1, -1]);
    const t = infoTratti([{ stopId: "a" }, { stopId: "c" }], ["a", "b", "c"], null);
    expect(t.map(x => x.range)).toEqual([null, null]);
  });
});

describe("lo zoom sul tratto e le parole del controllo", () => {
  it("il riquadro di un punto solo non è vuoto", () => {
    const r = riquadro([[13.5, LAT]]);
    expect(r).not.toBeNull();
    expect(r![1][0] - r![0][0]).toBeGreaterThan(0);
  });

  it("un giro si dice coi km in più e la linea da cui ricalcare", () => {
    const d = descriviProblema({ problema: "giro", metri: 1250, metriRetta: 500, suggerita: { linea: "21", metri: 600 } });
    expect(d?.breve).toBe("giro +0,65 km");
    expect(d?.lunga).toContain("linea 21");
    expect(descriviProblema({ problema: null, metri: 10, metriRetta: 10 })).toBeNull();
  });
});
