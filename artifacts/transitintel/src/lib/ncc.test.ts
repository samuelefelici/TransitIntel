import { describe, expect, it } from "vitest";
import {
  bozzaDi, bozzaNuova, cellaCsv, csvRiepilogo, csvServizi, daPercentuale, datiDaBozza, durata, euro, giorno, hhmm, inPercentuale,
  leggiDurata, leggiEuro, leggiOra, leggiPatrono, mesiDaMostrare, nomeMese, orario, patronoLeggibile, perSalvare, unioniScelte,
  bozzaTariffe, tariffeDaBozza, eViaggio, giorniTra, giornoDelViaggio, leggiPercentualePartTime, partTimeLeggibile, viaggioDaBozza,
  bozzaDiPrenotazione, bozzaPrenotazioneNuova, byteLeggibili, datiDaBozzaPrenotazione, meseVicino, orarioNelGiorno, orarioPrenotazione,
  prenotazioniDelGiorno, ruoliNccUtente, settimaneDelMese, vetturaLeggibile,
  bozzaDaIncarico, consuntivoLeggibile, daConsuntivare, inUnGiorno, senzaMargine, totaliEconomia,
  type MeseNcc, type ParametriNcc, type PrenotazioneNcc, type ServizioNcc,
} from "./ncc";

const servizio: ServizioNcc = {
  id: "s1", data: "2026-11-02", conducenteId: "c1", conducente: "Rossi Mario", destinazione: "Roma",
  inizio: 7 * 60, fine: 13 * 60, preTurno: 15, guida: 300, altreMansioni: 0, postTurno: 5, pasti: 1, pastoRicevuta: 18.5,
  speseConRicevuta: 0, speseSenzaRicevuta: 0, giornataViaggio: false, aziendaFatturatrice: null, nota: "",
  origine: "manuale", origineRif: null, costoFoglio: null, verificato: false, viaggioId: null, incaricoId: null,
};

describe("orari e durate", () => {
  it("si scrivono e si rileggono", () => {
    expect(hhmm(7 * 60 + 5)).toBe("07:05");
    expect(hhmm(1440 + 20)).toBe("00:20");
    expect(hhmm(null)).toBe("");
    expect(leggiOra("7")).toBe(420);
    expect(leggiOra("07:05")).toBe(425);
    expect(leggiOra("7.30")).toBe(450);
    expect(leggiOra("24:00")).toBeNull();
    expect(leggiOra("7:60")).toBeNull();
    expect(leggiOra("")).toBeNull();
    expect(durata(320)).toBe("5:20");
    expect(durata(1500)).toBe("25:00");
    expect(leggiDurata("1:30")).toBe(90);
    expect(leggiDurata("90")).toBe(90);
    expect(leggiDurata("")).toBe(0);
    expect(leggiDurata("1:75")).toBeNull();
    expect(leggiDurata("25:00")).toBeNull();
  });
  it("l'orario del servizio, anche oltre la mezzanotte, e la giornata di viaggio", () => {
    expect(orario(servizio)).toBe("07:00–13:00");
    expect(orario({ inizio: 22 * 60, fine: 2 * 60, giornataViaggio: false })).toBe("22:00–02:00 +1");
    expect(orario({ inizio: null, fine: null, giornataViaggio: true })).toBe("giornata di viaggio");
  });
});

describe("importi, mesi e giorni", () => {
  it("euro all'italiana, in lettura e in scrittura", () => {
    expect(euro(12345.5).replace(/\s/g, " ")).toBe("12.345,50 €");
    expect(leggiEuro("12,50")).toBe(12.5);
    expect(leggiEuro("€ 1.234,56")).toBe(1234.56);
    expect(leggiEuro("12.5")).toBe(12.5);
    expect(leggiEuro("")).toBe(0);
    expect(leggiEuro("-3")).toBeNull();
    expect(leggiEuro("dodici")).toBeNull();
  });
  it("il nome del mese e del giorno", () => {
    expect(nomeMese("2026-11")).toBe("novembre 2026");
    expect(giorno("2026-11-02")).toBe("lun 02/11");
  });
  it("i mesi da offrire: con servizi, chiusi e quello di oggi, dal più recente", () => {
    const m = mesiDaMostrare([{ mese: "2025-09", servizi: 71, daVerificare: 0, chiusoIl: "2026-10-01T10:00:00Z" }], new Date(2026, 11, 10));
    expect(m.map(x => x.mese)).toEqual(["2026-12", "2025-09"]);
  });
});

