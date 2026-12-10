/**
 * NCC: dalla destinazione scritta a mano al comune, e dal foglio aziendale
 * (un foglio per mese, colonne cambiate nel tempo) ai servizi da ricalcolare.
 */
import { describe, it, expect } from "vitest";
import { chiave, localitaDa, riconosciDestinazione, trovaLuogo, ESTERO } from "../lib/ncc/luoghi";
import { leggiStorico } from "../lib/ncc/import-storico";
import { rapportoStorico } from "../lib/ncc/rapporto";
import { PARAMETRI_INIZIALI } from "../lib/ncc/regole";
import { leggiXlsxFogli, type FoglioLetto } from "../lib/xlsx-leggi";
import { Stili, scriviXlsx } from "../lib/xlsx-mini";

/* le località dell'azienda: nel programma arrivano dall'archivio, qui le scrive il test */
const LOC = localitaDa([
  ["Falconara", { comune: "Falconara Marittima", provincia: "AN" }],
  ["Saltara", { comune: "Colli Al Metauro", provincia: "PU", nota: "comune soppresso nel 2017" }],
  ["Ostia Antica", { comune: "Roma", provincia: "RM", nota: "frazione" }],
  ["Civitanova", { comune: "Civitanova Marche", provincia: "MC" }],
  ["San Marino", { comune: "San Marino", provincia: ESTERO, nota: "estero" }],
]);

describe("le destinazioni", () => {
  it("la chiave ignora maiuscole, accenti, apostrofi e trattini", () => {
    expect(chiave("Città Sant’Angelo")).toBe(chiave("Citta' Sant'Angelo"));
    expect(chiave("Montecatini Terme")).toBe(chiave("Montecatini-Terme"));
    expect(chiave("  AUTRÙ   Paolo ")).toBe(chiave("Autru Paolo"));
  });
  it("comuni dell'elenco, frazioni e comuni soppressi", () => {
    expect(trovaLuogo("Ancona")).toMatchObject({ provincia: "AN" });
    expect(trovaLuogo("Città di Castello")).toMatchObject({ provincia: "PG" });
    expect(trovaLuogo("Falconara")).toBeNull();                 // senza le località dell'azienda
    expect(trovaLuogo("FALCONARA", LOC)).toMatchObject({ comune: "Falconara Marittima", provincia: "AN" });
    expect(trovaLuogo("Saltara", LOC)).toMatchObject({ comune: "Colli Al Metauro", provincia: "PU" });
    expect(trovaLuogo("Ostia antica", LOC)).toMatchObject({ comune: "Roma", provincia: "RM" });
    expect(trovaLuogo("San Marino", LOC)).toMatchObject({ provincia: ESTERO });
    expect(trovaLuogo("tour delle marche", LOC)).toBeNull();
  });
  it("più destinazioni: in provincia solo se lo sono tutte", () => {
    expect(riconosciDestinazione("GENGA + OSIMO", "AN")).toMatchObject({ provincia: "AN", multipla: true });
    expect(riconosciDestinazione("fabriano+civitanova", "AN", LOC)).toMatchObject({ provincia: "MC", multipla: true });
    expect(riconosciDestinazione("Osimo + Atlantide", "AN")).toMatchObject({ provincia: null, ignote: ["Atlantide"] });
    expect(riconosciDestinazione("", "AN").provincia).toBeNull();
  });
});

/** Un foglio come lo scrive Excel: date seriali, ore in frazione di giorno. */
const ser = (iso: string) => String(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000 + 25_569);
const ora = (hh: number, mm = 0) => String((hh * 60 + mm) / 1440);

const vecchio: FoglioLetto = {
  nome: "Giugno", nascosto: false,
  righe: [
    ["Data", "Operatotre", "Destinazione", "Provincia", "km", "Inizio", "Fine", "Nastro", "Pre_turno", "Guida", "Altre_mansioni", "Posto turno", "Inoperoso", "Lavoro", "Trasferta", "Indennità_noleggio", "Indennità Trasferta", "Di_cui_Notturno", "di Cui Domenicale", "Rimborsi", "TK", "Lavoro", "Rimborsi", "TK", "Festivo", "Notturno", "Trasferta", "Costo"],
    [ser("2024-06-29"), "Pisa Riccardo", "Ancona", "AN", "60", ora(14, 45), String(1 + 20 / 1440), null, ora(0, 15), ora(8), ora(0), ora(0, 5), null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, "250.5"],
    [ser("2024-06-30"), "Autrù Paolo", "Falconara", null, null, ora(7), ora(9), null, ora(0, 15), ora(1, 30), ora(0), ora(0, 5), null, null, null, null, null, null, null, "12,50 €", null, null, null, null, null, null, null, null],
    [],
    ["Pisa Riccardo", "=riepilogo", null],
  ],
};
const nuovo: FoglioLetto = {
  nome: "novembre26", nascosto: false,
  righe: [
    ["CECK ANDREA", "DATA", "OPERATORE", "DESTINAZIONE", "PR", "ORARIO INIZIO", "ORARIO\nFINE", "NASTRO", "PRE TURNO", "TEMPO GUIDA", "TEMPO ALTRE MANSIONI", "POST TURNO", "TEMPO INOPEROSO", "LAVORO", "TRASFERTA", "INDENNITA' NOLEGGIO", "INDENNITA' TRASFERTA", "TEMPO NOTTURNO", "TEMPO LAVORO DOMENICALE", "SPESE TRACCIATE", "SPESE NON TRACCIATE", "TK", "LAVORO", "TICKET RESTAURANT", "FESTIVO", "NOTTURNO", "TRASFERTA", "COSTO", "azienda fatturatrice del servizio"],
    ["ok", ser("2026-11-02"), "Autru Paolo", "Osimo", null, ora(7), ora(8), null, ora(0, 15), ora(1), ora(0), ora(0, 5), null, null, null, null, null, null, null, "10", null, null, null, null, null, null, null, null /* #RIF! */, "Azienda B"],
    [null, ser("2026-11-03"), "Pisa Ruccardo", "Milano", null, null, null],
    [null, ser("2026-11-04"), "VerdolinI Samuele", "Ancona", null, ora(7), "x"],
    [null, null, "Pisa Riccardo"],
  ],
};

