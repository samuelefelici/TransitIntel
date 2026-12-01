import { describe, expect, it } from "vitest";
import { attese, cambioInDeposito, driverShiftSheetsHtml, pickStops, vehicleLabel, type StopPassage } from "./DriverShiftSheetExport";
import type { DriverShiftData, DriverShiftsResult, RipresaTrip } from "@/pages/fucina/turni-guida/types";

const fermate = (n: number, timepoint?: (i: number) => number | null): StopPassage[] =>
  Array.from({ length: n }, (_, i) => ({
    stopName: `Fermata ${i}`, time: `15:${String(10 + i).padStart(2, "0")}:00`, timepoint: timepoint ? timepoint(i) : 1,
  }));

const corsa = (id: string, dep: number, arr: number, vt: string, extra: Partial<RipresaTrip> = {}): RipresaTrip => ({
  tripId: id, routeId: "r30", routeName: "30", variantCode: "30A", headsign: null,
  departureTime: `${String(Math.floor(dep / 60)).padStart(2, "0")}:${String(dep % 60).padStart(2, "0")}:00`,
  arrivalTime: `${String(Math.floor(arr / 60)).padStart(2, "0")}:${String(arr % 60).padStart(2, "0")}:00`,
  departureMin: dep, arrivalMin: arr, firstStopName: "Ospedale Regionale", lastStopName: "Piazza U.Bassi",
  vehicleId: "U012", vehicleType: vt, ...extra,
});

const turno = (codice: string, trips: RipresaTrip[], vt = "10m"): DriverShiftData => ({
  driverId: codice, type: "intero", nastroStart: "14:59", nastroEnd: "21:03", nastroStartMin: 899, nastroEndMin: 1263,
  nastroMin: 364, nastro: "6:04", workMin: 349, work: "5:49", interruptionMin: 0, interruption: null,
  riprese: [{
    startTime: "14:59", endTime: "21:03", startMin: 899, endMin: 1263, preTurnoMin: 5, preTurnoKind: "auto",
    transferMin: 15, transferType: "auto", transferToStop: "Ospedale Regionale", transferBackMin: 0, transferBackType: "bus",
    workMin: 349, vehicleIds: ["U012"], vehicleType: vt, cambi: [], trips,
  }],
  bdsValidation: { valid: true, violations: [], warnings: [] },
} as unknown as DriverShiftData);

const risultato = (shifts: DriverShiftData[]): DriverShiftsResult => ({
  scenarioName: "Domenica Ancona", date: "2026-11-29", driverShifts: shifts,
} as unknown as DriverShiftsResult);

describe("fermate del percorso sul foglio turno", () => {
  it("non le stampa tutte: al massimo quattro, distribuite lungo il percorso", () => {
    const s = pickStops(fermate(22));
    expect(s).toHaveLength(4);
    const idx = s.map(x => Number(x.stopName.split(" ")[1]));
    expect(idx).toEqual([...idx].sort((a, b) => a - b));          // nell'ordine del percorso
    expect(idx[0]).toBeGreaterThan(0);                            // i capolinea li dice già la scheda
    expect(idx[idx.length - 1]).toBeLessThan(21);
  });

  it("preferisce le fermate orario quando il percorso le distingue", () => {
    const s = pickStops(fermate(12, i => (i === 3 || i === 7 ? 1 : 0)));
    expect(s.map(x => x.stopName)).toEqual(["Fermata 3", "Fermata 7"]);
  });

  it("percorsi corti: le intermedie che ci sono; con 0 nessuna", () => {
    expect(pickStops(fermate(4)).map(x => x.stopName)).toEqual(["Fermata 1", "Fermata 2"]);
    expect(pickStops(fermate(10), 0)).toEqual([]);
    expect(pickStops(undefined)).toEqual([]);
  });
});