describe("il modulo del servizio", () => {
  it("andata e ritorno: dal servizio al modulo e di nuovo all'API, uguale", () => {
    const r = datiDaBozza(bozzaDi(servizio));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { id: _i, conducente: _c, origine: _o, origineRif: _r, costoFoglio: _f, verificato: _v, viaggioId: _g, incaricoId: _n, ...atteso } = servizio;
    expect(r.dati).toEqual(atteso);
  });
  it("un servizio nuovo parte da oggi se il mese è questo, altrimenti dal primo", () => {
    expect(bozzaNuova("2026-12", new Date(2026, 11, 10)).data).toBe("2026-12-10");
    expect(bozzaNuova("2026-11", new Date(2026, 11, 10)).data).toBe("2026-11-01");
  });
  it("dice il primo errore, con le parole del modulo", () => {
    const b = bozzaNuova("2026-11", new Date(2026, 11, 10), "c1");
    expect(datiDaBozza({ ...b, conducenteId: "" })).toEqual({ ok: false, errore: "Scegli il conducente" });
    expect(datiDaBozza(b)).toMatchObject({ ok: false, errore: expect.stringMatching(/inizio/) });
    expect(datiDaBozza({ ...b, inizio: "07:00", fine: "07:00" })).toMatchObject({ ok: false, errore: "Inizio e fine coincidono" });
    expect(datiDaBozza({ ...b, inizio: "07:00", fine: "09:00", guida: "1h" })).toMatchObject({ ok: false, errore: expect.stringMatching(/guida/) });
    expect(datiDaBozza({ ...b, inizio: "07:00", fine: "09:00", pasti: "9" })).toMatchObject({ ok: false, errore: "Pasti: da 0 a 5" });
    expect(datiDaBozza({ ...b, inizio: "07:00", fine: "09:00", speseConRicevuta: "boh" })).toMatchObject({ ok: false, errore: expect.stringMatching(/spese con ricevuta/) });
  });
  it("la giornata di viaggio non ha orari", () => {
    const r = datiDaBozza({ ...bozzaNuova("2026-11", new Date(2026, 11, 10), "c1"), giornataViaggio: true, inizio: "07:00" });
    expect(r).toMatchObject({ ok: true, dati: { giornataViaggio: true, inizio: null, fine: null } });
  });
});

describe("il viaggio di più giorni", () => {
  const b = { ...bozzaNuova("2026-11", new Date(2026, 11, 10), "c1"), destinazione: " Parigi ", nota: "gita" };
  it("un rientro dopo la partenza fa un viaggio; lo stesso giorno, o vuoto, no", () => {
    expect(eViaggio(b)).toBe(false);
    expect(eViaggio({ ...b, fino: "2026-11-01" })).toBe(false);
    expect(eViaggio({ ...b, fino: "2026-11-03" })).toBe(true);
  });
  it("i giorni, la partenza e il rientro compresi, anche a cavallo dei mesi", () => {
    expect(giorniTra("2026-10-30", "2026-11-02")).toBe(4);
    expect(giorniTra("2026-11-02", "2026-11-02")).toBe(1);
    expect(giorniTra("2026-11-03", "2026-11-02")).toBe(0);
    expect(giornoDelViaggio("2026-11-01", { id: "v", dal: "2026-10-30", al: "2026-11-02", giorni: 4 })).toBe("Viaggio · giorno 3 di 4");
  });
  it("dal modulo all'API, o il primo errore", () => {
    expect(viaggioDaBozza({ ...b, fino: "2026-11-04" })).toEqual({
      ok: true, viaggio: { data: "2026-11-01", fino: "2026-11-04", conducenteId: "c1", destinazione: "Parigi", aziendaFatturatrice: null, nota: "gita" },
    });
    expect(viaggioDaBozza({ ...b, fino: "2026-11-01" })).toMatchObject({ ok: false, errore: expect.stringMatching(/rientro/) });
    expect(viaggioDaBozza({ ...b, fino: "2026-12-15" })).toMatchObject({ ok: false, errore: expect.stringMatching(/31 giorni/) });
    expect(viaggioDaBozza({ ...b, fino: "2026-11-04", conducenteId: "" })).toEqual({ ok: false, errore: "Scegli il conducente" });
  });
});

