/**
 * Gli orari di oggi nei turni salvati, senza rifarli. Le forme sono quelle che
 * i turni salvano davvero: il turno macchina (uscita, corse, vuoto, rientro),
 * la ripresa di un turno guida con fuorilinea, auto aziendale e cambio in
 * linea, la corsa spezzata da un cambio a metà corsa.
 */
import { describe, it, expect } from "vitest";
import {
  aggiornaTurniMacchina, aggiornaTurniGuida, applicaVerifica, ricalcolaRiepilogo, testiDelCambio, sistemaCambi,
  hhmm, durata, minutiDa, type CorsaOggi,
} from "../lib/orari-nei-turni";

const T1 = "aaaaaaaa-0000-4000-8000-000000000001";
const T2 = "aaaaaaaa-0000-4000-8000-000000000002";
const T3 = "aaaaaaaa-0000-4000-8000-000000000003";

const corsa = (tripId: string, dep: string, arr: string, da: string, a: string, n = 20): CorsaOggi => ({
  tripId, departureTime: dep, arrivalTime: arr, departureMin: minutiDa(dep), arrivalMin: minutiDa(arr),
  firstStopName: da, lastStopName: a, stopCount: n,
});

/** Andata 07:55 → 08:25 da NODO VECCHIO, ritorno 08:28 → 08:54 a NODO VECCHIO, poi rientro. */
const turnoMacchina = () => ({
  summary: { totalServiceHours: 0.9, efficiency: 70, totalTrips: 2 },
  shifts: [{
    vehicleId: "V1", startMin: 465, endMin: 545, firstOut: 465, lastIn: 545, shiftDuration: 80,
    totalServiceMin: 56, totalDeadheadMin: 20, tripCount: 2,
    trips: [
      { type: "deadhead", tripId: "", routeName: "Uscita Deposito", depotLeg: "out", departureTime: "07:45", arrivalTime: "07:55",
        departureMin: 465, arrivalMin: 475, deadheadMin: 10, firstStopName: "Deposito", lastStopName: "NODO VECCHIO" },
      { type: "trip", tripId: T1, routeName: "44", departureTime: "07:55:00", arrivalTime: "08:25:16", departureMin: 475, arrivalMin: 505,
        firstStopName: "NODO VECCHIO", lastStopName: "CAPOLINEA EST", stopCount: 30, durationMin: 30 },
      { type: "trip", tripId: T2, routeName: "44", departureTime: "08:28:00", arrivalTime: "08:54:57", departureMin: 508, arrivalMin: 534,
        firstStopName: "CAPOLINEA EST", lastStopName: "NODO VECCHIO", stopCount: 28, durationMin: 26 },
      { type: "deadhead", tripId: "", routeName: "Rientro Deposito", depotLeg: "in", departureTime: "08:54", arrivalTime: "09:05",
        departureMin: 534, arrivalMin: 545, deadheadMin: 11, firstStopName: "NODO VECCHIO", lastStopName: "Deposito" },
    ],
  }],
  unassigned: [],
});

