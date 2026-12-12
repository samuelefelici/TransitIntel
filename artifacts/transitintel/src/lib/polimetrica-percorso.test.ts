import { describe, it, expect } from "vitest";
import { fattiSuTotale, giorniDa, passiDelConfronto, passoDiAdesso, type DatiDelPercorso, type IdPasso, type Passo } from "./polimetrica-percorso";
import type { TotaliRiepilogo } from "./polimetrica-confronto";

/* dati inventati */
const ADESSO = new Date("2026-06-15T10:00:00Z");
const CARICAMENTO = { caricataIl: "2026-06-10T09:00:00Z", caricataDa: "prova", filePunti: null, fileRighe: null, punti: 300, righe: 12000 };
const totali = (altro: Partial<TotaliRiepilogo> = {}): TotaliRiepilogo => ({
  linee: 4, percorsi: 8, salvati: 0, proposte: 7, senza: 1, punti: 80, abbinati: 70,
  coppie: 200, cambiano: 12, cambianoNeiSalvati: 0, spente: 2, mancano: 1, ...altro,
});
const dati = (altro: Partial<DatiDelPercorso> = {}): DatiDelPercorso => ({
  caricamento: CARICAMENTO,
  linee: { tutte: 10, da_abbinare: 6, abbinata: 4, esclusa: 0, proposte: 3 },
  conPunti: 9, totali: totali(), adesso: ADESSO, ...altro,
});
const stati = (passi: Passo[]) => Object.fromEntries(passi.map((p) => [p.id, p.stato])) as Record<IdPasso, Passo["stato"]>;
const passo = (passi: Passo[], id: IdPasso) => passi.find((p) => p.id === id)!;

describe("il confronto passo per passo", () => {
  it("senza polimetrica si comincia dal caricamento, e il resto aspetta", () => {
    const p = passiDelConfronto(dati({ caricamento: null, linee: { tutte: 0, da_abbinare: 0, abbinata: 0, esclusa: 0, proposte: 0 }, totali: null }));
    expect(stati(p)).toEqual({ aggiorna: "daFare", guarda: "bloccato", abbina: "bloccato", rivedi: "bloccato", scarica: "bloccato" });
    expect(passoDiAdesso(p)).toBe("aggiorna");
    expect(fattiSuTotale(p)).toEqual({ fatti: 0, totale: 4 });
  });

  it("caricata, si abbinano le linee; i percorsi delle linee già abbinate si possono già rivedere", () => {
    const p = passiDelConfronto(dati());
    expect(stati(p)).toEqual({ aggiorna: "fatto", guarda: "facoltativo", abbina: "daFare", rivedi: "daFare", scarica: "bloccato" });
    expect(passoDiAdesso(p)).toBe("abbina");
    expect(passo(p, "abbina")).toMatchObject({ testo: "6 linee da abbinare, 3 con la proposta di Cerbero.", avanzamento: { fatti: 4, totale: 10 } });
    expect(passo(p, "aggiorna").testo).toBe("300 punti e 12.000 righe, caricati 5 giorni fa.");
    expect(passo(p, "guarda").testo).toBe("9 linee hanno i punti tariffari: nel banco delle polimetriche le guardi una per una.");
  });

  it("con le linee abbinate si rivedono i percorsi; il file è pronto dal primo percorso salvato", () => {
    const linee = { tutte: 10, da_abbinare: 0, abbinata: 7, esclusa: 3, proposte: 0 };
    const p = passiDelConfronto(dati({ linee, totali: totali({ salvati: 3, proposte: 4, senza: 1, cambianoNeiSalvati: 5 }) }));
    expect(stati(p)).toMatchObject({ abbina: "fatto", rivedi: "daFare", scarica: "pronto" });
    expect(passo(p, "abbina").testo).toBe("7 linee abbinate, 3 escluse.");
    expect(passo(p, "rivedi")).toMatchObject({
      testo: "3 su 8 percorsi con l'abbinamento salvato; 4 proposte da rivedere; 1 senza proposta, da fare a mano.",
      avanzamento: { fatti: 3, totale: 8 },
    });
    expect(passo(p, "scarica").testo).toBe("5 coppie cambiano fascia nei 3 percorsi salvati.");
    expect(passo(p, "scarica").avviso).toMatch(/solo i percorsi salvati/);
    expect(passoDiAdesso(p)).toBe("rivedi");
    /* il file è pronto ma non conta: mancano ancora dei percorsi */
    expect(fattiSuTotale(p)).toEqual({ fatti: 2, totale: 4 });
  });

  it("tutto rivisto: resta da scaricare il file", () => {
    const linee = { tutte: 10, da_abbinare: 0, abbinata: 10, esclusa: 0, proposte: 0 };
    const p = passiDelConfronto(dati({ linee, totali: totali({ salvati: 8, proposte: 0, senza: 0, cambianoNeiSalvati: 1 }) }));
    expect(stati(p)).toMatchObject({ rivedi: "fatto", scarica: "pronto" });
    expect(passo(p, "scarica")).toMatchObject({ testo: "1 coppia cambia fascia nei 8 percorsi salvati.", avviso: null });
    expect(passoDiAdesso(p)).toBe("scarica");
    expect(fattiSuTotale(p)).toEqual({ fatti: 4, totale: 4 });
  });

  it("mentre il riepilogo si conta, il passo dei percorsi lo dice", () => {
    const p = passiDelConfronto(dati({ totali: null }));
    expect(passo(p, "rivedi")).toMatchObject({ stato: "daFare", testo: "Conto i percorsi…", avanzamento: null });
    expect(passo(p, "scarica").stato).toBe("bloccato");
  });

  it("tutte escluse non basta: serve almeno una linea abbinata", () => {
    const p = passiDelConfronto(dati({ linee: { tutte: 2, da_abbinare: 0, abbinata: 0, esclusa: 2, proposte: 0 }, totali: null }));
    expect(passo(p, "abbina").stato).toBe("daFare");
    expect(passo(p, "rivedi").stato).toBe("bloccato");
  });

  it("una polimetrica vecchia si fa notare", () => {
    const p = passiDelConfronto(dati({ caricamento: { ...CARICAMENTO, caricataIl: "2026-04-01T09:00:00Z" } }));
    expect(passo(p, "aggiorna").avviso).toMatch(/più di 30 giorni/);
    expect(passiDelConfronto(dati()).find((x) => x.id === "aggiorna")!.avviso).toBeNull();
  });

  it("conta i giorni interi dal caricamento", () => {
    expect(giorniDa("2026-06-15T08:00:00Z", ADESSO)).toBe(0);
    expect(giorniDa("2026-06-14T09:00:00Z", ADESSO)).toBe(1);
    expect(giorniDa("non è una data", ADESSO)).toBeNull();
    expect(giorniDa("2026-06-20T09:00:00Z", ADESSO)).toBe(0);
  });
});