describe("il part-time in percentuale del tempo pieno", () => {
  it("si legge con la virgola o il punto, vuoto è il tempo pieno", () => {
    expect(leggiPercentualePartTime("67,5")).toBe(67.5);
    expect(leggiPercentualePartTime(" 50% ")).toBe(50);
    expect(leggiPercentualePartTime("")).toBeNull();
    expect(leggiPercentualePartTime("100")).toBeUndefined();
    expect(leggiPercentualePartTime("0")).toBeUndefined();
    expect(leggiPercentualePartTime("metà")).toBeUndefined();
  });
  it("si mostra con le ore al giorno su 6h40", () => {
    expect(partTimeLeggibile(67.5)).toBe("67,5% · 4:30 al giorno");
    expect(partTimeLeggibile(null)).toBe("tempo pieno");
  });
});

describe("le tariffe nel modulo", () => {
  it("percentuali e patrono", () => {
    expect(inPercentuale(0.25)).toBe("25");
    expect(inPercentuale(0.155)).toBe("15,5");
    expect(daPercentuale("25")).toBe(0.25);
    expect(daPercentuale("15,5 %")).toBe(0.155);
    expect(daPercentuale("%10%")).toBe(0.1);
    expect(daPercentuale("")).toBeNull();
    expect(patronoLeggibile("05-04")).toBe("04/05");
    expect(leggiPatrono("4/5")).toEqual(["05-04"]);
    expect(leggiPatrono("")).toEqual([]);
    expect(leggiPatrono("31/13")).toBeNull();
  });
  it("si salvano senza data e senza i problemi", () => {
    const p = { validoDal: "2024-01-01", tariffaOraria: 19.21, problemi: ["x"] } as unknown as ParametriNcc;
    expect(perSalvare(p)).toEqual({ tariffaOraria: 19.21 });
  });
});

describe("il modulo delle tariffe", () => {
  const p: ParametriNcc = {
    validoDal: "2024-01-01", tariffaOraria: 19.21, maggiorazioneFestivo: 0.5, maggiorazioneNotturno: 0.25, maggiorazioneSupplementare: 0.1,
    inoperosoInProvincia: 0.15, inoperosoFuoriProvincia: 0.4, provinciaSede: "RM", notturnoDalle: 1320, notturnoAlle: 360, patrono: ["06-29"],
    trasferta: 6, indennitaNoleggio: [{ finoOre: 5, euro: 14.5 }, { finoOre: 8, euro: 29 }, { finoOre: null, euro: 58 }],
    pastoMassimo: 20, minutiPerPasto: 60,
    giornataViaggio: { minutiConvenzionali: 400, quoteOrarie: 4, maggiorazioneQuote: 0.2, indennitaNoleggio: 58 },
  };
  it("andata e ritorno uguale", () => {
    const b = bozzaTariffe(p);
    expect(b).toMatchObject({ tariffaOraria: "19,21", maggiorazioneNotturno: "25", notturnoDalle: "22:00", patrono: "29/06", viaggioMinuti: "6:40" });
    expect(tariffeDaBozza(b)).toEqual({ ok: true, parametri: p });
  });
  it("gli errori, con le parole del modulo", () => {
    const b = bozzaTariffe(p);
    expect(tariffeDaBozza({ ...b, provinciaSede: "R" })).toEqual({ ok: false, errore: "Provincia della sede: la sigla di due lettere" });
    expect(tariffeDaBozza({ ...b, maggiorazioneNotturno: "" })).toEqual({ ok: false, errore: "Maggiorazione notturna: una percentuale" });
    expect(tariffeDaBozza({ ...b, fasce: [{ finoOre: "", euro: "10" }, { finoOre: "8", euro: "29" }] }))
      .toEqual({ ok: false, errore: "Fascia 1: solo l'ultima può essere «oltre»" });
    expect(tariffeDaBozza({ ...b, notturnoAlle: "25:00" })).toEqual({ ok: false, errore: "Notturno alle: un orario (22:00)" });
  });
});