describe("lo storico dal foglio aziendale", () => {
  const l = leggiStorico([vecchio, nuovo, { nome: "OD_Comuni", nascosto: true, righe: [["DESCRIZIONE COMUNE", "PROV."]] }, { nome: "Foglio1", nascosto: false, righe: [] }]);

  it("trova le colonne per nome in tutti i formati e salta riepiloghi, fogli vuoti e nascosti", () => {
    expect(l.righe.map(r => `${r.foglio}!${r.riga}`)).toEqual(["Giugno!2", "Giugno!3", "novembre26!2", "novembre26!3"]);
    expect(l.saltati.map(s => s.foglio)).toEqual(["OD_Comuni", "Foglio1"]);
    expect(l.scartate).toEqual([{ foglio: "novembre26", riga: 4, motivo: "orario di inizio o di fine illeggibile" }]);
  });
  it("legge orari, tempi, spese, costo, azienda e controllo", () => {
    const [a, b, c] = l.righe;
    expect(a).toMatchObject({ data: "2024-06-29", inizio: 885, fine: 20, preTurno: 15, guida: 480, postTurno: 5, costoFoglio: 250.5, giornataViaggio: false });
    expect(b).toMatchObject({ destinazione: "Falconara", speseConRicevuta: 12.5, costoFoglio: null });
    expect(c).toMatchObject({ verifica: "ok", aziendaFatturatrice: "Azienda B", speseConRicevuta: 10, costoFoglio: null });
  });
  it("una riga senza orari è una giornata di viaggio", () => {
    expect(l.righe[3]).toMatchObject({ destinazione: "Milano", giornataViaggio: true });
  });
  it("unisce gli operatori scritti in modi diversi e propone quelli simili", () => {
    const autru = l.operatori.find(o => o.chiave === "autru paolo");
    expect(autru).toMatchObject({ varianti: ["Autru Paolo", "Autrù Paolo"], servizi: 2 });
    expect(l.simili).toEqual([{ a: "Pisa Riccardo", b: "Pisa Ruccardo" }]);
  });
  it("il rapporto confronta il costo ricalcolato con quello del foglio senza il suo +10%", () => {
    const r = rapportoStorico(l, [{ ...PARAMETRI_INIZIALI, provinciaSede: "AN" }],
      new Map([["pisa riccardo", { percentualePartTime: null, provinciaResidenza: "AN", residenzaFuoriSede: true }]]), LOC);
    expect(r.mesi.map(m => [m.mese, m.servizi, m.costiMancanti])).toEqual([["2024-06", 2, 1], ["2026-11", 2, 2]]);
    const giugno = r.mesi[0];
    expect(giugno.costoFoglio).toBe(250.5);
    expect(giugno.costoFoglioNetto).toBe(227.73);
    expect(giugno.differenza).toBe(Math.round((giugno.costo - 250.5 / 1.1) * 100) / 100);
    expect(r.senzaContratto).toEqual(["Autru Paolo", "Autrù Paolo", "Pisa Ruccardo"]);
    expect(r.righe[1].luogo.luoghi[0]).toMatchObject({ comune: "Falconara Marittima", provincia: "AN" });
  });
});

describe("il lettore di tutti i fogli", () => {
  it("rilegge una cartella di più fogli scritta da xlsx-mini, nell'ordine", () => {
    const buf = scriviXlsx([
      { nome: "Giugno", righe: [["Data", "Operatore"], [45472, "Pisa Riccardo"]] },
      { nome: "Luglio", righe: [["Data"], []] },
    ], new Stili());
    const f = leggiXlsxFogli(buf);
    expect(f.map(x => [x.nome, x.nascosto])).toEqual([["Giugno", false], ["Luglio", false]]);
    expect(f[0].righe).toEqual([["Data", "Operatore"], ["45472", "Pisa Riccardo"]]);
    expect(f[1].righe).toEqual([["Data"]]);
  });
});