describe("turni macchina", () => {
  it("le corse prendono gli orari e i capolinea di oggi, il rientro segue l'arrivo", () => {
    const corse = new Map([
      [T1, corsa(T1, "07:55:00", "08:25:12", "NODO NUOVO", "CAPOLINEA EST", 32)],
      [T2, corsa(T2, "08:28:00", "08:54:36", "CAPOLINEA EST", "NODO NUOVO", 28)],
    ]);
    const e = aggiornaTurniMacchina(turnoMacchina(), corse);
    expect(e.conflitti).toEqual([]);
    expect(e.turniToccati).toEqual(["V1"]);
    const v = e.valore.shifts[0].trips;
    expect(v[1]).toMatchObject({ arrivalTime: "08:25:12", arrivalMin: 505, firstStopName: "NODO NUOVO", stopCount: 32 });
    expect(v[2]).toMatchObject({ arrivalTime: "08:54:36", lastStopName: "NODO NUOVO" });
    // uscita e rientro: stessi orari (partenza e arrivo al minuto uguali), capolinea nuovo
    expect(v[0]).toMatchObject({ departureMin: 465, arrivalMin: 475, lastStopName: "NODO NUOVO" });
    expect(v[3]).toMatchObject({ departureMin: 534, arrivalMin: 545, firstStopName: "NODO NUOVO" });
  });

  it("un arrivo che cambia minuto sposta il vuoto dopo e i totali del turno", () => {
    const corse = new Map([
      [T1, corsa(T1, "07:55:00", "08:24:30", "NODO VECCHIO", "CAPOLINEA EST")],
      [T2, corsa(T2, "08:28:00", "08:47:00", "CAPOLINEA EST", "NODO VECCHIO")],
    ]);
    const e = aggiornaTurniMacchina(turnoMacchina(), corse);
    const sh = e.valore.shifts[0];
    expect(sh.trips[3]).toMatchObject({ departureMin: 527, arrivalMin: 538, departureTime: "08:47", arrivalTime: "08:58" });
    expect(sh.endMin).toBe(538);
    expect(sh.lastIn).toBe(538);
    expect(sh.shiftDuration).toBe(538 - 465);
    expect(sh.totalServiceMin).toBe(56 - 1 - 7);
    expect(e.valore.summary.totalServiceHours).toBe(+(48 / 60).toFixed(1));
    expect(e.corseAggiornate).toBe(2);
  });

  it("se la vettura non ce la fa più lo dice, senza nascondere il conflitto", () => {
    const corse = new Map([
      [T1, corsa(T1, "07:55:00", "08:30:00", "NODO VECCHIO", "CAPOLINEA EST")],
      [T2, corsa(T2, "08:28:00", "08:54:57", "CAPOLINEA EST", "NODO VECCHIO")],
    ]);
    const e = aggiornaTurniMacchina(turnoMacchina(), corse);
    expect(e.conflitti.length).toBe(1);
    expect(e.conflitti[0]).toContain("08:30");
  });

  it("una corsa che non c'è più resta com'era e si conta", () => {
    const e = aggiornaTurniMacchina(turnoMacchina(), new Map([[T1, corsa(T1, "07:55:00", "08:25:16", "NODO VECCHIO", "CAPOLINEA EST", 30)]]));
    expect(e.corseSparite).toEqual([T2]);
    expect(e.valore.shifts[0].trips[2].arrivalTime).toBe("08:54:57");
  });

  it("niente di cambiato: il risultato resta identico", () => {
    const prima = turnoMacchina();
    const corse = new Map([
      [T1, corsa(T1, "07:55:00", "08:25:16", "NODO VECCHIO", "CAPOLINEA EST", 30)],
      [T2, corsa(T2, "08:28:00", "08:54:57", "CAPOLINEA EST", "NODO VECCHIO", 28)],
    ]);
    const e = aggiornaTurniMacchina(prima, corse);
    expect(e.turniToccati).toEqual([]);
    expect(e.valore).toEqual(prima);
  });
});

const punti = [
  { id: "c-vecchio", name: "Nodo Vecchio", stopNames: ["NODO VECCHIO"] },
  { id: "c-nuovo", name: "Nodo Nuovo", stopNames: ["NODO NUOVO"] },
];