describe("l'import", () => {
  const prova = {
    conducenti: [
      { chiave: "pisa riccardo", varianti: ["Pisa Riccardo"], servizi: 40, inArchivio: true },
      { chiave: "pisa ruccardo", varianti: ["Pisa Ruccardo"], servizi: 1, inArchivio: false },
      { chiave: "verdi anna", varianti: ["Verdi Anna"], servizi: 3, inArchivio: false },
      { chiave: "verdi ana", varianti: ["Verdi Ana"], servizi: 5, inArchivio: false },
    ],
    simili: [{ a: "Pisa Riccardo", b: "Pisa Ruccardo" }, { a: "Verdi Anna", b: "Verdi Ana" }],
  };
  it("resta il nome con più servizi, e solo le coppie scelte", () => {
    expect(unioniScelte(prova, new Set([0]))).toEqual({ "pisa ruccardo": "pisa riccardo" });
    expect(unioniScelte(prova, new Set([0, 1]))).toEqual({ "pisa ruccardo": "pisa riccardo", "verdi anna": "verdi ana" });
    expect(unioniScelte(prova, new Set())).toEqual({});
  });
});

describe("l'esportazione", () => {
  const mese: MeseNcc = {
    mese: "2026-11", chiuso: false, parametri: ["2024-01-01"], totale: 150.5, viaggi: [],
    righe: [{
      servizio: { ...servizio, destinazione: "Roma; centro" },
      luogo: { luoghi: [{ comune: "Roma", provincia: "RM" }], ignote: [], provincia: "RM", multipla: false },
      costo: {
        servizioId: "s1", parametriDal: "2024-01-01",
        minuti: { nastro: 360, effettivo: 320, pasti: 60, inoperoso: 40, lavoro: 336, notturno: 0, festivo: 0, festivoNotturno: 0, supplementari: 96 },
        euro: { ordinario: 100, maggiorazioni: 0, supplementari: 10.25, quoteViaggio: 0, indennitaNoleggio: 29, trasferta: 6, pasto: 5.25, spese: 0, totale: 150.5 },
        avvisi: ["ricevuta del pasto oltre il massimo"],
      },
    }],
    riepilogo: [{
      conducenteId: "c1", conducente: "Rossi Mario", servizi: 1, minutiLavoro: 336, minutiNotturno: 0, minutiFestivo: 0,
      euro: { ordinario: 100, maggiorazioni: 0, supplementari: 10.25, quoteViaggio: 0, indennitaNoleggio: 29, trasferta: 6, pasto: 5.25, spese: 0, totale: 150.5 },
    }],
  };
  it("il riepilogo: decimali con la virgola, separatore «;», la riga del totale", () => {
    const righe = csvRiepilogo(mese).replace(/^﻿/, "").trim().split("\r\n");
    expect(righe[0]).toBe("Conducente;Servizi;Ore di lavoro;Ore notturne;Ore festive;Ordinario;Maggiorazioni;Supplementari;Quote di viaggio;Indennità di noleggio;Trasferta;Pasto;Spese;Totale");
    expect(righe[1]).toBe("Rossi Mario;1;5:36;0:00;0:00;100;0;10,25;0;29;6;5,25;0;150,5");
    expect(righe[2]).toBe("Totale;1;;;;100;0;10,25;0;29;6;5,25;0;150,5");
  });
  it("i servizi: le celle con «;» fra virgolette", () => {
    const riga = csvServizi(mese).trim().split("\r\n")[1];
    expect(riga.startsWith('2026-11-02;Rossi Mario;"Roma; centro";Roma (RM);07:00–13:00;5:36;0:00;0:00;100;')).toBe(true);
    expect(riga.endsWith(";no;ricevuta del pasto oltre il massimo")).toBe(true);
  });
});

describe("cellaCsv", () => {
  it("il testo che comincia come una formula non si esegue nel foglio di calcolo", () => {
    expect(cellaCsv("=HYPERLINK(\"x\")")).toBe(`"'=HYPERLINK(""x"")"`);
    expect(cellaCsv("+39 333")).toBe("'+39 333");
    expect(cellaCsv("-prova")).toBe("'-prova");
    expect(cellaCsv("@SOMMA")).toBe("'@SOMMA");
    expect(cellaCsv("Roma")).toBe("Roma");
  });
  it("i numeri restano numeri, anche negativi, con la virgola", () => {
    expect(cellaCsv(-45.214)).toBe("-45,21");
    expect(cellaCsv(12)).toBe("12");
  });
  it("il punto e virgola e le virgolette si racchiudono", () => {
    expect(cellaCsv("a; b")).toBe(`"a; b"`);
  });
});

