/**
 * Le righe del Confronto Scenari: chi vince ogni riga (anche a pari merito),
 * i rapporti per persona e per km nelle sezioni, gli avvisi, e il documento
 * per il PDF con la coppa accanto al vincitore.
 */
import { describe, it, expect } from "vitest";
import {
  vincitori, chiVince, sezioniDelConfronto, verdettoDelConfronto, avvisiDelConfronto,
  classificaDelConfronto, posizioniDellaRiga, regolaDellaClassifica,
  type Piano, type Riga, type MetrichePiano,
} from "./confronto-righe";
import { confrontoHtml } from "./confronto-pdf";

const r = (valori: (number | null)[], dir: Riga["dir"]): Riga => ({ label: "x", valori, dir, fmt: String });

const planning = {
  routes: 10, trips: 300, stops: 200, networkKm: 150, population: 100000, coveredPopulation: 80000, coveragePct: 80,
  comuniServed: 1, trafficStopsMeasured: 0, avgCongestion: 0.2, stopsInCongestionPct: 10, intermodalHubsServed: 2,
  intermodalHubsTotal: 3, populationIntermodalAccess: 5000, interchangeStops: 20,
};
const metriche = (o: Partial<MetrichePiano>): MetrichePiano => ({
  corse: 337, vetture: 15, oreServizio: 133.5, kmLinea: 2300, kmVuoto: 197.6, costoVetture: 2600, turni: 32, interi: 32,
  semiunici: 0, spezzati: 0, supplementi: 0, oreLavoro: 204.2, oreNastro: 205.2, cambi: 22, costoGuida: 5513,
  costoTotale: 8113, incasso: 6000, margine: -2113, copertura: 74, costoDichiarato: 13631, persone: 32,
  kmPerPersona: 71.9, kmPerVettura: 153.3, costoPerKm: 3.53, costoGuidaPerKm: 2.4, marginePerKm: -0.92, kmStimati: false, ...o,
});
const piano = (nome: string, m: Partial<MetrichePiano>, materialized = true): Piano => ({
  chiave: nome, nome, progetto: { id: "p", name: "Domenica <Ancona>" }, turniMacchina: { id: "tm", name: "TM" },
  turniGuida: { id: "tg", name: "TG" }, materialized, planning, metriche: metriche(m),
});

describe("chi vince una riga", () => {
  it("uno solo, pari merito, o nessuno sui neutri", () => {
    expect(vincitori(r([21, 15, 16], "down"))).toEqual([1]);
    expect(vincitori(r([21, 15, 15], "down"))).toEqual([1, 2]);
    expect(vincitori(r([1, 2], "neutral"))).toEqual([]);
    expect(vincitori(r([1, null], "up"))).toEqual([]);
    expect(chiVince(r([21, 15, 16], "down"))).toEqual({ testo: "B", unico: true });
    expect(chiVince(r([21, 15, 15], "down"))).toEqual({ testo: "B = C", unico: false });
    expect(chiVince(r([1, 2], "neutral"))).toEqual({ testo: "—", unico: false });
  });
});

