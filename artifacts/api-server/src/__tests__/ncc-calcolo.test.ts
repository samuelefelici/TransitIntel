/**
 * NCC: il costo di un servizio di noleggio con conducente secondo il CCNL
 * ANAV (artt. 20, 26, 28, 29) e le regole aziendali. Ogni test dice da
 * quale articolo viene il numero atteso.
 */
import { describe, it, expect } from "vitest";
import { calcolaServizi, type ServizioNcc } from "../lib/ncc/calcolo";
import {
  PARAMETRI_INIZIALI, controllaParametri, giornoFestivo, minutiPartTime, parametriDelGiorno, type ConducenteNcc, type ParametriNcc,
} from "../lib/ncc/regole";

/* provincia della sede e patrono sono dati dell'azienda: nei test, una sede in provincia «AN» col patrono il 4 maggio */
const P: ParametriNcc = { ...PARAMETRI_INIZIALI, provinciaSede: "AN", patrono: ["05-04"] };
const h = (hh: number, mm = 0) => hh * 60 + mm;
const cent = (x: number) => Math.round(x * 100) / 100;

function servizio(x: Partial<ServizioNcc> = {}): ServizioNcc {
  return {
    id: "s1", data: "2026-11-03" /* martedì */, conducenteId: "c1", provinciaDestinazione: "AN",
    inizio: h(7), fine: h(12), preTurno: 15, guida: 200, altreMansioni: 20, postTurno: 5,
    pasti: 0, pastoRicevuta: null, speseConRicevuta: 0, ...x,
  };
}
/* tempo pieno, residenza di servizio in provincia «AN» ma non nella sede: ha la trasferta */
const pieno: ConducenteNcc = { id: "c1", percentualePartTime: null, provinciaResidenza: "AN", residenzaFuoriSede: true };
const conducenti = (c: ConducenteNcc = pieno) => new Map([[c.id, c]]);
const uno = (s: Partial<ServizioNcc>, c?: ConducenteNcc, p: ParametriNcc[] = [P]) => calcolaServizi([servizio(s)], conducenti(c), p)[0];

describe("i parametri", () => {
  it("quelli di partenza aspettano solo la provincia della sede", () => {
    expect(controllaParametri(PARAMETRI_INIZIALI)).toEqual(["provinciaSede: la sigla di due lettere della provincia della sede"]);
    expect(controllaParametri(P)).toEqual([]);
  });
  it("un parametro fuori misura si dice per nome", () => {
    const e = controllaParametri({ ...P, tariffaOraria: 0, maggiorazioneFestivo: 50, provinciaSede: "Ancona",
      indennitaNoleggio: [{ finoOre: 8, euro: 29 }, { finoOre: 5, euro: 14.5 }, { finoOre: null, euro: 58 }] });
    expect(e.join(" | ")).toMatch(/tariffaOraria.*maggiorazioneFestivo.*provinciaSede.*indennitaNoleggio\[1\]: ore crescenti/);
  });
  it("vale l'ultimo insieme entrato in vigore prima del giorno", () => {
    const nuovi = { ...P, validoDal: "2026-07-01", tariffaOraria: 20 };
    expect(parametriDelGiorno([P, nuovi], "2026-06-30")?.tariffaOraria).toBe(19.21);
    expect(parametriDelGiorno([P, nuovi], "2026-07-01")?.tariffaOraria).toBe(20);
    expect(parametriDelGiorno([nuovi], "2026-06-30")).toBeNull();
  });
});

describe("i giorni festivi (CCNL art. 29)", () => {
  it("domeniche, festività nazionali, Pasquetta e patrono; non i giorni feriali", () => {
    expect(giornoFestivo("2026-11-08", P.patrono)).toBe(true);   // domenica
    expect(giornoFestivo("2026-04-25", P.patrono)).toBe(true);   // Liberazione, sabato
    expect(giornoFestivo("2026-04-06", P.patrono)).toBe(true);   // Lunedì dell'Angelo
    expect(giornoFestivo("2026-05-04", P.patrono)).toBe(true);   // il patrono della sede
    expect(giornoFestivo("2026-12-08", P.patrono)).toBe(true);   // Immacolata, martedì
    expect(giornoFestivo("2026-11-03", P.patrono)).toBe(false);
    expect(giornoFestivo("2026-05-04", [])).toBe(false);         // altro patrono
  });
});