/* ── Il calendario (NCC 5/6) ──────────────────────────────────────────────── */

describe("il calendario delle prenotazioni", () => {
  const p = (x: Partial<PrenotazioneNcc>): PrenotazioneNcc => ({
    id: "a", dal: "2027-03-10", oraInizio: 480, al: "2027-03-10", oraFine: 1080, cliente: null, destinazione: "Lago", descrizione: null,
    note: null, prezzo: null, conducentiConsigliati: [], annullataIl: null, stato: "da_assegnare", creatoIl: "", aggiornatoIl: "",
    incarichi: [], documenti: [], ...x,
  });

  it("i ruoli NCC di chi guarda: l'amministratore li ha tutti", () => {
    expect(ruoliNccUtente({ role: "admin" })).toEqual(["sales", "operations", "accounting"]);
    expect(ruoliNccUtente({ role: "user", ncc: ["accounting", "x", "sales"] })).toEqual(["sales", "accounting"]);
    expect(ruoliNccUtente({ role: "user" })).toEqual([]);
    expect(ruoliNccUtente(null)).toEqual([]);
  });

  it("le settimane del mese: da lunedì a domenica, con i giorni dei mesi accanto", () => {
    const marzo = settimaneDelMese("2027-03");
    expect(marzo[0]).toEqual(["2027-03-01", "2027-03-02", "2027-03-03", "2027-03-04", "2027-03-05", "2027-03-06", "2027-03-07"]);
    expect(marzo).toHaveLength(5);
    expect(marzo[4][6]).toBe("2027-04-04");
    /* un mese che comincia di domenica: sei righe */
    const agosto = settimaneDelMese("2027-08");
    expect(agosto[0][0]).toBe("2027-07-26");
    expect(agosto[0][6]).toBe("2027-08-01");
    expect(agosto).toHaveLength(6);
    expect(agosto[5][6]).toBe("2027-09-05");
    /* febbraio di 28 giorni che comincia di lunedì: quattro righe */
    expect(settimaneDelMese("2027-02")).toHaveLength(4);
    for (const s of [...marzo, ...agosto]) expect(s).toHaveLength(7);
  });

  it("i mesi vicini, anche a cavallo dell'anno", () => {
    expect(meseVicino("2027-01", -1)).toBe("2026-12");
    expect(meseVicino("2026-12", 1)).toBe("2027-01");
    expect(meseVicino("2027-03", 0)).toBe("2027-03");
  });

  it("le prenotazioni di un giorno: quelle che lo toccano, prima le attive", () => {
    const elenco = [
      p({ id: "tardi", oraInizio: 900, oraFine: 960 }),
      p({ id: "annullata", oraInizio: 300, oraFine: 400, stato: "annullata" }),
      p({ id: "presto", oraInizio: 360, oraFine: 400 }),
      p({ id: "lungo", dal: "2027-03-08", al: "2027-03-12", oraInizio: 1200 }),
      p({ id: "altro", dal: "2027-03-11", al: "2027-03-11" }),
    ];
    expect(prenotazioniDelGiorno(elenco, "2027-03-10").map(x => x.id)).toEqual(["lungo", "presto", "tardi", "annullata"]);
    expect(prenotazioniDelGiorno(elenco, "2027-03-11").map(x => x.id)).toEqual(["lungo", "altro"]);
    expect(prenotazioniDelGiorno(elenco, "2027-03-13")).toEqual([]);
  });

  it("l'orario: in un giorno, su più giorni, e dentro ogni giorno del calendario", () => {
    expect(orarioPrenotazione(p({}))).toBe("08:00–18:00");
    const notte = p({ oraInizio: 1320, al: "2027-03-11", oraFine: 120 });
    expect(orarioPrenotazione(notte)).toBe("10/03 22:00 → 11/03 02:00");
    expect(orarioNelGiorno(notte, "2027-03-10")).toBe("22:00 →");
    expect(orarioNelGiorno(notte, "2027-03-11")).toBe("→ 02:00");
    expect(orarioNelGiorno(p({ al: "2027-03-12" }), "2027-03-11")).toBe("tutto il giorno");
    expect(orarioNelGiorno(p({}), "2027-03-10")).toBe("08:00–18:00");
  });

  it("le dimensioni di un file", () => {
    expect(byteLeggibili(512)).toBe("512 byte");
    expect(byteLeggibili(350 * 1024)).toBe("350 kB");
    expect(byteLeggibili(1.25 * 1024 * 1024)).toBe("1,3 MB");
    expect(byteLeggibili(-1)).toBe("");
  });

  it("il modulo: una prenotazione nuova, da correggere, e controllata come la controlla l'API", () => {
    const b = { ...bozzaPrenotazioneNuova("2027-03-10"), oraInizio: "08:00", oraFine: "18:00", destinazione: "  Gita   al lago ", prezzo: "480,456" };
    const r = datiDaBozzaPrenotazione(b);
    expect(r).toEqual({ ok: true, dati: {
      dal: "2027-03-10", oraInizio: 480, al: "2027-03-10", oraFine: 1080, cliente: null, destinazione: "Gita al lago",
      descrizione: null, note: null, prezzo: 480.46, conducentiConsigliati: [],
    } });
    const errore = (x: Partial<typeof b>) => { const e = datiDaBozzaPrenotazione({ ...b, ...x }); return e.ok ? "" : e.errore; };
    expect(errore({ oraFine: "08:00" })).toMatch(/fine viene prima/);
    expect(errore({ al: "2027-03-09" })).toMatch(/fine viene prima/);
    expect(errore({ al: "2027-03-11", oraFine: "02:00" })).toBe("");
    expect(errore({ al: "2027-04-10" })).toBe("Al più 31 giorni");
    expect(errore({ al: "2027-04-09" })).toBe("");
    expect(errore({ oraInizio: "" })).toMatch(/ora di inizio/);
    expect(errore({ destinazione: "  " })).toBe("Manca la destinazione");
    expect(errore({ prezzo: "tanto" })).toMatch(/prezzo/);
    expect(errore({ prezzo: "" })).toBe("");
    expect(errore({ consigliati: Array.from({ length: 11 }, (_, i) => `c${i}`) })).toMatch(/Al più 10/);
    /* da correggere: torna uguale */
    const salvata = p({ cliente: "Scuola", prezzo: 1200.5, conducentiConsigliati: [{ id: "c1", nome: "Rossi" }] });
    const di = bozzaDiPrenotazione(salvata);
    expect(di).toMatchObject({ al: "", oraInizio: "08:00", prezzo: "1200,5", consigliati: ["c1"] });
    expect(datiDaBozzaPrenotazione(di)).toMatchObject({ ok: true, dati: { prezzo: 1200.5, cliente: "Scuola", conducentiConsigliati: ["c1"] } });
  });

  it("la vettura dell'Officina come si sceglie", () => {
    expect(vetturaLeggibile({ numero: "512", modello: "Bus 12 m", targa: "AB123CD", stato: "attivo" })).toBe("512 · Bus 12 m · AB123CD");
    expect(vetturaLeggibile({ numero: "7", modello: null, targa: null, stato: "attivo" })).toBe("7");
  });
});

