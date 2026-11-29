/**
 * Il nome di una linea dentro i turni salvati: si cambia solo l'etichetta.
 * Le forme sono quelle che i turni salvano davvero: la corsa di un turno
 * macchina (routeId + routeName), la ripresa di un turno guida con l'elenco
 * delle linee, la corsa dei turni importati (linea), lo spostamento proposto
 * dalla sonda (tripId + routeName), un avviso in prosa.
 */
import { describe, it, expect } from "vitest";
import { rinominaLinea, sommaDove, leggiRichiestaRinomina, nominaComeParola } from "../lib/nome-linea-nei-turni";

const LINEA = "5152d863-0000-4000-8000-000000000001";
const ALTRA = "5152d863-0000-4000-8000-000000000002";
const r = { routeId: LINEA, prima: "12", dopo: "19", lungoPrima: "LINEA 12  CENTRO - OSPEDALE", lungoDopo: "LINEA 19 CENTRO - OSPEDALE" };

const turnoMacchina = () => ({
  shifts: [{
    vehicleId: "12",
    trips: [
      { type: "trip", tripId: "t1", routeId: LINEA, routeName: "12", departureTime: "07:12:00", durationMin: 12 },
      { type: "trip", tripId: "t2", routeId: ALTRA, routeName: "30", departureTime: "08:00:00" },
      { type: "deadhead", tripId: "", routeId: "", routeName: "↝ Vuoto (1.2 km)" },
    ],
  }],
  summary: { totalTrips: 2, perLinea: { "12": { corse: 1 }, "30": { corse: 1 } } },
  advisories: [{ description: "Il turno 3 serve 4 corse di linea 12 con un 10m", action: "Rimpacchettare" }],
  routes: [{ routeId: LINEA, routeName: "12 ", routeLongName: "LINEA 12  CENTRO - OSPEDALE" }],
});

