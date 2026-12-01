/**
 * Il cambio in linea fra due conducenti spostato a un'altra corsa, senza
 * rifare il turno guida (lib/cambi-nei-turni.ts). I tre casi sono quelli che
 * rimettono a norma un piano festivo: il cambio più tardi (chi lascia fa un
 * giro in più), chi prende parte dal deposito (chi lasciava non guida più la
 * vettura), il cambio a metà corsa portato al capolinea.
 */
import { describe, it, expect } from "vitest";
import { spostaCambi, PRE_AUTO, PRE_BUS, type PuntoConAuto } from "../lib/cambi-nei-turni";
import { leggiRichiesta } from "../lib/cambi-nei-turni-db";

const H = (h: number, m = 0) => h * 60 + m;
const ora = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
let n = 0;
const corsa = (v: string, linea: string, dep: number, arr: number, da: string, a: string, tripId?: string) => ({
  tripId: tripId ?? `t${++n}`, routeName: linea, departureMin: dep, arrivalMin: arr,
  departureTime: `${ora(dep)}:00`, arrivalTime: `${ora(arr)}:00`, firstStopName: da, lastStopName: a, vehicleId: v, vehicleType: "12m",
});
const UB = "PIAZZA U.BASSI", UBC = "PIAZZA U.BASSI CENTRO", SC = "VIA SCATAGLINI", CAV = "PIAZZA CAVOUR", POS = "POSATORA CAPOLINEA", PAS = "PASSETTO";
const punti: PuntoConAuto[] = [
  { id: "c-ub", name: "Piazza Ugo Bassi", stopNames: [UB, UBC], transferFromDepotMin: 10 },
  { id: "c-cav", name: "Piazza Cavour", stopNames: [CAV], transferFromDepotMin: 10 },
  { id: "c-pos", name: "Posatora", stopNames: [POS], transferFromDepotMin: 10 },
];

/** Una ripresa come la salva il motore. */
function ripresa(trips: any[], o: { inizio: "deposito" | "auto"; fine: "deposito" | "auto"; deadheads?: any[]; carOut?: any; carBack?: any }) {
  const s = trips[0].departureMin, e = trips[trips.length - 1].arrivalMin;
  const ss = o.inizio === "deposito" ? s - 10 : s, se = o.fine === "deposito" ? e + 10 : e;
  const pre = o.inizio === "deposito" ? PRE_BUS : PRE_AUTO, tr = o.inizio === "deposito" ? 0 : 10, tb = o.fine === "deposito" ? 0 : 10;
  return {
    startMin: ss - pre - tr, endMin: se + tb, startTime: ora(ss - pre - tr), endTime: ora(se + tb),
    serviceStartMin: ss, serviceEndMin: se, serviceStartTime: ora(ss), serviceEndTime: ora(se),
    preTurnoMin: pre, preTurnoKind: o.inizio === "deposito" ? "bus" : "auto",
    transferMin: tr, transferType: o.inizio === "deposito" ? "bus_from_depot" : "depot_to_start", transferToStop: trips[0].firstStopName,
    transferBackMin: tb, transferBackType: o.fine === "deposito" ? "bus_to_depot" : "end_to_depot", lastStop: trips[trips.length - 1].lastStopName,
    workMin: se - ss, startsAtDepot: o.inizio === "deposito", endsAtDepot: o.fine === "deposito",
    pulloutMin: o.inizio === "deposito" ? 10 : 0, pullinMin: o.fine === "deposito" ? 10 : 0,
    vehicleIds: [trips[0].vehicleId], vehicleType: "12m", cambi: [], trips,
    deadheads: o.deadheads ?? [
      ...(o.inizio === "deposito" ? [{ kind: "pullout", fromStop: "Deposito", toStop: trips[0].firstStopName, departureMin: s - 10, arrivalMin: s, minutes: 10 }] : []),
      ...(o.fine === "deposito" ? [{ kind: "pullin", fromStop: trips[trips.length - 1].lastStopName, toStop: "Deposito", departureMin: e, arrivalMin: e + 10, minutes: 10 }] : []),
    ],
    carPoolOut: o.carOut ?? null, carPoolReturn: o.carBack ?? null,
  };
}
const auto = (carId: string, dep: number, arr: number, d: string) => ({ carId, departMin: dep, departTime: ora(dep), arriveMin: arr, arriveTime: ora(arr), description: d });