describe("il servizio feriale di giorno", () => {
  it("lavoro = effettivo + 15% del residuo in provincia della sede (art. 26 A)", () => {
    const r = uno({});
    // nastro 300, effettivo 240, residuo 60 → inoperoso 9 → lavoro 249
    expect(r.minuti).toMatchObject({ nastro: 300, effettivo: 240, inoperoso: 9, lavoro: 249, notturno: 0, festivo: 0 });
    expect(r.euro.ordinario).toBe(cent(249 / 60 * 19.21));
    expect(r.euro.maggiorazioni).toBe(0);
    expect(r.euro.indennitaNoleggio).toBe(14.5);   // impegno ≤ 5 h
    expect(r.euro.trasferta).toBe(6);              // residenza di servizio fuori sede
    expect(r.euro.totale).toBe(cent(r.euro.ordinario + 14.5 + 6));
    expect(r.avvisi).toEqual([]);
  });
  it("fuori provincia il residuo conta al 40%", () => {
    expect(uno({ provinciaDestinazione: "PU" }).minuti.inoperoso).toBe(24);
  });
  it("destinazione sconosciuta: 40% e un avviso, non un silenzio", () => {
    const r = uno({ provinciaDestinazione: null });
    expect(r.minuti.inoperoso).toBe(24);
    expect(r.avvisi.join()).toMatch(/provincia della destinazione sconosciuta/);
  });
  it("chi ha la residenza di servizio in sede non ha la trasferta", () => {
    expect(uno({}, { ...pieno, residenzaFuoriSede: false }).euro.trasferta).toBe(0);
  });
  it("«in provincia» è quella della residenza di servizio del conducente (art. 26 A c)", () => {
    const pesarese: ConducenteNcc = { ...pieno, provinciaResidenza: "PU" };
    expect(uno({ provinciaDestinazione: "PU" }, pesarese).minuti.inoperoso).toBe(9);    // 15% di 60
    expect(uno({ provinciaDestinazione: "AN" }, pesarese).minuti.inoperoso).toBe(24);   // 40%: fuori dalla sua provincia
  });
  it("senza residenza scelta vale la provincia della sede, e lo dice", () => {
    const r = uno({}, { ...pieno, provinciaResidenza: null });
    expect(r.minuti.inoperoso).toBe(9);
    expect(r.avvisi.join()).toMatch(/residenza di servizio da scegliere/);
  });
  it("le fasce dell'indennità di noleggio seguono il nastro", () => {
    expect(uno({ fine: h(12, 1) }).euro.indennitaNoleggio).toBe(29);
    expect(uno({ inizio: h(6), fine: h(18) }).euro.indennitaNoleggio).toBe(43.5);
    expect(uno({ inizio: h(6), fine: h(18, 1) }).euro.indennitaNoleggio).toBe(58);
  });
  it("un pasto non è lavoro (art. 26 A b)", () => {
    expect(uno({ inizio: h(7), fine: h(15), pasti: 1 }).minuti).toMatchObject({ nastro: 480, pasti: 60, inoperoso: 27 });
  });
});

describe("notte e festivi (art. 28): fasce per minuto, maggiorazioni non cumulabili", () => {
  it("di notte la maggiorazione è il 25% sul lavoro che cade nella fascia 22–6", () => {
    const r = uno({ inizio: h(4), fine: h(8), guida: 180, altreMansioni: 0 });
    // nastro 240 di cui 120 di notte; lavoro 200 + 15%×40 = 206 → metà di notte
    expect(r.minuti.lavoro).toBe(206);
    expect(r.minuti.notturno).toBe(103);
    expect(r.euro.maggiorazioni).toBe(cent(103 / 60 * 19.21 * 0.25));
  });
  it("di domenica notte vale il 50% del festivo, non 50% + 25%", () => {
    const r = uno({ data: "2026-11-08", inizio: h(20), fine: h(24 - 24), preTurno: 15, guida: 200, altreMansioni: 20, postTurno: 5 });
    // 20:00–24:00: 240′ di cui 120 festivi diurni e 120 festivi notturni → tutto al 50%
    expect(r.minuti.festivo + r.minuti.festivoNotturno).toBe(r.minuti.lavoro);
    expect(r.euro.maggiorazioni).toBe(cent(r.minuti.lavoro / 60 * 19.21 * 0.5));
  });
  it("oltre la mezzanotte: il pezzo nel giorno festivo è festivo", () => {
    // sabato 7/11 dalle 23 alle 01 di domenica 8/11
    const r = uno({ data: "2026-11-07", inizio: h(23), fine: h(1), preTurno: 15, guida: 100, altreMansioni: 0, postTurno: 5 });
    expect(r.minuti.nastro).toBe(120);
    expect(r.minuti.notturno).toBe(r.minuti.festivoNotturno);   // metà sabato notte, metà domenica notte
    expect(r.euro.maggiorazioni).toBe(cent((r.minuti.notturno * 0.25 + r.minuti.festivoNotturno * 0.5) / 60 * 19.21));
  });
  it("le festività infrasettimanali contano (il foglio contava solo la domenica)", () => {
    expect(uno({ data: "2026-12-08" }).minuti.festivo).toBe(249);
  });
});

