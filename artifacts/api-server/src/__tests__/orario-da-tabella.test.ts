/**
 * L'orario da tabella: le corse con gli orari esatti di una tabella (i fogli
 * turno in PDF), sui percorsi del progetto (lib/orario-da-tabella.ts).
 */
import { describe, it, expect } from "vitest";
import {
  secondi, hms, stessoPosto, scegliPercorso, orariDaModello, orariDaDistanze, corseDallaTabella, riepilogoTabella,
  type PercorsoDelProgetto, type OrarioModello,
} from "../lib/orario-da-tabella";

const f = (stopId: string, nome: string, lat: number, lon: number) => ({ stopId, nome, lat, lon });
const andata: PercorsoDelProgetto = {
  id: "v-a", routeId: "r-13", codice: "1/3A", direzione: 0, nome: "Posatora", headsign: "Posatora",
  fermate: [f("s1", "PIAZZA IV NOVEMBRE - PASSETTO (CAPOLINEA)", 43.615, 13.531), f("s2", "PIAZZA CAVOUR", 43.617, 13.516),
            f("s3", "PIAZZA UGO BASSI", 43.603, 13.507), f("s4", "POSATORA CAPOLINEA", 43.598, 13.489)],
};
const ritorno: PercorsoDelProgetto = { ...andata, id: "v-r", codice: "1/3R", direzione: 1, nome: "Passetto",
  fermate: [...andata.fermate].reverse() };
const stamira: PercorsoDelProgetto = { id: "v-91", routeId: "r-91", codice: "91A", direzione: 0, nome: "Pietralacroce", headsign: null,
  fermate: [f("p1", "PIAZZA STAMIRA", 43.62, 13.51), f("p2", "PIETRALACROCE CAPOLINEA", 43.60, 13.54)] };