/** Il cambio salvato: nell'elenco del piano e nei due turni. */
function cambio(v: string, out: string, inn: string, at: number, taken: number, stop: string, cluster: string, nome: string, extra: any = {}) {
  const base = { vehicleId: v, atMin: at, atTime: ora(at), takenMin: taken, takenTime: ora(taken), unattendedMin: taken - at,
    atStop: stop, cluster, kind: "inline", cutType: "inter", tripId: "", routeName: "", ...extra };
  return {
    top: { ...base, clusterName: nome, outgoingDriver: out, incomingDriver: inn, incomingMode: "car", outgoingMode: "car", description: "x" },
    out: { ...base, clusterName: nome, role: "outgoing", otherDriver: inn, mode: "car", otherVehicle: null, description: "x", detail: "x", label: `${ora(at)} · lascia` },
    in: { ...base, clusterName: nome, role: "incoming", otherDriver: out, mode: "car", otherVehicle: null, description: "x", detail: "x", label: `${ora(taken)} · prende` },
  };
}

function piano() {
  n = 0;
  // U007, linea 44: A015 fino alle 13:55, poi A009
  const a015 = [corsa("U007", "44", H(12, 55), H(13, 30), UB, SC), corsa("U007", "44", H(13, 30), H(13, 55), SC, UB)];
  const a009 = [corsa("U007", "44", H(13, 55), H(14, 30), UB, SC), corsa("U007", "44", H(14, 30), H(14, 55), SC, UB),
    corsa("U007", "44", H(14, 55), H(15, 30), UB, SC), corsa("U007", "44", H(15, 30), H(15, 55), SC, UB)];
  // U003: A003 esce dal deposito e fa due corse, A004 la prende in linea; più tardi A016 la lascia ad A017 a metà corsa
  const a003 = [corsa("U003", "1/5", H(6, 29), H(6, 43), UBC, PAS), corsa("U003", "1/5", H(6, 44), H(6, 58), PAS, UBC)];
  const a004 = [corsa("U003", "1/5", H(7, 0), H(7, 15), UBC, PAS), corsa("U003", "3", H(7, 20), H(7, 50), PAS, POS)];
  const a016 = [corsa("U003", "3", H(13, 5), H(13, 26), CAV, POS), corsa("U003", "3", H(13, 35), H(13, 42), POS, UBC, "meta")];
  const a017 = [corsa("U003", "3", H(13, 42), H(13, 53), UBC, CAV, "meta"), corsa("U003", "3", H(13, 55), H(14, 16), CAV, POS),
    corsa("U003", "3", H(14, 25), H(14, 43), POS, CAV)];
  const c1 = cambio("U007", "A015", "A009", H(13, 55), H(13, 55), UB, "c-ub", "Piazza Ugo Bassi");
  const c2 = cambio("U003", "A003", "A004", H(6, 58), H(7, 0), UBC, "c-ub", "Piazza Ugo Bassi");
  const c3 = cambio("U003", "A016", "A017", H(13, 42), H(13, 42), UBC, "c-ub", "Piazza Ugo Bassi", { cutType: "intra", tripId: "meta", routeName: "3" });
  const sh = (driverId: string, riprese: any[], handovers: any[]) => ({ driverId, type: "intero", riprese, handovers,
    vehicleHandoverLabels: handovers.map(h => h.label), cambiCount: handovers.length });
  return {
    summary: { totalDriverShifts: 6, totalCambi: 3, totalInterCambi: 2, totalIntraCambi: 1 },
    handovers: [c2.top, c1.top, c3.top],
    driverShifts: [
      sh("A015", [ripresa(a015, { inizio: "deposito", fine: "auto", carBack: auto("3", H(13, 55), H(14, 5), "Prendi Auto 3 da Piazza Ugo Bassi al deposito") })], [c1.out]),
      sh("A009", [ripresa(a009, { inizio: "auto", fine: "deposito", carOut: auto("3", H(13, 45), H(13, 55), "Guidi Auto 3 dal deposito a Piazza Ugo Bassi") })], [c1.in]),
      sh("A003", [ripresa(a003, { inizio: "deposito", fine: "auto", carBack: auto("1", H(6, 58), H(7, 8), "Prendi Auto 1 da Piazza Ugo Bassi al deposito") }),
        ripresa([corsa("U015", "1/4", H(8, 20), H(13, 32), PAS, PAS)], { inizio: "deposito", fine: "deposito" })], [c2.out]),
      sh("A004", [ripresa(a004, { inizio: "auto", fine: "deposito", carOut: auto("1", H(6, 50), H(7, 0), "Guidi Auto 1 dal deposito a Piazza Ugo Bassi") })], [c2.in]),
      sh("A016", [ripresa(a016, { inizio: "auto", fine: "auto", carBack: auto("5", H(13, 42), H(13, 52), "Prendi Auto 5 da Piazza Ugo Bassi al deposito") })], [c3.out]),
      sh("A017", [ripresa(a017, { inizio: "auto", fine: "deposito", carOut: auto("5", H(13, 32), H(13, 42), "Guidi Auto 5 dal deposito a Piazza Ugo Bassi") })], [c3.in]),
    ],
  };
}
const turno = (v: any, cod: string) => v.driverShifts.find((x: any) => x.driverId === cod);