/** Due turni guida sulla stessa vettura: G1 fa andata e ritorno e lascia al cambio, G2 prende. */
const turniGuida = () => ({
  summary: { totalWorkHours: 2, avgWorkMin: 60, totalNastroHours: 2, avgNastroMin: 60, byType: { intero: 2 }, semiunicoPct: 0, spezzatoPct: 0 },
  handovers: [{ vehicleId: "V1", atMin: 534, atTime: "08:54", takenMin: 535, atStop: "NODO VECCHIO", cluster: "c-vecchio", clusterName: "Nodo Vecchio", outgoingDriver: "G1", incomingDriver: "G2", unattendedMin: 1 }],
  driverShifts: [
    {
      driverId: "G1", type: "intero", workMin: 90, nastroMin: 90,
      riprese: [{
        startMin: 463, endMin: 544, startTime: "07:43", endTime: "09:04", serviceStartMin: 475, serviceEndMin: 534, workMin: 81,
        transferToStop: "NODO VECCHIO", transferToCluster: "c-vecchio", lastStop: "NODO VECCHIO", lastCluster: "c-vecchio",
        deadheads: [],
        carPoolReturn: { carId: "A1", departMin: 534, departTime: "08:54", arriveMin: 544, arriveTime: "09:04", description: "Prendi Auto A1 da Nodo Vecchio al deposito" },
        trips: [
          { tripId: T1, departureTime: "07:55:00", arrivalTime: "08:25:16", departureMin: 475, arrivalMin: 505, firstStopName: "NODO VECCHIO", lastStopName: "CAPOLINEA EST", vehicleId: "V1" },
          { tripId: T2, departureTime: "08:28:00", arrivalTime: "08:54:57", departureMin: 508, arrivalMin: 534, firstStopName: "CAPOLINEA EST", lastStopName: "NODO VECCHIO", vehicleId: "V1" },
        ],
      }],
      handovers: [{ vehicleId: "V1", atMin: 534, atTime: "08:54", takenMin: 535, takenTime: "08:55", unattendedMin: 1, atStop: "NODO VECCHIO",
        cluster: "c-vecchio", clusterName: "Nodo Vecchio", role: "outgoing", otherDriver: "G2", kind: "inline", mode: "car", cutType: "inter",
        description: "x", detail: "x", label: "08:54 · In Nodo Vecchio lascia la vettura V1 al turno G2" }],
      vehicleHandoverLabels: ["08:54 · In Nodo Vecchio lascia la vettura V1 al turno G2"],
    },
    {
      driverId: "G2", type: "intero", workMin: 30, nastroMin: 30,
      riprese: [{
        startMin: 525, endMin: 575, serviceStartMin: 535, serviceEndMin: 565, workMin: 50,
        transferToStop: "NODO VECCHIO", lastStop: "CAPOLINEA EST", deadheads: [],
        trips: [{ tripId: T3, departureTime: "08:55:24", arrivalTime: "09:25:40", departureMin: 535, arrivalMin: 565, firstStopName: "NODO VECCHIO", lastStopName: "CAPOLINEA EST", vehicleId: "V1" }],
      }],
      handovers: [{ vehicleId: "V1", atMin: 534, atTime: "08:54", takenMin: 535, takenTime: "08:55", unattendedMin: 1, atStop: "NODO VECCHIO",
        cluster: "c-vecchio", clusterName: "Nodo Vecchio", role: "incoming", otherDriver: "G1", kind: "inline", mode: "car", cutType: "inter",
        label: "08:55 · In Nodo Vecchio prende la vettura V1 dal turno G1" }],
    },
  ],
});

