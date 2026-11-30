/**
 * Le vetture nei turni salvati, senza rifarli: tipo di mezzo, pezzo dopo un
 * rientro in deposito su un'altra vettura (o una nuova), corsa su un'altra
 * vettura. Le forme sono quelle che i turni salvano: uscita, corse, rientro a
 * metà giornata (depot), rientro finale; riprese dei turni guida con le corse
 * e i passaggi di vettura in deposito.
 */
import { describe, it, expect } from "vitest";
import { applicaAlleVetture, applicaAiTurniGuida, mezziPerLinea, type LineaDellaCorsa } from "../lib/vetture-nei-turni";
import { leggiRichiesta } from "../lib/vetture-nei-turni-db";

const id = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`;
const corsa = (n: number, linea: string, dep: number, arr: number, da: string, a: string) => ({
  type: "trip", tripId: id(n), routeId: `r-${linea}`, routeName: linea, headsign: null,
  departureTime: `${Math.floor(dep / 60)}:${String(dep % 60).padStart(2, "0")}:00`, arrivalTime: `${Math.floor(arr / 60)}:${String(arr % 60).padStart(2, "0")}:00`,
  departureMin: dep, arrivalMin: arr, firstStopName: da, lastStopName: a,
});
const uscita = (dep: number, arr: number, a: string) => ({ type: "deadhead", tripId: "", routeId: "", routeName: "Uscita Ancona (1.0 Km)", headsign: null, depotLeg: "out",
  departureMin: dep, arrivalMin: arr, departureTime: "", arrivalTime: "", deadheadMin: arr - dep, deadheadKm: 1, firstStopName: "Deposito Ancona", lastStopName: a });
const rientro = (dep: number, arr: number, da: string, km = 2) => ({ type: "deadhead", tripId: "", routeId: "", routeName: `Rientro Ancona (${km.toFixed(1)} Km)`, headsign: null, depotLeg: "in",
  departureMin: dep, arrivalMin: arr, departureTime: "", arrivalTime: "", deadheadMin: arr - dep, deadheadKm: km, firstStopName: da, lastStopName: "Deposito Ancona" });
const deposito = (dep: number, arr: number, da: string, a: string) => ({ type: "depot", tripId: "", routeId: "", routeName: "Rientro Deposito", headsign: null,
  departureMin: dep, arrivalMin: arr, departureTime: "", arrivalTime: "", deadheadMin: 25, deadheadKm: 5, firstStopName: da, lastStopName: a });

const H = (h: number, m = 0) => h * 60 + m;

/**
 * V2 (10 m): linea 2 la mattina, rientro a metà giornata 19:07→19:35, la 93 la sera.
 * V1 (10 m): la 44 fino alle 18:55, rientro alle 19:05.
 * V9 (pollicino): circolari, C.S. che arriva alle 17:45, poi la 11 alle 18:17.
 */
const vetture = () => ({
  summary: { totalVehicles: 3, byType: { "10m": 2, pollicino: 1 }, totalTrips: 7, totalServiceHours: 3, efficiency: 80, downsizedTrips: 0 },
  shifts: [
    { vehicleId: "V2", vehicleType: "10m", category: "urbano", fifoOrder: 2, firstOut: H(7, 30), lastIn: H(21, 12), trips: [
      uscita(H(7, 30), H(7, 40), "PIAZZA CAVOUR"),
      corsa(1, "2", H(7, 40), H(8, 0), "PIAZZA CAVOUR", "MADONNETTA"),
      corsa(2, "C.D.", H(17, 47), H(18, 15), "CAP. CIRCOLARI", "CAP. CIRCOLARI"),
      corsa(3, "2", H(18, 30), H(18, 52), "PIAZZA CAVOUR", "MADONNETTA"),
      deposito(H(19, 7), H(19, 35), "MADONNETTA", "PIAZZA STAMIRA"),
      corsa(4, "93", H(19, 45), H(20, 24), "PIAZZA STAMIRA", "MASSIGNANO"),
      corsa(5, "93", H(20, 25), H(21, 2), "MASSIGNANO", "PIAZZA STAMIRA"),
      rientro(H(21, 2), H(21, 12), "PIAZZA STAMIRA", 1.9),
    ] },
    { vehicleId: "V1", vehicleType: "10m", category: "urbano", fifoOrder: 1, firstOut: H(16, 45), lastIn: H(19, 5), trips: [
      uscita(H(16, 45), H(16, 55), "PIAZZA U.BASSI"),
      corsa(6, "44", H(16, 55), H(18, 55), "PIAZZA U.BASSI", "PIAZZA U.BASSI"),
      rientro(H(18, 55), H(19, 5), "PIAZZA U.BASSI", 2.1),
    ] },
    { vehicleId: "V9", vehicleType: "pollicino", category: "urbano", fifoOrder: 3, firstOut: H(17, 5), lastIn: H(19, 0), trips: [
      uscita(H(17, 5), H(17, 15), "CAP. CIRCOLARI"),
      corsa(7, "C.S.", H(17, 15), H(17, 45), "CAP. CIRCOLARI", "CAP. CIRCOLARI"),
      corsa(8, "11", H(18, 17), H(18, 46), "CAP. CIRCOLARI", "PIAZZA CAVOUR"),
      rientro(H(18, 46), H(19, 0), "PIAZZA CAVOUR", 2),
    ] },
  ],
});

const linee = new Map<string, LineaDellaCorsa>([
  [id(1), { nome: "2", ammesse: ["12m", "10m"], preferita: "12m" }],
  [id(2), { nome: "C.D.", ammesse: ["10m", "pollicino"], preferita: "10m" }],
  [id(3), { nome: "2", ammesse: ["12m", "10m"], preferita: "12m" }],
  [id(4), { nome: "93", ammesse: ["10m", "pollicino"], preferita: "10m" }],
  [id(5), { nome: "93", ammesse: ["10m", "pollicino"], preferita: "10m" }],
  [id(6), { nome: "44", ammesse: ["12m", "10m"], preferita: "12m" }],
  [id(7), { nome: "C.S.", ammesse: ["pollicino", "10m"], preferita: "pollicino" }],
  [id(8), { nome: "11", ammesse: ["pollicino"], preferita: "pollicino" }],
]);

describe("vetture", () => {
  it("un 12 m non passa dove la linea non lo ammette", () => {
    const e = applicaAlleVetture(vetture(), [{ op: "tipo", vettura: "V2", tipo: "12m" }], linee);
    expect(e.errori.join(" ")).toContain("C.D.");
    expect(e.errori.join(" ")).toContain("93");
  });

  it("il pezzo della sera passa alla vettura che è già in deposito, la corsa C.D. al pollicino: poi la V2 può essere un 12 m", () => {
    const e = applicaAlleVetture(vetture(), [
      { op: "pezzo", vettura: "V2", dalle: H(19, 35), verso: "V1" },
      { op: "corsa", tripId: id(2), verso: "V9" },
      { op: "tipo", vettura: "V2", tipo: "12m" },
    ], linee);
    expect(e.errori).toEqual([]);
    const [v2, v1, v9] = e.valore.shifts;
    // V2 finisce al rientro: Madonnetta → deposito 18:52 → 19:07, coi km del rientro dal nodo
    expect(v2.trips.at(-1)).toMatchObject({ type: "deadhead", depotLeg: "in", departureMin: H(18, 52), arrivalMin: H(19, 7), firstStopName: "MADONNETTA", deadheadMin: 15 });
    expect(v2.trips.filter((t: any) => t.type === "trip").map((t: any) => t.routeName)).toEqual(["2", "2"]);
    expect(v2).toMatchObject({ vehicleType: "12m", endMin: H(19, 7), lastIn: H(19, 7), depotReturns: 0, tripCount: 2 });
    // V1: il suo rientro finale diventa un rientro a metà giornata fino all'uscita delle 19:35
    const dep = v1.trips.find((t: any) => t.type === "depot");
    expect(dep).toMatchObject({ departureMin: H(19, 5), arrivalMin: H(19, 35), firstStopName: "PIAZZA U.BASSI", lastStopName: "PIAZZA STAMIRA" });
    expect(v1.trips.filter((t: any) => t.type === "trip").map((t: any) => t.routeName)).toEqual(["44", "93", "93"]);
    expect(v1).toMatchObject({ endMin: H(21, 12), depotReturns: 1, tripCount: 3 });
    // la C.D. sul pollicino, fra la C.S. e la 11
    expect(v9.trips.filter((t: any) => t.type === "trip").map((t: any) => t.routeName)).toEqual(["C.S.", "C.D.", "11"]);
    expect(e.corse.get(id(2))).toEqual({ vehicleId: "V9", vehicleType: "pollicino" });
    expect(e.corse.get(id(4))).toEqual({ vehicleId: "V1", vehicleType: "10m" });
    expect(e.valore.summary).toMatchObject({ totalVehicles: 3, byType: { "12m": 1, "10m": 1, pollicino: 1 } });
    expect(mezziPerLinea(e.valore, linee, new Set(["2", "93"]))).toEqual({ "2": { "12m": 2 }, "93": { "10m": 2 } });
  });

  it("il pezzo può andare su una vettura nuova", () => {
    const e = applicaAlleVetture(vetture(), [{ op: "pezzo", vettura: "V2", dalle: H(19, 35), verso: "V10", tipo: "10m" }], linee);
    expect(e.errori).toEqual([]);
    const nuova = e.valore.shifts.find((s: any) => s.vehicleId === "V10");
    expect(nuova.trips[0]).toMatchObject({ type: "deadhead", depotLeg: "out", departureMin: H(19, 35), arrivalMin: H(19, 45), lastStopName: "PIAZZA STAMIRA" });
    expect(nuova).toMatchObject({ vehicleType: "10m", tripCount: 2, locked: false, fifoOrder: 4 });
    expect(e.valore.summary.totalVehicles).toBe(4);
  });

  it("una vettura che rientra dopo l'uscita del pezzo non lo può prendere", () => {
    const v = vetture();
    v.shifts[1].trips[2] = rientro(H(19, 30), H(19, 40), "PIAZZA U.BASSI");
    const e = applicaAlleVetture(v, [{ op: "pezzo", vettura: "V2", dalle: H(19, 35), verso: "V1" }], linee);
    expect(e.errori.join(" ")).toContain("rientra in deposito alle 19:40");
  });

  it("una corsa attaccata a un fuorilinea non si sposta", () => {
    const e = applicaAlleVetture(vetture(), [{ op: "corsa", tripId: id(1), verso: "V9" }], linee);
    expect(e.errori.join(" ")).toContain("fuorilinea");
  });
});

/** I turni guida: G6 guida la V2 tutto il giorno (sera compresa), G1 la V1, G9 il pollicino. */
const guida = () => ({
  summary: { byType: { intero: 3 } },
  handovers: [],
  driverShifts: [
    { driverId: "G6", type: "intero", riprese: [
      { trips: [1, 2, 3].map(n => ({ ...trip(n), vehicleId: "V2", vehicleType: "10m" })), vehicleIds: ["V2"], vehicleType: "10m" },
      { trips: [4, 5].map(n => ({ ...trip(n), vehicleId: "V2", vehicleType: "10m" })), vehicleIds: ["V2"], vehicleType: "10m" },
    ], handovers: [], vehicleHandoverLabels: [] },
    { driverId: "G1", type: "intero", riprese: [{ trips: [{ ...trip(6), vehicleId: "V1", vehicleType: "10m" }], vehicleIds: ["V1"] }], handovers: [], vehicleHandoverLabels: [] },
    { driverId: "G9", type: "intero", riprese: [{ trips: [7, 8].map(n => ({ ...trip(n), vehicleId: "V9", vehicleType: "pollicino" })), vehicleIds: ["V9"] }], handovers: [], vehicleHandoverLabels: [] },
  ],
});
function trip(n: number) {
  const c = vetture().shifts.flatMap(s => s.trips).find((t: any) => t.tripId === id(n)) as any;
  return { tripId: c.tripId, routeName: c.routeName, departureMin: c.departureMin, arrivalMin: c.arrivalMin, firstStopName: c.firstStopName, lastStopName: c.lastStopName };
}

describe("turni guida", () => {
  const ops = [
    { op: "pezzo" as const, vettura: "V2", dalle: H(19, 35), verso: "V1" },
    { op: "corsa" as const, tripId: id(2), verso: "V9" },
    { op: "tipo" as const, vettura: "V2", tipo: "12m" },
  ];

  it("le corse prendono la vettura nuova, la C.D. passa al conducente del pollicino, nasce il passaggio in deposito", () => {
    const v = applicaAlleVetture(vetture(), ops, linee);
    const g = applicaAiTurniGuida(guida(), v);
    expect(g.errori).toEqual([]);
    const [g6, g1, g9] = g.valore.driverShifts;
    expect(g6.riprese[0].trips.map((t: any) => [t.routeName, t.vehicleId, t.vehicleType])).toEqual([["2", "V2", "12m"], ["2", "V2", "12m"]]);
    expect(g6.riprese[0].vehicleType).toBe("12m");
    expect(g6.riprese[1].vehicleIds).toEqual(["V1"]);
    expect(g9.riprese[0].trips.map((t: any) => t.routeName)).toEqual(["C.S.", "C.D.", "11"]);
    // la V1: G1 la riporta in deposito alle 19:05, G6 la riprende alle 19:35
    expect(g.valore.handovers).toEqual([expect.objectContaining({ vehicleId: "V1", kind: "depot", outgoingDriver: "G1", incomingDriver: "G6", atMin: H(19, 5), takenMin: H(19, 35) })]);
    expect(g1.vehicleHandoverLabels).toEqual(["19:05 · In deposito lascia la vettura V1 al turno G6"]);
    expect(g6.vehicleHandoverLabels).toEqual(["19:35 · In deposito prende la vettura V1 dal turno G1"]);
    expect(g.turni).toEqual(["G1", "G6", "G9"]);
  });

  it("un passaggio in deposito che non vale più si toglie, con le frasi", () => {
    const d = guida();
    // prima: G6 lascia la V2 in deposito a G7, che fa la sera
    d.driverShifts[0].riprese[1].trips = [];
    d.driverShifts.push({ driverId: "G7", type: "intero", riprese: [{ trips: [4, 5].map(n => ({ ...trip(n), vehicleId: "V2", vehicleType: "10m" })), vehicleIds: ["V2"] }],
      handovers: [{ vehicleId: "V2", role: "incoming", otherDriver: "G6", kind: "depot", atMin: H(19, 7), takenMin: H(19, 35), label: "19:35 · In deposito prende la vettura V2 dal turno G6" }],
      vehicleHandoverLabels: ["19:35 · In deposito prende la vettura V2 dal turno G6"] } as any);
    d.driverShifts[0].handovers = [{ vehicleId: "V2", role: "outgoing", otherDriver: "G7", kind: "depot", atMin: H(19, 7), takenMin: H(19, 35), label: "19:07 · In deposito lascia la vettura V2 al turno G7" }] as any;
    d.driverShifts[0].vehicleHandoverLabels = ["19:07 · In deposito lascia la vettura V2 al turno G7"] as any;
    (d as any).handovers = [{ vehicleId: "V2", kind: "depot", outgoingDriver: "G6", incomingDriver: "G7", atMin: H(19, 7), takenMin: H(19, 35) }];
    const v = applicaAlleVetture(vetture(), [ops[0]], linee);
    const g = applicaAiTurniGuida(d, v);
    expect(g.errori).toEqual([]);
    expect(g.valore.handovers.map((h: any) => `${h.vehicleId} ${h.outgoingDriver}→${h.incomingDriver}`)).toEqual(["V1 G1→G7"]);
    expect(g.valore.driverShifts[0].vehicleHandoverLabels).toEqual([]);
    expect(g.valore.driverShifts[3].vehicleHandoverLabels).toEqual(["19:35 · In deposito prende la vettura V1 dal turno G1"]);
  });

  it("se nessuno guida la vettura di destinazione attorno alla corsa, si ferma", () => {
    const d = guida();
    d.driverShifts[2].riprese[0].trips = d.driverShifts[2].riprese[0].trips.slice(0, 1);
    const v = applicaAlleVetture(vetture(), [ops[1]], linee);
    const g = applicaAiTurniGuida(d, v);
    expect(g.errori.join(" ")).toContain("nessun conducente");
  });
});

/**
 * Un piano salvato a parte: i cambi in linea stanno solo dentro i turni, non
 * nell'elenco del piano. Come nel piano da 32 della domenica: G6 fa la 6 e la
 * C.D. sulla V2 e la lascia a G7 all'arrivo della C.D. (18:15); G5 l'aveva
 * lasciata a G6 alle 8:00; G9 guida il pollicino attorno alla C.D.
 */
describe("cambi in linea salvati solo dentro i turni", () => {
  const ops = [
    { op: "pezzo" as const, vettura: "V2", dalle: H(19, 35), verso: "V1" },
    { op: "corsa" as const, tripId: id(2), verso: "V9" },
    { op: "tipo" as const, vettura: "V2", tipo: "12m" },
  ];
  const conLa6 = () => {
    const v: any = vetture();
    v.shifts[0].trips.splice(2, 0, corsa(9, "6", H(17, 19), H(17, 42), "P.ZZA CAVOUR", "CAP. CIRCOLARI"));
    return v;
  };
  const linee9 = new Map(linee);
  linee9.set(id(9), { nome: "6", ammesse: ["12m", "10m"], preferita: "12m" });
  const c = (n: number, v: string, tipo: string) => {
    const x = conLa6().shifts.flatMap((s: any) => s.trips).find((t: any) => t.tripId === id(n));
    return { tripId: x.tripId, routeName: x.routeName, departureMin: x.departureMin, arrivalMin: x.arrivalMin, vehicleId: v, vehicleType: tipo };
  };
  const vista = (role: string, other: string, at: number, taken: number) => ({
    vehicleId: "V2", role, otherDriver: other, kind: "inline", mode: "car", atMin: at, atTime: "", takenMin: taken, takenTime: "",
    unattendedMin: taken - at, clusterName: "Piazza Cavour", label: "x", description: "x", detail: "x" });
  const piano = () => ({
    summary: {},
    driverShifts: [
      { driverId: "G5", riprese: [{ trips: [c(1, "V2", "10m")] }], handovers: [vista("outgoing", "G6", H(8, 0), H(17, 19))], vehicleHandoverLabels: ["x"] },
      { driverId: "G6", riprese: [{ trips: [c(9, "V2", "10m"), c(2, "V2", "10m")],
        serviceEndMin: H(18, 15), serviceEndTime: "18:15", endMin: H(18, 25), endTime: "18:25",
        carPoolReturn: { departMin: H(18, 15), departTime: "18:15", arriveMin: H(18, 25), arriveTime: "18:25" } }],
        handovers: [vista("incoming", "G5", H(8, 0), H(17, 19)), vista("outgoing", "G7", H(18, 15), H(18, 15))], vehicleHandoverLabels: ["x", "x"] },
      { driverId: "G7", riprese: [{ trips: [c(3, "V2", "10m"), c(4, "V2", "10m"), c(5, "V2", "10m")] }],
        handovers: [vista("incoming", "G6", H(18, 15), H(18, 15))], vehicleHandoverLabels: ["x"] },
      { driverId: "G9", riprese: [{ trips: [c(7, "V9", "pollicino"), c(8, "V9", "pollicino")] }], handovers: [] },
      { driverId: "G1", riprese: [{ trips: [c(6, "V1", "10m")] }], handovers: [] },
    ],
  });

  it("li riconosce: nessun cambio «nuovo»; quello che perde la C.D. passa alle 17:42 e la ripresa finisce lì", () => {
    const v = applicaAlleVetture(conLa6(), ops, linee9);
    expect(v.errori).toEqual([]);
    const g = applicaAiTurniGuida(piano(), v);
    expect(g.errori).toEqual([]);
    const [g5, g6, g7, g9] = g.valore.driverShifts;
    // il cambio delle 8:00 resta com'era
    expect(g5.handovers).toEqual([expect.objectContaining({ atMin: H(8, 0), takenMin: H(17, 19), otherDriver: "G6" })]);
    // G6 lascia la V2 all'arrivo della 6 (17:42); G7 la prende sempre alle 18:15: 33′ ferma
    expect(g6.handovers.find((h: any) => h.role === "outgoing")).toMatchObject({ atMin: H(17, 42), takenMin: H(18, 15), unattendedMin: 33, atTime: "17:42" });
    expect(g7.handovers.find((h: any) => h.otherDriver === "G6")).toMatchObject({ atMin: H(17, 42), takenMin: H(18, 15) });
    expect(g6.vehicleHandoverLabels).toContain("17:42 · In Piazza Cavour lascia la vettura V2 al turno G7");
    // la ripresa di G6 finisce con la 6, e l'auto con lei
    expect(g6.riprese[0]).toMatchObject({ serviceEndMin: H(17, 42), serviceEndTime: "17:42", endMin: H(17, 52) });
    expect(g6.riprese[0].carPoolReturn).toMatchObject({ departMin: H(17, 42), arriveTime: "17:52" });
    // la C.D. al conducente del pollicino; la sera della 93 sulla V1, presa in deposito da G7
    expect(g9.riprese[0].trips.map((t: any) => t.routeName)).toEqual(["C.S.", "C.D.", "11"]);
    expect(g7.handovers.find((h: any) => h.kind === "depot")).toMatchObject({ vehicleId: "V1", otherDriver: "G1", atMin: H(19, 5), takenMin: H(19, 35) });
  });

  it("il solo cambio di tipo non tocca i cambi in linea", () => {
    // la V2 è toccata (anche se resta 10 m): i suoi due cambi in linea salvati nei turni valgono ancora
    const v = applicaAlleVetture(conLa6(), [{ op: "tipo", vettura: "V2", tipo: "10m" }], linee9);
    expect(v.errori).toEqual([]);
    const g = applicaAiTurniGuida(piano(), v);
    expect(g.errori).toEqual([]);
    expect(g.valore.driverShifts[1].handovers.map((h: any) => h.atMin)).toEqual([H(8, 0), H(18, 15)]);
  });
});

describe("richiesta", () => {
  it("orari HH:MM, vettura nuova con un codice libero", () => {
    const r = leggiRichiesta({ scenarioId: id(99), operazioni: [{ op: "pezzo", vettura: "U007", dalle: "17:30", verso: "nuova", tipo: "10m" }] }, ["U001", "U015"]);
    expect(r.ok && r.richiesta.operazioni[0]).toEqual({ op: "pezzo", vettura: "U007", dalle: H(17, 30), verso: "U002", tipo: "10m" });
  });
  it("rifiuta le operazioni sconosciute e i tipi inventati", () => {
    expect(leggiRichiesta({ scenarioId: id(99), operazioni: [{ op: "boh" }] }).ok).toBe(false);
    expect(leggiRichiesta({ scenarioId: id(99), operazioni: [{ op: "tipo", vettura: "U1", tipo: "18m" }] }).ok).toBe(false);
    expect(leggiRichiesta({ scenarioId: "x", operazioni: [{ op: "tipo", vettura: "U1", tipo: "12m" }] }).ok).toBe(false);
  });
});