describe("il cambio più tardi: chi lascia fa un giro in più", () => {
  const e = spostaCambi(piano(), [{ vettura: "U007", da: "A015", a: "A009", alle: H(14, 55) }], punti);
  const a015 = turno(e.valore, "A015").riprese[0], a009 = turno(e.valore, "A009").riprese[0];

  it("le due corse passano da A009 ad A015", () => {
    expect(e.errori).toEqual([]);
    expect(e.turni).toEqual(["A009", "A015"]);
    expect(a015.trips.map((t: any) => ora(t.departureMin))).toEqual(["12:55", "13:30", "13:55", "14:30"]);
    expect(a009.trips.map((t: any) => ora(t.departureMin))).toEqual(["14:55", "15:30"]);
  });
  it("A015 lascia alle 14:55 e rientra in auto; A009 arriva in auto per le 14:55", () => {
    expect(a015).toMatchObject({ serviceEndMin: H(14, 55), endMin: H(15, 5), endTime: "15:05", transferBackMin: 10, endsAtDepot: false, workMin: H(14, 55) - H(12, 45) });
    expect(a009).toMatchObject({ serviceStartMin: H(14, 55), startMin: H(14, 40), startTime: "14:40", preTurnoMin: PRE_AUTO, transferMin: 10 });
    expect(a009.carPoolOut).toMatchObject({ carId: "3", departMin: H(14, 45), arriveMin: H(14, 55) });
    expect(a015.carPoolReturn).toMatchObject({ carId: "3", departMin: H(14, 55), arriveMin: H(15, 5), waitMin: 0 });
  });
  it("il cambio salvato si sposta, nel piano e nei due turni, con le frasi del foglio", () => {
    const top = e.valore.handovers.find((h: any) => h.vehicleId === "U007");
    expect(top).toMatchObject({ atMin: H(14, 55), takenMin: H(14, 55), unattendedMin: 0, clusterName: "Piazza Ugo Bassi" });
    const out = turno(e.valore, "A015").handovers[0], inn = turno(e.valore, "A009").handovers[0];
    expect(out.label).toBe("14:55 · In Piazza Ugo Bassi lascia la vettura U007 al turno A009");
    expect(inn.label).toBe("14:55 · In Piazza Ugo Bassi prende la vettura U007 dal turno A015");
    expect(turno(e.valore, "A015").vehicleHandoverLabels).toEqual([out.label]);
    expect(e.cambi[0]).toMatch(/prima alle 13:55/);
  });
  it("non tocca il piano di partenza", () => {
    const p = piano();
    spostaCambi(p, [{ vettura: "U007", da: "A015", a: "A009", alle: H(14, 55) }], punti);
    expect(turno(p, "A015").riprese[0].trips).toHaveLength(2);
  });
});

describe("chi prende parte dal deposito: chi lasciava non guida più la vettura", () => {
  const e = spostaCambi(piano(), [{ vettura: "U003", da: "A003", a: "A004", alle: H(6, 29) }], punti);
  const a004 = turno(e.valore, "A004").riprese[0];

  it("A003 perde la ripresa sulla U003 e resta con l'altra", () => {
    expect(e.errori).toEqual([]);
    expect(turno(e.valore, "A003").riprese.map((r: any) => r.vehicleIds[0])).toEqual(["U015"]);
  });
  it("A004 esce col bus dal deposito: l'uscita passa a lui, 12′ di pre-turno, niente auto", () => {
    expect(a004.trips.map((t: any) => ora(t.departureMin))).toEqual(["06:29", "06:44", "07:00", "07:20"]);
    expect(a004).toMatchObject({ startsAtDepot: true, serviceStartMin: H(6, 19), preTurnoMin: PRE_BUS, transferMin: 0, startMin: H(6, 7), startTime: "06:07", carPoolOut: null });
    expect(a004.deadheads.map((d: any) => d.kind)).toEqual(["pullout", "pullin"]);
  });
  it("il cambio in linea sparisce dal piano e dai due turni", () => {
    expect(e.valore.handovers.some((h: any) => h.vehicleId === "U003" && h.outgoingDriver === "A003")).toBe(false);
    expect(turno(e.valore, "A003").handovers).toEqual([]);
    expect(turno(e.valore, "A004").handovers).toEqual([]);
    expect(turno(e.valore, "A004").cambiCount).toBe(0);
    expect(e.valore.summary).toMatchObject({ totalCambi: 2, totalInterCambi: 1, totalIntraCambi: 1 });
  });
});