describe("foglio turno a schede", () => {
  const trips = [corsa("t1", 920, 936, "10m"), corsa("t2", 945, 970, "10m"), corsa("t3", 1000, 1020, "12m", { vehicleId: "U020" })];
  const stops = { t1: fermate(20), t2: fermate(3), t3: fermate(15) };
  const html = driverShiftSheetsHtml(risultato([turno("A108", trips)]), { maxStops: 4 }, stops, { autoPrint: false });

  it("dice su ogni corsa la dimensione della vettura, e in testata quelle del turno", () => {
    expect(html.match(/class="mezzo">10 m</g)).toHaveLength(2);
    expect(html.match(/class="mezzo">12 m</g)).toHaveLength(1);
    expect(html).toContain("<span>Vettura</span><b>10 m · 12 m</b>");
    expect(vehicleLabel("autosnodato")).toBe("Snodato 18 m");
  });

  it("stampa poche fermate per corsa, al centro della scheda al posto della freccia", () => {
    const tappe = html.match(/class="tappa"/g) ?? [];
    expect(tappe.length).toBe(4 + 1 + 4);   // 20 → 4, 3 → 1 intermedia, 15 → 4
    expect(html.match(/<div class="percorso"><span class="tappa">/g)).toHaveLength(3);
    expect(html).not.toContain('class="binario"');
    expect(html).not.toContain('class="durata"');
    expect(html).not.toContain('class="tappe"');
  });

  it("il numero della linea nel suo colore", () => {
    const colorato = driverShiftSheetsHtml(risultato([turno("A108", trips)]), { lineColors: { r30: "#0033FF", t3: "#FFFF00" } },
      {}, { autoPrint: false });
    expect(colorato.match(/style="--linea:#0033ff;--linea-testo:#ffffff">30</g)).toHaveLength(2);
    expect(colorato).toContain('style="--linea:#ffff00;--linea-testo:#0f172a">30<');   // per corsa vince sulla linea
    // senza colore, una tinta fissa della tavolozza
    expect(html).toMatch(/class="linea" style="--linea:#[0-9a-f]{6};--linea-testo:#ffffff">30</);
  });

  it("la data di esercizio scritta tutta attaccata vale lo stesso", () => {
    const r = { ...risultato([turno("A108", trips)]), date: "20261129" } as DriverShiftsResult;
    const h = driverShiftSheetsHtml(r, {}, {}, { autoPrint: false });
    expect(h).toContain("in vigore dal <b>29/11/2026</b>");
    expect(h).toContain('style="--accento:#DC2626"');      // domenica: festivo
  });

  it("ha l'accento del tipo di giorno e una pagina per turno", () => {
    expect(html).toContain('style="--accento:#DC2626"');      // domenica: festivo, rosso
    expect(html).toContain("@page { size: A4 portrait; margin: 0; }");
    expect(html).toContain("window.adattaFogli()");
    expect(html).not.toContain("window.print(); }, 300");      // autoPrint spento
    expect(html.match(/<article class="foglio-card"/g)).toHaveLength(1);
  });

  it("in stampa la scheda non è alta per forza un'A4: niente pagina bianca dopo ogni turno", () => {
    const stampa = html.slice(html.indexOf("@media print"));
    expect(stampa).toMatch(/\.foglio-card \{[^}]*min-height: 0;[^}]*break-after: page;/);
    // l'adattamento lascia lo spazio dei margini e delle intestazioni del browser
    expect(html).toContain("RISERVA = 30 * MM");
    expect(html).toContain("- RISERVA - SICUREZZA");
  });
});

describe("lo stacco fra le due riprese sul foglio", () => {
  const dueRiprese = (tipo: string, stacco: number): DriverShiftData => {
    const t = turno("A012", [corsa("a", 900, 960, "10m")]);
    const prima = (t as any).riprese[0];
    const seconda = {
      ...prima, startMin: 960 + stacco, endMin: 1100, startTime: "", endTime: "", preTurnoMin: 0, transferMin: 0,
      trips: [corsa("b", 960 + stacco, 1100, "10m")],
    };
    return { ...t, type: tipo, interruptionMin: stacco,
      riprese: [{ ...prima, endMin: 960, endTime: "16:00", transferBackMin: 0 }, seconda] } as unknown as DriverShiftData;
  };
  const foglio = (tipo: string, stacco: number) =>
    driverShiftSheetsHtml(risultato([dueRiprese(tipo, stacco)]), {}, {}, { autoPrint: false });

  it("nell'intero: sosta se corta, riserva (banda verde) oltre i 30 minuti; mai interruzione", () => {
    const sosta = foglio("intero", 25);
    expect(sosta).toContain('<div class="pausa sosta"><span>Sosta 25\' · 16:00 – 16:25</span></div>');
    expect(sosta).toContain("Sosta 00:25");
    expect(sosta).not.toMatch(/Interruzione/);
    const riserva = foglio("intero", 64);
    expect(riserva).toMatch(/<div class="card riserva">\s*<div class="ora">16:00<\/div>\s*<div class="r-centro"><span class="r-nome">Riserva<\/span><span class="r-dett">1h04 · [^<]+<\/span><\/div>\s*<div class="ora">17:04<\/div>/);
    expect(riserva).toContain("Riserva 01:04");
    expect(riserva).not.toMatch(/Interruzione/);
  });

  it("nei semiunici e negli spezzati resta interruzione", () => {
    expect(foglio("semiunico", 90)).toMatch(/<div class="card interruzione">\s*<div class="ora">16:00<\/div>\s*<div class="r-centro"><span class="r-nome">Interruzione<\/span><span class="r-dett">1h30 · non è lavoro<\/span><\/div>\s*<div class="ora">17:30<\/div>/);
    expect(foglio("spezzato", 200)).toContain("Interruzione 03:20");
  });
});