describe("il consuntivo dagli incarichi e il margine", () => {
  const p = (x: Partial<PrenotazioneNcc>): PrenotazioneNcc => ({
    id: "a", dal: "2027-03-10", oraInizio: 480, al: "2027-03-10", oraFine: 1080, cliente: null, destinazione: "Lago", descrizione: null,
    note: null, prezzo: 1000, conducentiConsigliati: [], annullataIl: null, stato: "assegnata", creatoIl: "", aggiornatoIl: "",
    incarichi: [], documenti: [], ...x,
  });
  const economia = (x: Partial<NonNullable<PrenotazioneNcc["economia"]>>) =>
    ({ costo: 0, margine: null, consuntivati: 0, incarichi: 1, senzaTariffa: 0, ...x });

  it("in un giorno: lo stesso giorno, o la notte fino al mattino dopo", () => {
    expect(inUnGiorno(p({}))).toBe(true);
    expect(inUnGiorno(p({ oraInizio: 1320, al: "2027-03-11", oraFine: 120 }))).toBe(true);
    /* fino al giorno dopo ma oltre l'ora d'inizio: sono due giornate */
    expect(inUnGiorno(p({ oraInizio: 600, al: "2027-03-11", oraFine: 700 }))).toBe(false);
    expect(inUnGiorno(p({ al: "2027-03-12", oraFine: 120 }))).toBe(false);
    /* a cavallo del mese e dell'anno */
    expect(inUnGiorno(p({ dal: "2027-12-31", oraInizio: 1380, al: "2028-01-01", oraFine: 60 }))).toBe(true);
  });

  it("il modulo del consuntivo: giorni, orari e destinazione venduti, il conducente dell'incarico", () => {
    const uno = bozzaDaIncarico(p({}), { conducenteId: "c7" });
    expect(uno).toMatchObject({ data: "2027-03-10", fino: "", conducenteId: "c7", destinazione: "Lago", inizio: "08:00", fine: "18:00",
      giornataViaggio: false, guida: "", preTurno: "0:15", postTurno: "0:05" });
    const notte = bozzaDaIncarico(p({ oraInizio: 1320, al: "2027-03-11", oraFine: 120 }), { conducenteId: "c7" });
    expect(notte).toMatchObject({ data: "2027-03-10", fino: "", inizio: "22:00", fine: "02:00" });
    /* più giorni: un viaggio di giornate convenzionali, senza orari */
    const viaggio = bozzaDaIncarico(p({ dal: "2027-05-30", al: "2027-06-02", oraFine: 600 }), { conducenteId: "c7" });
    expect(viaggio).toMatchObject({ data: "2027-05-30", fino: "2027-06-02", inizio: "", fine: "" });
  });

  it("il consuntivo come si legge", () => {
    expect(consuntivoLeggibile({ dal: "2027-03-10", al: "2027-03-10", giorni: 1, viaggio: false })).toBe("il 10/03");
    expect(consuntivoLeggibile({ dal: "2027-05-30", al: "2027-06-02", giorni: 4, viaggio: true })).toBe("dal 30/05 al 02/06 · 4 giornate");
  });

  it("da consuntivare: assegnato e finito prima di oggi", () => {
    expect(daConsuntivare(p({}), "2027-03-11")).toBe(true);
    expect(daConsuntivare(p({}), "2027-03-10")).toBe(false);
    expect(daConsuntivare(p({ stato: "consuntivata" }), "2027-04-01")).toBe(false);
    expect(daConsuntivare(p({ stato: "da_assegnare" }), "2027-04-01")).toBe(false);
    expect(daConsuntivare(p({ stato: "annullata" }), "2027-04-01")).toBe(false);
  });

  it("perché manca il margine", () => {
    expect(senzaMargine(p({}))).toBeNull();
    expect(senzaMargine(p({ economia: economia({ consuntivati: 1, costo: 300, margine: 700 }) }))).toBeNull();
    expect(senzaMargine(p({ economia: economia({ incarichi: 0 }) }))).toBe("nessun incarico");
    expect(senzaMargine(p({ economia: economia({}) }))).toBe("manca un consuntivo");
    expect(senzaMargine(p({ economia: economia({ incarichi: 3, consuntivati: 1 }) }))).toBe("mancano 2 consuntivi");
    expect(senzaMargine(p({ economia: economia({ consuntivati: 1, senzaTariffa: 1 }) }))).toBe("tariffe mancanti");
    expect(senzaMargine(p({ prezzo: null, economia: economia({ consuntivati: 1 }) }))).toBe("prezzo da definire");
    expect(senzaMargine(p({ stato: "annullata", economia: economia({ incarichi: 0 }) }))).toBe("annullato");
  });

  it("i totali contano solo i servizi col margine, arrotondati al centesimo", () => {
    const elenco = [
      p({ prezzo: 1000.1, economia: economia({ consuntivati: 1, costo: 300.05, margine: 700.05 }) }),
      p({ prezzo: 500.2, economia: economia({ consuntivati: 1, costo: 600.15, margine: -99.95 }) }),
      p({ prezzo: 800, economia: economia({}) }),
      p({ prezzo: null, economia: economia({ consuntivati: 1, costo: 100 }) }),
      p({}),
    ];
    expect(totaliEconomia(elenco)).toEqual({ servizi: 2, prezzo: 1500.3, costo: 900.2, margine: 600.1 });
    expect(totaliEconomia([])).toEqual({ servizi: 0, prezzo: 0, costo: 0, margine: 0 });
  });
});