describe("turni guida", () => {
  const corseOggi = () => new Map([
    [T1, corsa(T1, "07:55:00", "08:25:12", "NODO NUOVO", "CAPOLINEA EST")],
    [T2, corsa(T2, "08:28:00", "08:47:00", "CAPOLINEA EST", "NODO NUOVO")],
    [T3, corsa(T3, "08:55:24", "09:25:36", "NODO NUOVO", "CAPOLINEA EST")],
  ]);

  it("la ripresa finisce con l'ultima corsa, prende il capolinea e l'auto aziendale nuovi", () => {
    const e = aggiornaTurniGuida(turniGuida(), corseOggi(), punti);
    expect(e.conflitti).toEqual([]);
    const r = e.valore.driverShifts[0].riprese[0];
    expect(r).toMatchObject({ serviceEndMin: 527, endMin: 537, endTime: "08:57", workMin: 74, lastStop: "NODO NUOVO", lastCluster: "c-nuovo", transferToStop: "NODO NUOVO" });
    expect(r.carPoolReturn).toMatchObject({ departMin: 527, departTime: "08:47", arriveMin: 537, description: "Prendi Auto A1 da Nodo Nuovo al deposito" });
  });

  it("il cambio in linea segue l'arrivo e la partenza, con il nodo e le frasi nuove", () => {
    const e = aggiornaTurniGuida(turniGuida(), corseOggi(), punti);
    const g1 = e.valore.driverShifts[0];
    expect(g1.handovers[0]).toMatchObject({ atMin: 527, atTime: "08:47", takenMin: 535, unattendedMin: 8, atStop: "NODO NUOVO", cluster: "c-nuovo", clusterName: "Nodo Nuovo" });
    expect(g1.handovers[0].label).toBe("08:47 · In Nodo Nuovo lascia la vettura V1 al turno G2");
    expect(g1.handovers[0].detail).toBe("vettura ferma senza conducente 8′ (08:47→08:55) · rientra in deposito con auto aziendale");
    expect(g1.vehicleHandoverLabels).toEqual(["08:47 · In Nodo Nuovo lascia la vettura V1 al turno G2"]);
    expect(e.valore.driverShifts[1].handovers[0].label).toBe("08:55 · In Nodo Nuovo prende la vettura V1 dal turno G1");
    expect(e.valore.handovers[0]).toMatchObject({ atMin: 527, atStop: "NODO NUOVO", clusterName: "Nodo Nuovo" });
    expect(new Set(e.turniToccati)).toEqual(new Set(["G1", "G2"]));
  });

  it("la corsa spezzata da un cambio a metà corsa: la prima metà prende la partenza, la seconda l'arrivo", () => {
    const r = turniGuida();
    r.driverShifts[0].riprese[0].trips = [
      { tripId: T1, departureTime: "07:55:00", arrivalTime: "08:10:00", departureMin: 475, arrivalMin: 490, firstStopName: "NODO VECCHIO", lastStopName: "META", vehicleId: "V1" },
    ];
    r.driverShifts[1].riprese[0].trips = [
      { tripId: T1, departureTime: "08:10:00", arrivalTime: "08:25:16", departureMin: 490, arrivalMin: 505, firstStopName: "META", lastStopName: "CAPOLINEA EST", vehicleId: "V1" },
    ];
    const e = aggiornaTurniGuida(r, new Map([[T1, corsa(T1, "07:56:00", "08:24:00", "NODO NUOVO", "CAPOLINEA EST")]]), punti);
    expect(e.valore.driverShifts[0].riprese[0].trips[0]).toMatchObject({ departureMin: 476, arrivalMin: 490, firstStopName: "NODO NUOVO", lastStopName: "META" });
    expect(e.valore.driverShifts[1].riprese[0].trips[0]).toMatchObject({ departureMin: 490, arrivalMin: 504, firstStopName: "META", lastStopName: "CAPOLINEA EST" });
  });

  it("due corse dello stesso turno che si accavallano sono un conflitto", () => {
    const corse = corseOggi();
    corse.set(T1, corsa(T1, "07:55:00", "08:30:00", "NODO VECCHIO", "CAPOLINEA EST"));
    const e = aggiornaTurniGuida(turniGuida(), corse, punti);
    expect(e.conflitti.some(c => c.includes("G1"))).toBe(true);
  });
});