describe("l'intero che rimonta e i passaggi in deposito", () => {
  // come l'A001: rientra in deposito alle 06:46, rimonta alle 07:30 su un'altra vettura
  const a001 = (tipo: string): DriverShiftData => {
    const t = turno("A001", [corsa("a", 340, 358, "10m"), corsa("b", 380, 396, "10m")]);
    const prima = {
      ...(t as any).riprese[0], startMin: 328, endMin: 406, preTurnoMin: 12, transferMin: 0, transferBackMin: 0,
      vehicleIds: ["U001"], trips: [corsa("a", 340, 358, "10m", { vehicleId: "U001" }), corsa("b", 380, 396, "10m", { vehicleId: "U001" })],
      deadheads: [
        { kind: "pullout", fromStop: "Deposito", toStop: "CAPOLINEA NORD", departureMin: 330, arrivalMin: 340, minutes: 10 },
        { kind: "pullin", fromStop: "CAPOLINEA NORD", toStop: "Deposito", departureMin: 396, arrivalMin: 406, minutes: 10 },
      ],
    };
    const seconda = {
      ...prima, startMin: 438, endMin: 700, preTurnoMin: 12, vehicleIds: ["U002"],
      trips: [corsa("c", 460, 479, "10m", { vehicleId: "U002", routeName: "2" }), corsa("d", 482, 700, "10m", { vehicleId: "U002", routeName: "2" })],
      deadheads: [{ kind: "pullout", fromStop: "Deposito", toStop: "CAPOLINEA SUD", departureMin: 450, arrivalMin: 460, minutes: 10 }],
    };
    return { ...t, type: tipo, interruptionMin: 44, riprese: [prima, seconda],
      handovers: [
        { role: "outgoing", atMin: 406, vehicleId: "U001", kind: "depot", otherDriver: "A002", description: "In deposito lascia la vettura U001 al turno A002" },
        { role: "incoming", atMin: 450, takenMin: 450, vehicleId: "U002", kind: "depot", otherDriver: "A002", description: "In deposito prende la vettura U002 dal turno A002" },
        { role: "outgoing", atMin: 700, vehicleId: "U002", kind: "inline", otherDriver: "A101", description: "Al Capolinea Sud lascia la vettura U002 al turno A101" },
      ] } as unknown as DriverShiftData;
  };
  const foglio = (tipo: string) => driverShiftSheetsHtml(risultato([a001(tipo)]), {}, {}, { autoPrint: false });

  it("niente pre-turno quando l'intero rimonta: è già pagato; lo stacco diventa riserva fino al fuorilinea", () => {
    const h = foglio("intero");
    expect(h.match(/<span class="v-et">Pre_Turno<\/span>/g)).toHaveLength(1);       // solo quello d'inizio
    expect(h).toMatch(/<div class="card riserva">\s*<div class="ora">06:46<\/div>[^]*?44&#39; · Deposito<\/span><\/div>\s*<div class="ora">07:30<\/div>/);
  });

  it("i passaggi in deposito non si scrivono, il cambio in linea sì", () => {
    const h = foglio("intero");
    expect(h).not.toMatch(/In deposito (lascia|prende)/);
    expect(h).toContain("Al Capolinea Sud lascia la vettura U002 al turno A101");
    expect(cambioInDeposito({ description: "06:46 · In deposito lascia la vettura U001" } as any)).toBe(true);
    expect(cambioInDeposito({ kind: "inline", description: "In deposito?" } as any)).toBe(false);
  });

  it("nei semiunici il pre-turno della ripresa resta e lo stacco è interruzione", () => {
    const h = foglio("semiunico");
    expect(h.match(/<span class="v-et">Pre_Turno<\/span>/g)).toHaveLength(2);
    expect(h).toMatch(/<div class="card interruzione">\s*<div class="ora">06:46<\/div>[^]*?Interruzione[^]*?<div class="ora">07:18<\/div>/);
    expect(h).not.toContain("card riserva");
  });

  it("un fuorilinea fra due corse divide l'attesa: la sosta è dopo, al capolinea dove porta", () => {
    // 07:45→08:13 a Passetto, fuorilinea 08:16→08:25 verso Tavernelle, corsa alle 08:45
    const t = turno("A008", [corsa("x", 465, 493, "12m", { lastStopName: "PASSETTO" }), corsa("y", 525, 553, "12m", { firstStopName: "TAVERNELLE" })]);
    (t as any).riprese[0].deadheads = [{ kind: "reposition", fromStop: "PASSETTO", toStop: "TAVERNELLE", departureMin: 496, arrivalMin: 505, minutes: 9 }];
    const h = driverShiftSheetsHtml(risultato([t]), {}, {}, { autoPrint: false });
    expect(h).not.toContain("card riserva");
    expect(h).toContain("Sosta 20' · 08:25 – 08:45");
    expect(h.indexOf(">08:16<")).toBeLessThan(h.indexOf("Sosta 20'"));
    expect(attese({ arrivalMin: 493, lastStopName: "PASSETTO" } as any, { departureMin: 525 } as any,
      [{ departureMin: 496, arrivalMin: 505, toStop: "TAVERNELLE" }]))
      .toEqual([{ startMin: 493, endMin: 496, where: "PASSETTO" }, { startMin: 505, endMin: 525, where: "TAVERNELLE" }]);
  });

  it("chi lascia la vettura la lascia prima della sosta, chi la prende dopo", () => {
    const t = turno("A008", [corsa("a", 900, 960, "10m")]);
    const prima = (t as any).riprese[0];
    (t as any).type = "intero";
    (t as any).riprese = [{ ...prima, endMin: 960, endTime: "16:00", transferBackMin: 0 },
      { ...prima, startMin: 979, endMin: 1100, startTime: "", endTime: "", preTurnoMin: 0, transferMin: 0, trips: [corsa("b", 979, 1100, "10m")] }];
    const v = String(prima.vehicleIds?.[0] ?? prima.trips[0].vehicleId);
    (t as any).handovers = [
      { role: "outgoing", atMin: 960, vehicleId: v, kind: "inline", otherDriver: "A006", description: `In Passetto lascia la vettura ${v} al turno A006` },
      { role: "incoming", atMin: 979, takenMin: 979, vehicleId: v, kind: "inline", otherDriver: "A003", description: `In Passetto prende la vettura ${v} dal turno A003` },
    ];
    const h = driverShiftSheetsHtml(risultato([t]), {}, {}, { autoPrint: false });
    const lascia = h.indexOf(`lascia la vettura ${v}`), sosta = h.indexOf("Sosta 19'"), prende = h.indexOf(`prende la vettura ${v}`);
    expect(lascia).toBeGreaterThan(-1);
    expect(lascia).toBeLessThan(sosta);
    expect(sosta).toBeLessThan(prende);
  });

  it("nel piede lo stacco dell'intero è quello delle righe, auto escluse", () => {
    // rientra in auto 10:07→10:17, riparte in auto 10:34→10:44: 17′ fermi, non 37′
    const t = turno("A004", [corsa("a", 585, 607, "12m")]);
    const prima = (t as any).riprese[0];
    (t as any).type = "intero";
    (t as any).interruptionMin = 37;
    (t as any).riprese = [{ ...prima, endMin: 617, serviceEndMin: 607, transferBackMin: 10 },
      { ...prima, startMin: 629, endMin: 793, serviceStartMin: 644, preTurnoMin: 5, transferMin: 10, trips: [corsa("b", 660, 695, "12m")] }];
    const h = driverShiftSheetsHtml(risultato([t]), {}, {}, { autoPrint: false });
    expect(h).toContain("Sosta 17' · 10:17 – 10:34");
    expect(h).toContain("Sosta 00:17");
    expect(h).not.toContain("Riserva 00:37");
  });

  it("una sosta lunga al capolinea fra due corse è riserva", () => {
    const t = turno("A050", [corsa("x", 900, 960, "10m", { lastStopName: "Capolinea Nord" }), corsa("y", 1000, 1060, "10m")]);
    const h = driverShiftSheetsHtml(risultato([t]), {}, {}, { autoPrint: false });
    expect(h).toContain('<span class="r-dett">40&#39; · Capolinea Nord</span>');
    expect(h).not.toContain("Sosta 40");
  });
});