describe("le sezioni del confronto", () => {
  const piani = [
    piano("Servizio attuale", { corse: 447, vetture: 21, kmLinea: 3100, turni: 37, supplementi: 1, persone: 38,
      costoTotale: 10700, kmPerPersona: 81.6, kmPerVettura: 147.6, costoPerKm: 3.45, marginePerKm: -0.6, costoDichiarato: null }),
    piano("Soluzione 32 interi", {}),
  ];
  const gruppi = sezioniDelConfronto(piani);
  const righe = Object.fromEntries(gruppi.flatMap((g) => g.sezioni.flatMap((s) => s.righe.map((x) => [x.label, x]))));

  it("ci sono i rapporti per persona, per vettura e per km, col verso giusto", () => {
    expect(gruppi.map((g) => g.sezioni.map((s) => s.chiave))).toEqual([
      ["macchina", "guida", "carico", "costi", "rapporti"], ["rete", "intermodalita", "traffico"],
    ]);
    expect(righe["Km in linea per persona"]!.dir).toBe("up");
    expect(righe["Costo per km in linea"]!.dir).toBe("down");
    expect(chiVince(righe["Km in linea per persona"]!).testo).toBe("A");
    expect(chiVince(righe["Costo per km in linea"]!).testo).toBe("A");
    // il totale più basso è di chi fa meno servizio: vince B, ma il costo al km lo vince A
    expect(chiVince(righe["Costo giornaliero"]!).testo).toBe("B");
    // il costo dichiarato è solo informativo
    expect(righe["Costo dichiarato dal calcolo"]!.dir).toBe("neutral");
  });

  it("il carico di lavoro dei turni guida: meno pesanti e meno guida senza scendere vince", () => {
    const g = sezioniDelConfronto([
      piano("x", { caricoMedio: 46.3, caricoMax: 73, turniPesanti: 4, turniLeggeri: 14, quotaGuida: 69.6,
        guidaSenzaScendereMax: 180, turniOltre2hSenzaScendere: 5, senzaPausaMax: 335 }),
      piano("y", { caricoMedio: 43.3, caricoMax: 77, turniPesanti: 3, turniLeggeri: 17, quotaGuida: 70.1,
        guidaSenzaScendereMax: 180, turniOltre2hSenzaScendere: 3, senzaPausaMax: 330 }),
    ]);
    const carico = g[0]!.sezioni.find((s) => s.chiave === "carico")!;
    const riga = (l: string) => carico.righe.find((x) => x.label === l)!;
    expect(chiVince(riga("Indice di carico medio (0–100)")).testo).toBe("B");
    expect(chiVince(riga("Indice del turno più pesante")).testo).toBe("A");
    expect(chiVince(riga("Guida senza scendere (max)")).testo).toBe("A = B");
    expect(chiVince(riga("Lavoro passato alla guida")).testo).toBe("—");
    expect(riga("Senza una pausa di 15′ (max)").fmt(335)).toBe("5h35");
    // senza turni guida la riga è vuota, non zero
    const vuoto = sezioniDelConfronto([piano("x", { caricoMedio: null }), piano("y", {})]);
    expect(vuoto[0]!.sezioni.find((s) => s.chiave === "carico")!.righe[0]!.valori).toEqual([null, null]);
  });

  it("gli avvisi: corse diverse, km stimati, progetto non materializzato", () => {
    const a = avvisiDelConfronto(piani);
    expect(a).toHaveLength(1);
    expect(a[0]).toContain("A 447 · B 337");
    expect(a[0]).toContain("rapporti per persona e per km");
    const altri = avvisiDelConfronto([piano("x", { kmStimati: true }, false), piano("y", {})]);
    expect(altri.some((x) => x.includes("Per A mancano i percorsi"))).toBe(true);
    // niente gergo: si dice cosa manca e cosa resta vuoto
    expect(altri.some((x) => x.startsWith("Per A non trovo in Planning Studio le corse dei turni"))).toBe(true);
    expect(altri.join(" ")).not.toMatch(/materializzat|feed/);
  });

  it("senza corse trovate la pianificazione è vuota, non zero", () => {
    const g = sezioniDelConfronto([piano("x", {}, false), piano("y", {})]);
    const linee = g[1]!.sezioni[0]!.righe.find((x) => x.label === "Linee")!;
    expect(linee.valori).toEqual([null, 10]);
    expect(chiVince(g[1]!.sezioni[0]!.righe.find((x) => x.label === "Popolazione coperta")!).testo).toBe("—");
  });

  it("km a vuoto: se la rete li paga non vince chi ne fa meno, e si vedono quelli pagati", () => {
    const pagati = sezioniDelConfronto([piano("x", { kmVuoto: 280, kmVuotoPagati: 280 }), piano("y", { kmVuoto: 198, kmVuotoPagati: 198 })]);
    const macchina = pagati[0]!.sezioni[0]!.righe;
    const vuoto = macchina.find((x) => x.label === "Km a vuoto")!;
    expect(vuoto.dir).toBe("neutral");
    expect(chiVince(vuoto).testo).toBe("—");
    expect(macchina.find((x) => x.label === "di cui pagati")!.valori).toEqual([280, 198]);
    const nonPagati = sezioniDelConfronto([piano("x", { kmVuoto: 280, kmVuotoPagati: 0 }), piano("y", { kmVuoto: 198, kmVuotoPagati: 0 })]);
    const v2 = nonPagati[0]!.sezioni[0]!.righe.find((x) => x.label === "Km a vuoto")!;
    expect(chiVince(v2).testo).toBe("B");
    expect(nonPagati[0]!.sezioni[0]!.righe.some((x) => x.label === "di cui pagati")).toBe(false);
  });

  it("il documento per il PDF: coppa accanto al vincitore, colonna Vince, nomi scappati, avvisi e nota sui costi", () => {
    const v = verdettoDelConfronto(gruppi, piani.length);
    const html = confrontoHtml(piani, gruppi, v, { generatoIl: new Date("2026-11-29T18:00:00Z") });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<th class=\"chi\">Vince</th>");
    // la riga del costo per km: coppa sul valore di A e «A» nella colonna Vince
    const costoKm = html.slice(html.indexOf("Costo per km in linea"));
    expect(costoKm.slice(0, costoKm.indexOf("</tr>"))).toMatch(/class="num vince"><span class="coppa">🏆<\/span> € 3,45.*class="chi vince">🏆 A</);
    expect(html).toContain("Domenica &lt;Ancona&gt;");
    expect(html).not.toContain("Domenica <Ancona>");
    expect(html).toContain("A 447 · B 337");
    expect(html).toContain("stesso modo per tutti i piani");
    expect(v.tot.reduce((s, x) => s + x, 0)).toBeGreaterThan(0);
  });
});