describe("orario da tabella", () => {
  it("gli orari: oltre la mezzanotte restano oltre", () => {
    expect(secondi("07:40")).toBe(27600);
    expect(secondi("25:22")).toBe(91320);
    expect(secondi("7:4")).toBeNull();
    expect(hms(91320)).toBe("25:22:00");
  });

  it("i nomi delle fermate si riconoscono dalle parole che contano", () => {
    expect(stessoPosto("P.zza Ugo Bassi", "PIAZZA U.BASSI CENTRO")).toBe(true);
    expect(stessoPosto("P.zza IV Novembre - Passetto", "PIAZZA IV NOVEMBRE - PASSETTO (CAPOLINEA)")).toBe(true);
    expect(stessoPosto("Posatora Capolinea", "PIAZZA CAVOUR")).toBe(false);
  });

  it("il percorso: per codice, per codice con la A dell'andata, per capolinea", () => {
    const sc = (r: any, ps: PercorsoDelProgetto[]) => scegliPercorso(r, ps) as any;
    expect(sc({ linea: "1/3", percorso: "1/3R", partenza: "", arrivo: "" }, [andata, ritorno]).percorso.id).toBe("v-r");
    expect(sc({ linea: "91", percorso: "91", partenza: "", arrivo: "" }, [stamira]).scelta).toBe("codice+A");
    const perCapolinea = sc({ linea: "1/3", percorso: "1/3X", da: "Posatora Capolinea", a: "P.zza IV Novembre - Passetto", partenza: "", arrivo: "" }, [andata, ritorno]);
    expect(perCapolinea.percorso.id).toBe("v-r");
    expect(perCapolinea.scelta).toBe("capolinea");
    expect(sc({ linea: "1/3", percorso: "9Z", partenza: "", arrivo: "" }, [andata]).errore).toMatch(/nessun percorso/);
  });

  it("il percorso per id della variante, e con un capolinea solo", () => {
    const sc = (r: any, ps: PercorsoDelProgetto[]) => scegliPercorso(r, ps) as any;
    const a = { ...andata, id: "0b6f4c1e-1111-4a2b-9c3d-0123456789ab" };
    expect(sc({ linea: "1/3", percorso: a.id.toUpperCase(), partenza: "", arrivo: "" }, [a, ritorno]).scelta).toBe("id");
    expect(sc({ linea: "1/3", percorso: "0b6f4c1e-2222-4a2b-9c3d-0123456789ab", partenza: "", arrivo: "" }, [a]).errore).toMatch(/con id/);
    // l'arrivo non si legge: basta la partenza
    const soloDa = sc({ linea: "1/3", percorso: "1/3X", da: "Posatora Capolinea", partenza: "", arrivo: "" }, [andata, ritorno]);
    expect(soloDa.percorso.id).toBe("v-r");
    expect(soloDa.scelta).toBe("capolinea");
    // partenza e arrivo che non stanno sullo stesso percorso: niente scelta a caso
    expect(sc({ linea: "1/3", da: "Posatora Capolinea", a: "Posatora Capolinea", partenza: "", arrivo: "" }, [andata, ritorno]).errore)
      .toMatch(/nessun percorso della linea va da/);
  });

  it("fra più percorsi con gli stessi capolinea vince la durata più vicina, poi il più usato", () => {
    const sc = (r: any, ps: PercorsoDelProgetto[]) => scegliPercorso(r, ps) as any;
    const vecchia: PercorsoDelProgetto = { ...andata, id: "v-vecchia", codice: null, nome: "Strada Vecchia", corse: 7, durataTipica: 30 * 60 };
    const variante: PercorsoDelProgetto = { ...andata, id: "v-variante", codice: null, nome: "Variante", corse: 24, durataTipica: 25 * 60 };
    const doppione: PercorsoDelProgetto = { ...variante, id: "v-doppione", corse: 2 };
    const r = { linea: "22", percorso: "22P", da: "P.zza IV Novembre - Passetto", a: "Posatora Capolinea" };
    const lenta = sc({ ...r, partenza: "17:10", arrivo: "17:41" }, [variante, vecchia, doppione]);
    expect(lenta.percorso.id).toBe("v-vecchia");
    expect(lenta.scelta).toBe("durata");
    expect(lenta.alternative).toBe(3);
    expect(sc({ ...r, partenza: "17:10", arrivo: "17:35" }, [doppione, vecchia, variante]).percorso.id).toBe("v-variante");
    // senza durate note: il più usato
    const senza = [vecchia, variante].map((p) => ({ ...p, durataTipica: null }));
    expect(sc({ ...r, partenza: "17:10", arrivo: "17:35" }, senza).percorso.id).toBe("v-variante");
  });

  it("dal modello: le soste restano, la marcia si stira fino all'arrivo", () => {
    const m = [{ stopId: "a", arrivo: 0, partenza: 0 }, { stopId: "b", arrivo: 600, partenza: 660 }, { stopId: "c", arrivo: 1260, partenza: 1260 }];
    const t = orariDaModello(m, 36000, 36000 + 1860);   // 31 minuti invece di 21
    expect(t[0]).toEqual({ arrivo: 36000, partenza: 36000 });
    expect(t[1]!.partenza - t[1]!.arrivo).toBe(60);     // la sosta resta
    expect(t[2]).toEqual({ arrivo: 37860, partenza: 37860 });
    expect(t[1]!.arrivo).toBe(36000 + 900);             // 10' di marcia → 15'
  });

  it("dalle distanze, quando il percorso non ha corse", () => {
    const t = orariDaDistanze(andata.fermate, 50220, 50220 + 1800);
    expect(t[0]!.partenza).toBe(50220);
    expect(t[3]!.arrivo).toBe(52020);
    expect(t[1]!.arrivo).toBeGreaterThan(50220);
    expect(t[2]!.arrivo).toBeGreaterThan(t[1]!.arrivo);
  });

  it("dalla tabella: corse, errori e avvisi", () => {
    const linee = new Map([["1/3", "r-13"], ["91", "r-91"]]);
    const percorsi = new Map([["r-13", [andata, ritorno]], ["r-91", [stamira]]]);
    const modelli = new Map<string, OrarioModello>([["v-91", { tripId: "t", variantId: "v-91", headsign: "Pietralacroce", serviceLabel: null,
      fermate: [{ stopId: "p1", arrivo: 39600, partenza: 39600 }, { stopId: "p2", arrivo: 40320, partenza: 40320 }] }]]);
    const e = corseDallaTabella([
      { linea: "1/3", percorso: "1/3A", partenza: "13:57", arrivo: "14:27", da: "P.zza IV Novembre - Passetto", a: "Posatora Capolinea", codice: "FI-1" },
      { linea: "91", percorso: "91", partenza: "11:00", arrivo: "11:12", codice: "FI-2" },
      { linea: "1/3", percorso: "1/3A", partenza: "15:07", arrivo: "15:26", a: "P.zza Ugo Bassi" },
      { linea: "8", percorso: "8", partenza: "08:11", arrivo: "08:40" },
      { linea: "1/3", percorso: "1/3A", partenza: "14:00", arrivo: "13:00" },
    ], linee, percorsi, modelli);
    expect(e.corse).toHaveLength(3);
    expect(e.corse[0]!.modello).toBe("distanze");
    expect(e.corse[1]!.modello).toBe("corsa");
    expect(e.corse[1]!.fermate.map((x) => x.arrivo)).toEqual([39600, 40320]);
    expect(e.corse[2]!.avvisi[0]).toMatch(/finisce a «POSATORA CAPOLINEA»/);
    expect(e.errori.map((x) => x.riga)).toEqual([4, 5]);
    expect(e.errori[0]!.errore).toMatch(/linea «8» non trovata/);
    const r = riepilogoTabella(e);
    expect(r.map((x) => [x.linea, x.percorso, x.corse])).toEqual([["1/3", "1/3A", 2], ["91", "91A", 1]]);
    expect(r[0]!.nome).toBe("Posatora");
    expect(r[0]!.alternative).toBe(0);
  });
});