describe("i passaggi di vettura: chi prende non prende prima del rilascio", () => {
  it("la presa all'arrivo slitta con l'arrivo (13:54 → 13:55 per tutti e due)", () => {
    const tg = turniGuida();
    // G1 lascia all'arrivo delle 08:54 e G2 prende nello stesso minuto
    for (const h of [...tg.handovers, ...tg.driverShifts.flatMap((d: any) => d.handovers)]) { h.takenMin = 534; if ("takenTime" in h) h.takenTime = "08:54"; h.unattendedMin = 0; }
    const corse = new Map([
      [T1, corsa(T1, "07:55:00", "08:25:16", "NODO VECCHIO", "CAPOLINEA EST")],
      [T2, corsa(T2, "08:28:00", "08:55:00", "CAPOLINEA EST", "NODO VECCHIO")],
      [T3, corsa(T3, "08:55:24", "09:25:40", "NODO VECCHIO", "CAPOLINEA EST")],
    ]);
    const e = aggiornaTurniGuida(tg, corse, punti);
    for (const h of [e.valore.handovers[0], ...e.valore.driverShifts.flatMap((d: any) => d.handovers)]) {
      expect(h.atMin).toBe(535);
      expect(h.takenMin).toBe(535);
      expect(h.unattendedMin).toBe(0);
    }
  });

  it("sistemaCambi rimette in ordine i passaggi già salvati storti, con le frasi", () => {
    const tg: any = turniGuida();
    const h = tg.driverShifts[0].handovers[0];
    Object.assign(h, { atMin: 535, atTime: "08:55", takenMin: 534, takenTime: "08:54", unattendedMin: 0 });
    tg.driverShifts[1].handovers[0].takenMin = 536;   // questo è giusto: resta
    expect(sistemaCambi(tg)).toEqual(["G1"]);
    expect(h).toMatchObject({ takenMin: 535, takenTime: "08:55", unattendedMin: 0 });
    expect(tg.driverShifts[0].vehicleHandoverLabels).toEqual([h.label]);
    expect(tg.driverShifts[1].handovers[0].takenMin).toBe(536);
    expect(sistemaCambi(tg)).toEqual([]);
  });
});

describe("i fuorilinea seguono la corsa a cui sono attaccati", () => {
  // andata 18:55 → 19:25, rientro in deposito 19:25 → 19:40, uscita 19:50 → 20:00, corsa delle 20:00
  const fuori = () => [
    { type: "trip", tripId: T1, routeName: "44", departureTime: "18:55:00", arrivalTime: "19:25:16", departureMin: 1135, arrivalMin: 1165,
      firstStopName: "NODO VECCHIO", lastStopName: "CAPOLINEA EST" },
    { type: "deadhead", tripId: "", routeName: "Rientro Deposito", departureTime: "19:25", arrivalTime: "19:40", departureMin: 1165, arrivalMin: 1180,
      firstStopName: "CAPOLINEA EST", lastStopName: "Deposito" },
    { type: "deadhead", tripId: "", routeName: "Uscita Deposito", departureTime: "19:50", arrivalTime: "20:00", departureMin: 1190, arrivalMin: 1200,
      firstStopName: "Deposito", lastStopName: "NODO VECCHIO" },
    { type: "trip", tripId: T2, routeName: "30", departureTime: "20:00:00", arrivalTime: "20:17:13", departureMin: 1200, arrivalMin: 1217,
      firstStopName: "NODO VECCHIO", lastStopName: "OSPEDALE" },
  ];
  const corse = () => new Map([
    [T1, corsa(T1, "18:55:00", "19:30:00", "NODO VECCHIO", "CAPOLINEA EST")],
    [T2, corsa(T2, "20:00:00", "20:17:13", "NODO VECCHIO", "OSPEDALE")],
  ]);

  it("turno macchina: l'andata arriva 5′ dopo, il rientro slitta, l'uscita resta attaccata alla corsa dopo", () => {
    const e = aggiornaTurniMacchina({ shifts: [{ vehicleId: "V1", trips: fuori() }] }, corse());
    expect(e.conflitti).toEqual([]);
    const v = e.valore.shifts[0].trips;
    expect(v[1]).toMatchObject({ departureMin: 1170, arrivalMin: 1185, departureTime: "19:30", arrivalTime: "19:45" });
    expect(v[2]).toMatchObject({ departureMin: 1190, arrivalMin: 1200, departureTime: "19:50", arrivalTime: "20:00" });
  });

  it("turno guida: lo stesso nella ripresa", () => {
    const [a, rientro, uscita, b] = fuori();
    const tg = { driverShifts: [{ driverId: "G1", riprese: [{
      startMin: 1123, endMin: 1227, serviceStartMin: 1135, serviceEndMin: 1217,
      deadheads: [
        { departureMin: rientro.departureMin, arrivalMin: rientro.arrivalMin, departureTime: "19:25", arrivalTime: "19:40", fromStop: "CAPOLINEA EST", toStop: "Deposito" },
        { departureMin: uscita.departureMin, arrivalMin: uscita.arrivalMin, departureTime: "19:50", arrivalTime: "20:00", fromStop: "Deposito", toStop: "NODO VECCHIO" },
      ],
      trips: [{ ...a, vehicleId: "V1" }, { ...b, vehicleId: "V1" }],
    }] }] };
    const e = aggiornaTurniGuida(tg, corse(), punti);
    expect(e.conflitti).toEqual([]);
    const dh = e.valore.driverShifts[0].riprese[0].deadheads;
    expect(dh[0]).toMatchObject({ departureMin: 1170, arrivalMin: 1185, arrivalTime: "19:45" });
    expect(dh[1]).toMatchObject({ departureMin: 1190, arrivalMin: 1200, departureTime: "19:50" });
  });

  it("l'uscita che si anticipa non parte prima dell'arrivo della corsa prima", () => {
    const v = fuori();
    v[2] = { ...v[2], departureTime: "19:26", departureMin: 1166, arrivalTime: "19:36", arrivalMin: 1176 };
    v[3] = { ...v[3], departureTime: "19:36:00", departureMin: 1176 };
    const e = aggiornaTurniMacchina({ shifts: [{ vehicleId: "V1", trips: [v[0], v[2], v[3]] }] }, new Map([
      [T1, corsa(T1, "18:55:00", "19:25:00", "NODO VECCHIO", "CAPOLINEA EST")],
      [T2, corsa(T2, "19:30:00", "19:47:13", "NODO VECCHIO", "OSPEDALE")],
    ]));
    expect(e.valore.shifts[0].trips[1]).toMatchObject({ departureMin: 1165, arrivalMin: 1170 });
    expect(e.conflitti).toEqual([]);
  });
});