describe("il cambio a metà corsa portato al capolinea", () => {
  const e = spostaCambi(piano(), [{ vettura: "U003", da: "A016", a: "A017", alle: H(13, 55) }], punti);
  const a016 = turno(e.valore, "A016").riprese[0], a017 = turno(e.valore, "A017").riprese[0];

  it("le due metà della corsa tornano una, ad A016", () => {
    expect(e.errori).toEqual([]);
    const ultima = a016.trips[a016.trips.length - 1];
    expect(ultima).toMatchObject({ tripId: "meta", departureMin: H(13, 35), arrivalMin: H(13, 53), lastStopName: CAV });
    expect(a017.trips.map((t: any) => ora(t.departureMin))).toEqual(["13:55", "14:25"]);
  });
  it("il cambio è a Cavour, fra due corse; A016 aspetta 2′ l'auto che porta A017", () => {
    const top = e.valore.handovers.find((h: any) => h.outgoingDriver === "A016");
    expect(top).toMatchObject({ atMin: H(13, 53), takenMin: H(13, 55), atStop: CAV, cluster: "c-cav", clusterName: "Piazza Cavour", cutType: "inter", tripId: "" });
    expect(a016).toMatchObject({ serviceEndMin: H(13, 53), lastStop: CAV, lastCluster: "c-cav", endMin: H(14, 3) });
    expect(a017).toMatchObject({ serviceStartMin: H(13, 55), transferToStop: CAV, startMin: H(13, 40) });
    expect(a016.carPoolReturn).toMatchObject({ carId: "5", departMin: H(13, 55), waitMin: 2 });
    expect(a016.carPoolReturn.description).toBe("Prendi Auto 5 da Piazza Cavour al deposito (attendi 2′ l'auto in arrivo)");
    expect(turno(e.valore, "A017").handovers[0].description).toBe("In Piazza Cavour prende la vettura U003 dal turno A016");
  });
  it("nel riepilogo il cambio passa da «a metà corsa» a «fra due corse»", () => {
    expect(e.valore.summary).toMatchObject({ totalCambi: 3, totalInterCambi: 3, totalIntraCambi: 0 });
  });
});

describe("quello che non si fa", () => {
  const errore = (op: any) => spostaCambi(piano(), [op], punti).errori.join(" ");
  it("una corsa che non parte a quell'ora", () => {
    expect(errore({ vettura: "U007", da: "A015", a: "A009", alle: H(14, 50) })).toMatch(/nessuna corsa della vettura parte alle 14:50 \(partenze: 12:55, 13:30, 13:55/);
  });
  it("il cambio già lì", () => {
    expect(errore({ vettura: "U007", da: "A015", a: "A009", alle: H(13, 55) })).toMatch(/è già alle 13:55/);
  });
  it("due turni che non si passano la vettura", () => {
    expect(errore({ vettura: "U007", da: "A009", a: "A015", alle: H(14, 55) })).toMatch(/non la lascia al turno A015/);
  });
  it("un cambio che finirebbe in una fermata che non è un punto di cambio", () => {
    expect(errore({ vettura: "U007", da: "A015", a: "A009", alle: H(14, 30) })).toMatch(/VIA SCATAGLINI non è un punto di cambio/);
  });
  it("chi prende non guiderebbe più la vettura", () => {
    expect(errore({ vettura: "U003", da: "A004", a: "A003", alle: H(7, 0) })).toMatch(/non la lascia/);
  });
  it("un cambio in deposito", () => {
    const p: any = piano();
    for (const h of [p.handovers[1], turno(p, "A015").handovers[0], turno(p, "A009").handovers[0]]) h.kind = "depot";
    expect(spostaCambi(p, [{ vettura: "U007", da: "A015", a: "A009", alle: H(14, 55) }], punti).errori.join(" ")).toMatch(/passa dal deposito/);
  });
});

describe("la richiesta", () => {
  const ok = { scenarioId: "aaaaaaaa-0000-4000-8000-000000000001", dssId: "aaaaaaaa-0000-4000-8000-000000000002" };
  it("vettura, chi lascia, chi prende e l'ora della prima corsa di chi prende", () => {
    const r = leggiRichiesta({ ...ok, operazioni: [{ vettura: "U007", da: "A015", a: "A009", alle: "14:55" }] });
    expect(r.ok && r.richiesta.operazioni).toEqual([{ vettura: "U007", da: "A015", a: "A009", alle: H(14, 55) }]);
  });
  it("rifiuta quello che non torna", () => {
    expect(leggiRichiesta({ ...ok, operazioni: [{ vettura: "U007", da: "A015", a: "A015", alle: "14:55" }] }).ok).toBe(false);
    expect(leggiRichiesta({ ...ok, operazioni: [{ vettura: "U007", da: "A015", a: "A009" }] }).ok).toBe(false);
    expect(leggiRichiesta({ scenarioId: ok.scenarioId, operazioni: [{ vettura: "U007", da: "A015", a: "A009", alle: "14:55" }] }).ok).toBe(false);
    expect(leggiRichiesta({ ...ok, operazioni: [] }).ok).toBe(false);
  });
});