describe("la classifica: un medagliere", () => {
  it("le posizioni di una riga: pari merito alla stessa, nessuna sui neutri o senza valore", () => {
    expect(posizioniDellaRiga(r([21, 15, 16], "down"))).toEqual([3, 1, 2]);
    expect(posizioniDellaRiga(r([21, 15, 15], "down"))).toEqual([3, 1, 1]);
    expect(posizioniDellaRiga(r([1, 3, null], "up"))).toEqual([2, 1, null]);
    expect(posizioniDellaRiga(r([1, 2], "neutral"))).toEqual([null, null]);
    expect(posizioniDellaRiga(r([1, null], "up"))).toEqual([null, null]);
  });

  it("stesse corse: tutti gli indicatori contano, si ordina per ori, poi argenti, poi bronzi", () => {
    const pp = [
      piano("A", { costoPerKm: 3.2, marginePerKm: -0.5, vetture: 16 }),
      piano("B", { costoPerKm: 3.5, marginePerKm: -0.9, vetture: 15 }),
    ];
    const g = sezioniDelConfronto(pp);
    const c = classificaDelConfronto(g, pp);
    expect(c.corseDiverse).toBe(false);
    expect(c.escluse).toEqual([]);
    // A vince costo per km e margine per km; B vince le vetture (un totale, che qui conta)
    const ori = c.posti.find((x) => x.piano === 0)!.ori;
    expect(ori).toBeGreaterThanOrEqual(2);
    expect(c.posti.find((x) => x.piano === 1)!.ori).toBeGreaterThanOrEqual(1);
    expect(c.posti[0]!.posizione).toBe(1);
    expect(c.righeContate).toBeGreaterThan(5);
  });

  it("corse diverse: i totali del giorno non danno medaglie, i rapporti sì", () => {
    const pp = [
      piano("vecchio", { corse: 447, vetture: 21, costoTotale: 11000, costoPerKm: 3.1, marginePerKm: -0.4 }),
      piano("nuovo", { corse: 337, vetture: 16, costoTotale: 8100, costoPerKm: 3.5, marginePerKm: -0.9 }),
    ];
    const g = sezioniDelConfronto(pp);
    const c = classificaDelConfronto(g, pp);
    expect(c.corseDiverse).toBe(true);
    expect(c.escluse).toEqual(expect.arrayContaining(["Vetture", "Costo giornaliero", "Turni guida", "Margine giornaliero"]));
    expect(c.escluse).not.toContain("Costo per km in linea");
    // senza i totali il vecchio, che costa meno al km, non perde per le vetture in più
    const vecchio = c.posti.find((x) => x.piano === 0)!;
    const nuovo = c.posti.find((x) => x.piano === 1)!;
    expect(vecchio.ori).toBeGreaterThan(0);
    expect(vecchio.ori + vecchio.argenti).toBe(nuovo.ori + nuovo.argenti);
    expect(regolaDellaClassifica(c)).toContain("non coprono le stesse corse");
  });

  it("pari medaglie: stessa posizione e nessun vincitore", () => {
    const pp = [piano("A", {}), piano("B", {})];
    const c = classificaDelConfronto(sezioniDelConfronto(pp), pp);
    expect(c.posti.map((x) => x.posizione)).toEqual([1, 1]);
    expect(c.vincitore).toBeNull();
  });

  it("il PDF apre con la classifica: posti, medaglie, sintesi, poi le tabelle", () => {
    const pp = [
      piano("vecchio <festivo>", { corse: 447, costoPerKm: 3.1, marginePerKm: -0.4 }),
      piano("32 interi", { costoPerKm: 3.5, marginePerKm: -0.9 }),
      piano("30 turni", { costoPerKm: 3.3, marginePerKm: -0.6 }),
    ];
    const g = sezioniDelConfronto(pp);
    const c = classificaDelConfronto(g, pp);
    const html = confrontoHtml(pp, g, verdettoDelConfronto(g, pp.length), { classifica: c });
    const iClass = html.indexOf(">Classifica<"), iSint = html.indexOf("I piani in sintesi"), iTab = html.indexOf("Turni macchina e guida");
    expect(iClass).toBeGreaterThan(0);
    expect(iSint).toBeGreaterThan(iClass);
    expect(iTab).toBeGreaterThan(iSint);
    expect((html.match(/class="posto p/g) ?? []).length).toBe(3);
    expect(html).toContain("🥇");
    expect(html).toContain("vecchio &lt;festivo&gt;");
    expect(html).not.toContain("vecchio <festivo>");
    // ogni sezione su una pagina, colonne uguali in tutte le tabelle
    expect((html.match(/<section class="blocco">/g) ?? []).length).toBeGreaterThan(5);
    expect(html).toContain("table-layout: fixed");
  });
});