describe("la verifica del motore nel turno e il riepilogo", () => {
  it("tipologia, nastro e lavoro vengono dalla verifica; il riepilogo li somma", () => {
    const r: any = turniGuida();
    applicaVerifica(r.driverShifts[0], { type: "intero", bdsValidation: { valid: true }, nastroMin: 400, workMin: 390, interruptionMin: 0,
      nastroStartMin: 463, nastroEndMin: 863, preTurnoMin: 12, transferMin: 0, transferBackMin: 10 });
    expect(r.driverShifts[0]).toMatchObject({ nastro: "6h40", work: "6h30", nastroStart: "07:43", nastroEnd: "14:23", interruption: null, transferBackMin: 10 });
    applicaVerifica(r.driverShifts[1], { error: "rotto" });
    expect(r.driverShifts[1].workMin).toBe(30);
    ricalcolaRiepilogo(r);
    expect(r.summary).toMatchObject({ totalWorkHours: 7, avgWorkMin: 210, totalNastroHours: 7.2, avgNastroMin: 215, byType: { intero: 2 } });
  });

  it("le frasi del cambio come il motore", () => {
    expect(testiDelCambio({ role: "outgoing", vehicleId: "V9", otherDriver: "G7", clusterName: "Nodo", atMin: 600, takenMin: 600, mode: "walk", otherVehicle: "V3" }))
      .toEqual({ description: "In Nodo lascia la vettura V9 al turno G7", detail: "la prende subito alle 10:00 · prosegue a piedi sulla vettura V3", label: "10:00 · In Nodo lascia la vettura V9 al turno G7" });
    expect(testiDelCambio({ role: "incoming", kind: "depot", vehicleId: "V9", otherDriver: "G7", atMin: 600, takenMin: 640, mode: "car" }).detail)
      .toBe("rientrata in deposito alle 10:00 · arriva con auto aziendale");
    expect(hhmm(25 * 60 + 5)).toBe("25:05");
    expect(durata(385)).toBe("6h25");
  });
});
