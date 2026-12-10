/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — il rapporto dello storico: quanto diceva il foglio, quanto è davvero
 * ───────────────────────────────────────────────────────────────────────────
 * Dai servizi letti (import-storico.ts) al costo ricalcolato (calcolo.ts),
 * mese per mese e servizio per servizio, con il motivo di ogni differenza.
 *
 * Il costo del foglio comprendeva un +10% sul totale, che non è un costo del
 * lavoro: si confronta il costo ricalcolato con quello del foglio senza quel
 * 10% (`ricaricoDelFoglio`). Le voci che il foglio pagava e
 * le regole attuali no (il buono pasto fisso senza ricevuta) o viceversa
 * (festività infrasettimanali) si vedono nelle colonne voce per voce.
 *
 * Il contratto dei conducenti (part-time, residenza di servizio) lo passa chi
 * chiama: lo storico non lo dice. Chi non c'è conta a tempo pieno, senza
 * trasferta e con la residenza nella sede, e il rapporto lo segnala.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { calcolaServizi, provinciaDiRiferimento, type CostoServizio, type ServizioNcc } from "./calcolo";
import type { LetturaStorico, RigaStorico } from "./import-storico";
import { riconosciDestinazione, type Localita, type Riconoscimento } from "./luoghi";
import { parametriDelGiorno, type ConducenteNcc, type ParametriNcc } from "./regole";

export interface RigaRapporto {
  riga: RigaStorico;
  luogo: Riconoscimento;
  costo: CostoServizio;
}

export interface MeseRapporto {
  /** «YYYY-MM» */
  mese: string;
  servizi: number;
  /** servizi il cui costo nel foglio era un errore di Excel o vuoto */
  costiMancanti: number;
  /** il costo che il foglio mostrava, e lo stesso senza il suo +10% */
  costoFoglio: number;
  costoFoglioNetto: number;
  /** costo ricalcolato */
  costo: number;
  /** costo ricalcolato − costo del foglio senza il +10% (servizi senza costo nel foglio compresi) */
  differenza: number;
  voci: Record<keyof CostoServizio["euro"], number>;
}

export interface Rapporto {
  mesi: MeseRapporto[];
  righe: RigaRapporto[];
  /** destinazioni non riconosciute, con quante volte compaiono */
  destinazioniIgnote: { testo: string; volte: number }[];
  /** quanti servizi hanno ciascun avviso */
  avvisi: { testo: string; volte: number }[];
  /** operatori senza contratto indicato (contati a tempo pieno e senza trasferta) */
  senzaContratto: string[];
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Il testo dell'avviso senza i numeri, per contarli insieme. */
const tipoAvviso = (a: string) => a.replace(/\d+(?:[.,]\d+)?/g, "n").replace(/\(n′\)/g, "");

export function rapportoStorico(
  lettura: LetturaStorico,
  parametri: readonly ParametriNcc[],
  /** contratto per chiave dell'operatore (import-storico.ts: operatoreChiave) */
  contratti: ReadonlyMap<string, Omit<ConducenteNcc, "id">>,
  /** le località dell'azienda (frazioni, comuni soppressi, estero) */
  localita?: Localita,
  /** il +10% che il foglio metteva sul totale */
  ricaricoDelFoglio = 0.1,
): Rapporto {
  const conducenti = new Map<string, ConducenteNcc>();
  const senzaContratto = new Set<string>();
  for (const r of lettura.righe) {
    const c = contratti.get(r.operatoreChiave);
    if (!c) senzaContratto.add(r.operatore);
    conducenti.set(r.operatoreChiave, { id: r.operatoreChiave, ...(c ?? { percentualePartTime: null, provinciaResidenza: null, residenzaFuoriSede: false }) });
  }
  /* la destinazione multipla si riconosce rispetto alla provincia del conducente, come il calcolo */
  const luoghi = lettura.righe.map(r => {
    const p = parametriDelGiorno(parametri as ParametriNcc[], r.data);
    return riconosciDestinazione(r.destinazione, p ? provinciaDiRiferimento(conducenti.get(r.operatoreChiave), p) : "", localita);
  });
  const servizi: ServizioNcc[] = lettura.righe.map((r, i) => ({
    id: `${r.foglio}!${r.riga}`, data: r.data, conducenteId: r.operatoreChiave,
    provinciaDestinazione: luoghi[i].provincia,
    inizio: r.inizio, fine: r.fine,
    preTurno: r.preTurno, guida: r.guida, altreMansioni: r.altreMansioni, postTurno: r.postTurno,
    pasti: 0, pastoRicevuta: null, speseConRicevuta: r.speseConRicevuta,
    giornataViaggio: r.giornataViaggio,
  }));
  const costi = calcolaServizi(servizi, conducenti, parametri);
  const righe: RigaRapporto[] = lettura.righe.map((r, i) => ({ riga: r, luogo: luoghi[i], costo: costi[i] }));

  const mesi = new Map<string, MeseRapporto>();
  for (const x of righe) {
    const k = x.riga.data.slice(0, 7);
    const m = mesi.get(k) ?? {
      mese: k, servizi: 0, costiMancanti: 0, costoFoglio: 0, costoFoglioNetto: 0, costo: 0, differenza: 0,
      voci: { ordinario: 0, maggiorazioni: 0, supplementari: 0, quoteViaggio: 0, indennitaNoleggio: 0, trasferta: 0, pasto: 0, spese: 0, totale: 0 },
    };
    m.servizi++;
    if (x.riga.costoFoglio === null) m.costiMancanti++;
    m.costoFoglio += x.riga.costoFoglio ?? 0;
    m.costo += x.costo.euro.totale;
    for (const v of Object.keys(m.voci) as (keyof MeseRapporto["voci"])[]) m.voci[v] += x.costo.euro[v];
    mesi.set(k, m);
  }
  const elencoMesi = [...mesi.values()].sort((a, b) => a.mese.localeCompare(b.mese)).map(m => {
    const voci = Object.fromEntries(Object.entries(m.voci).map(([k, v]) => [k, r2(v)])) as MeseRapporto["voci"];
    const netto = m.costoFoglio / (1 + ricaricoDelFoglio);
    return { ...m, costoFoglio: r2(m.costoFoglio), costoFoglioNetto: r2(netto), costo: r2(m.costo), differenza: r2(m.costo - netto), voci };
  });

  const ignote = new Map<string, number>();
  for (const x of righe) for (const t of x.luogo.ignote) ignote.set(t || "(vuota)", (ignote.get(t || "(vuota)") ?? 0) + 1);
  const avvisi = new Map<string, number>();
  for (const x of righe) for (const a of new Set(x.costo.avvisi.map(tipoAvviso))) avvisi.set(a, (avvisi.get(a) ?? 0) + 1);
  return {
    mesi: elencoMesi,
    righe,
    destinazioniIgnote: [...ignote].map(([testo, volte]) => ({ testo, volte })).sort((a, b) => b.volte - a.volte),
    avvisi: [...avvisi].map(([testo, volte]) => ({ testo, volte })).sort((a, b) => b.volte - a.volte),
    senzaContratto: [...senzaContratto].sort(),
  };
}