describe("rinominaLinea", () => {
  it("cambia le etichette della linea e nient'altro", () => {
    const prima = turnoMacchina();
    const e = rinominaLinea(prima, r);
    const v = e.valore as ReturnType<typeof turnoMacchina>;
    expect(v.shifts[0].trips[0]).toEqual({ ...prima.shifts[0].trips[0], routeName: "19" });
    expect(v.shifts[0].trips[1].routeName).toBe("30");
    expect(v.shifts[0].trips[2].routeName).toBe("↝ Vuoto (1.2 km)");
    // la vettura «12» non è una linea: resta
    expect(v.shifts[0].vehicleId).toBe("12");
    expect(v.summary.perLinea).toEqual({ "19": { corse: 1 }, "30": { corse: 1 } });
    expect(v.routes[0]).toEqual({ routeId: LINEA, routeName: "19", routeLongName: "LINEA 19 CENTRO - OSPEDALE" });
    // il testo dell'avviso non si riscrive: si conta
    expect(v.advisories[0].description).toBe(prima.advisories[0].description);
    expect(e.citazioni).toBe(1);
    expect(e.esempi[0]).toContain("advisories[].description");
    expect(e.cambi).toBe(4);
    expect(e.dove).toEqual({
      "shifts[].trips[].routeName": 1, "summary.perLinea{linea}": 1,
      "routes[].routeName": 1, "routes[].routeLongName": 1,
    });
    // l'originale non cambia
    expect(prima.shifts[0].trips[0].routeName).toBe("12");
  });

  it("le riprese dei turni guida, le corse importate e gli spostamenti della sonda", () => {
    const tg = {
      driverShifts: [{ driverId: "A001", riprese: [{ trips: [{ tripId: "t1", routeId: LINEA, routeName: "12" }] }] }],
      dutyList: [{ id: "A001", pieces: [{ lines: ["12", "30"], trips: 3 }] }],
      gtfs: [{ tripId: "t1", codice: "C1", linea: "12", partenza: 432 }],
      probe: { timeShifts: [{ tripId: "t1", routeName: "12", deltaMin: 2 }] },
    };
    const e = rinominaLinea(tg, r);
    const v = e.valore as typeof tg;
    expect(v.driverShifts[0].riprese[0].trips[0].routeName).toBe("19");
    expect(v.dutyList[0].pieces[0].lines).toEqual(["19", "30"]);
    expect(v.gtfs[0].linea).toBe("19");
    expect(v.probe.timeShifts[0].routeName).toBe("19");
    expect(v.driverShifts[0].driverId).toBe("A001");
    expect(e.cambi).toBe(4);
  });

  it("un oggetto di un'altra linea con lo stesso nome non si tocca", () => {
    const e = rinominaLinea({ trips: [{ routeId: ALTRA, routeName: "12", lines: ["12"] }] }, r);
    expect(e.cambi).toBe(0);
    expect(e.altreLinee).toBe(1);
    expect((e.valore as any).trips[0]).toEqual({ routeId: ALTRA, routeName: "12", lines: ["12"] });
  });

  it("maiuscole e spazi non contano; un nome che contiene il vecchio no", () => {
    const e = rinominaLinea({ a: { routeName: " 12 " }, b: { routeName: "12/3" }, c: { routeName: "112" } }, r);
    expect(e.valore).toEqual({ a: { routeName: "19" }, b: { routeName: "12/3" }, c: { routeName: "112" } });
    const l = rinominaLinea({ routeName: "cd" }, { routeId: LINEA, prima: "C.D.", dopo: "CD" });
    expect(l.cambi).toBe(0);
    expect(rinominaLinea({ routeName: "c.d." }, { routeId: LINEA, prima: "C.D.", dopo: "CD" }).valore).toEqual({ routeName: "CD" });
  });

  it("solo il nome lungo: gli spazi dentro contano, e rifatto non cambia più niente", () => {
    const solo = { routeId: LINEA, prima: "12", dopo: "19", lungoPrima: "LINEA 19 CENTRO", lungoDopo: "LINEA 19  CENTRO" };
    const e = rinominaLinea({ routes: [{ routeId: LINEA, routeName: "19", routeLongName: "LINEA 19 CENTRO" }] }, solo);
    expect(e.cambi).toBe(1);
    expect((e.valore as any).routes[0]).toEqual({ routeId: LINEA, routeName: "19", routeLongName: "LINEA 19  CENTRO" });
    expect(rinominaLinea(e.valore, solo).cambi).toBe(0);
  });

  it("niente da fare: stesso nome, valori vuoti, nomi assenti", () => {
    expect(rinominaLinea({ routeName: "12" }, { ...r, dopo: "12" }).cambi).toBe(0);
    expect(rinominaLinea(null, r)).toMatchObject({ valore: null, cambi: 0 });
    expect(rinominaLinea({ x: 12, routeName: 12 }, r).cambi).toBe(0);
  });

  it("sommaDove somma per percorso, dal più frequente", () => {
    expect(sommaDove([{ dove: { a: 1, b: 3 } }, { dove: { a: 4 } }])).toEqual({ a: 5, b: 3 });
    expect(Object.keys(sommaDove([{ dove: { a: 1, b: 3 } }]))).toEqual(["b", "a"]);
  });
});

describe("nominaComeParola", () => {
  it("il nome come parola a sé, non dentro un altro nome", () => {
    expect(nominaComeParola("Corse di linea 12 con un 10m", "12")).toBe(true);
    expect(nominaComeParola("12 corse", "12")).toBe(true);
    expect(nominaComeParola("linee 30, 12", "12")).toBe(true);
    expect(nominaComeParola("linea 112 e 12/3", "12")).toBe(false);
    expect(nominaComeParola("la linea c.d. al mattino", "C.D.")).toBe(true);
    expect(nominaComeParola("niente", "")).toBe(false);
  });
});

describe("leggiRichiestaRinomina", () => {
  it("vuole il nome di prima; applica solo se è true", () => {
    expect(leggiRichiestaRinomina({})).toMatchObject({ ok: false });
    expect(leggiRichiestaRinomina({ nomePrima: "  12 " })).toEqual({ ok: true, nomePrima: "12", nomeLungoPrima: null, applica: false });
    expect(leggiRichiestaRinomina({ nomePrima: "12", applica: "true" })).toMatchObject({ applica: false });
    expect(leggiRichiestaRinomina({ nomePrima: "12", nomeLungoPrima: "LINEA 12", applica: true }))
      .toEqual({ ok: true, nomePrima: "12", nomeLungoPrima: "LINEA 12", applica: true });
    expect(leggiRichiestaRinomina({ nomePrima: "x".repeat(41) })).toMatchObject({ ok: false });
  });
});