describe("il part-time (art. 20): ore supplementari al +10%, per giornata", () => {
  /* 67,5% di 6h40 = 4h30 al giorno */
  const part: ConducenteNcc = { ...pieno, percentualePartTime: 67.5 };
  it("oltre l'orario giornaliero, sommando i servizi del giorno, sull'ultimo servizio", () => {
    const servizi = [
      servizio({ id: "mattina", inizio: h(7), fine: h(9), guida: 80, altreMansioni: 20 }),   // lavoro 120
      servizio({ id: "pomeriggio", inizio: h(15), fine: h(18), guida: 140, altreMansioni: 20 }),  // lavoro 180
    ];
    const [m, p] = calcolaServizi(servizi, conducenti(part), [P]);
    expect(m.minuti.supplementari).toBe(0);
    expect(p.minuti.supplementari).toBe(30);
    expect(p.euro.supplementari).toBe(cent(30 / 60 * 19.21 * 0.1));
  });
  it("il tempo pieno non ha supplementari per servizio", () => {
    expect(uno({ inizio: h(6), fine: h(18), guida: 600 }).minuti.supplementari).toBe(0);
  });
  it("il 10% è assorbito dove c'è già il festivo (non cumulabili)", () => {
    const r = uno({ data: "2026-11-08" }, { ...part, percentualePartTime: 50 });   // 3h20
    expect(r.minuti.supplementari).toBe(49);
    expect(r.euro.supplementari).toBe(0);
  });
  it("la giornata del part-time è la sua percentuale di 6h40 (40 ore su 6 giorni)", () => {
    expect(minutiPartTime(67.5)).toBe(270);
    expect(minutiPartTime(50)).toBe(200);
    expect(minutiPartTime(100)).toBe(400);
    expect(uno({}, { ...part, percentualePartTime: 60 }).minuti.supplementari).toBe(9);   // 249 − 240
  });
});

describe("i dati sbagliati non spostano i soldi in silenzio", () => {
  it("tempi oltre il nastro: inoperoso zero e avviso (il foglio lo faceva negativo)", () => {
    const r = uno({ inizio: h(6, 45), fine: h(7, 25), preTurno: 15, guida: 30, altreMansioni: 0, postTurno: 5 });
    expect(r.minuti.inoperoso).toBe(0);
    expect(r.minuti.lavoro).toBe(50);
    expect(r.avvisi.join()).toMatch(/superano il nastro/);
  });
  it("nessuna tariffa in vigore: costo zero e avviso", () => {
    const r = uno({ data: "2023-12-31" });
    expect(r.euro.totale).toBe(0);
    expect(r.avvisi.join()).toMatch(/nessuna tariffa/);
  });
});

describe("pasto e spese", () => {
  it("il pasto si rimborsa con la ricevuta, fino al massimo", () => {
    expect(uno({ pastoRicevuta: 14.3 }).euro.pasto).toBe(14.3);
    const r = uno({ pastoRicevuta: 27 });
    expect(r.euro.pasto).toBe(20);
    expect(r.avvisi.join()).toMatch(/pasto oltre il massimo/);
    expect(uno({ pastoRicevuta: null }).euro.pasto).toBe(0);
  });
  it("le altre spese con ricevuta passano per intero", () => {
    expect(uno({ speseConRicevuta: 12.6 }).euro.spese).toBe(12.6);
  });
});

describe("la giornata di un viaggio di più giorni (art. 26 A)", () => {
  it("6h40 convenzionali più 4 quote orarie al +20%", () => {
    const r = uno({ giornataViaggio: true, inizio: 0, fine: 0 });
    expect(r.minuti.lavoro).toBe(400);
    expect(r.euro.ordinario).toBe(cent(400 / 60 * 19.21));
    expect(r.euro.quoteViaggio).toBe(cent(4 * 19.21 * 1.2));
    expect(r.euro.indennitaNoleggio).toBe(58);
    expect(r.euro.trasferta).toBe(6);
    expect(r.avvisi).toEqual([]);
  });
  it("niente inoperoso né ore supplementari: le quote orarie compensano tutto", () => {
    const r = uno({ giornataViaggio: true, provinciaDestinazione: "RM" }, { ...pieno, percentualePartTime: 50 });
    expect(r.minuti).toMatchObject({ inoperoso: 0, supplementari: 0, lavoro: 400 });
  });
  it("di domenica è festiva", () => {
    expect(uno({ giornataViaggio: true, data: "2026-02-08" }).euro.maggiorazioni).toBe(cent(400 / 60 * 19.21 * 0.5));
  });
});
