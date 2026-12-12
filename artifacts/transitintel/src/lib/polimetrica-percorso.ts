/**
 * Il confronto con la bigliettazione passo per passo (tappa 7.48): dove si è
 * arrivati e cosa viene dopo. Cinque passi, dal caricamento della polimetrica
 * al file delle differenze; lo stato di ognuno esce dai dati che la pagina ha
 * già (il caricamento, le linee abbinate, il riepilogo dei percorsi). Niente
 * si salva: se un passo è fatto lo dicono i dati.
 */
import type { Caricamento } from "./polimetrica-ufficiale";
import type { TotaliRiepilogo } from "./polimetrica-confronto";

export type IdPasso = "aggiorna" | "guarda" | "abbina" | "rivedi" | "scarica";

/**
 * - fatto: i dati dicono che il passo è fatto;
 * - daFare: si può fare e non è fatto;
 * - bloccato: prima serve un passo che viene prima;
 * - facoltativo: utile, ma non serve per andare avanti;
 * - pronto: si può fare quando si vuole (il file si scarica ogni volta che serve).
 */
export type StatoPasso = "fatto" | "daFare" | "bloccato" | "facoltativo" | "pronto";

export interface Passo {
  id: IdPasso;
  titolo: string;
  /** a cosa serve, in una riga */
  spiegazione: string;
  stato: StatoPasso;
  /** com'è adesso, coi numeri */
  testo: string;
  /** qualcosa da sapere anche se il passo è fatto */
  avviso: string | null;
  avanzamento: { fatti: number; totale: number } | null;
}

export interface DatiDelPercorso {
  caricamento: Caricamento | null;
  linee: { tutte: number; da_abbinare: number; abbinata: number; esclusa: number; proposte: number };
  /** le linee della bigliettazione che hanno punti tariffari: quelle che si possono guardare in figura */
  conPunti: number;
  /** i totali del riepilogo dei percorsi; null finché non sono pronti */
  totali: TotaliRiepilogo | null;
  adesso: Date;
}

/** Oltre questi giorni una polimetrica caricata è vecchia: conviene aggiornarla prima di confrontare. */
export const GIORNI_PER_AGGIORNARE = 30;

const n = (x: number) => x.toLocaleString("it-IT");
const quanti = (x: number, uno: string, tanti: string) => `${n(x)} ${x === 1 ? uno : tanti}`;

/** I giorni interi passati dal caricamento; null se la data non si legge. */
export function giorniDa(quando: string, adesso: Date): number | null {
  const t = Date.parse(quando);
  return Number.isFinite(t) ? Math.max(0, Math.floor((adesso.getTime() - t) / 86_400_000)) : null;
}

export function passiDelConfronto(d: DatiDelPercorso): Passo[] {
  const caricata = d.caricamento != null;
  const l = d.linee;
  const t = d.totali;

  const giorni = d.caricamento ? giorniDa(d.caricamento.caricataIl, d.adesso) : null;
  const aggiorna: Passo = {
    id: "aggiorna", titolo: "Aggiorna la polimetrica",
    spiegazione: "Prende dalla bigliettazione i punti tariffari e le righe come sono oggi.",
    stato: caricata ? "fatto" : "daFare",
    testo: d.caricamento
      ? `${n(d.caricamento.punti)} punti e ${n(d.caricamento.righe)} righe${giorni == null ? "" : giorni === 0 ? ", caricati oggi" : giorni === 1 ? ", caricati ieri" : `, caricati ${n(giorni)} giorni fa`}.`
      : "Nessuna polimetrica caricata: si prende dal connettore della bigliettazione, o dai due file.",
    avviso: giorni != null && giorni > GIORNI_PER_AGGIORNARE ? `Caricata più di ${GIORNI_PER_AGGIORNARE} giorni fa: conviene aggiornarla prima di confrontare.` : null,
    avanzamento: null,
  };

  const guarda: Passo = {
    id: "guarda", titolo: "Guarda la bigliettazione",
    spiegazione: "Ogni linea in figura, e cosa non torna già nella bigliettazione, prima del confronto.",
    stato: caricata ? "facoltativo" : "bloccato",
    testo: caricata ? `${quanti(d.conPunti, "linea ha", "linee hanno")} i punti tariffari: nel banco delle polimetriche le guardi una per una.` : "Prima si carica la polimetrica.",
    avviso: null, avanzamento: null,
  };

  const decise = l.abbinata + l.esclusa;
  const abbina: Passo = {
    id: "abbina", titolo: "Abbina le linee",
    spiegazione: "A ogni linea della bigliettazione la linea del programma a cui corrisponde, o «esclusa».",
    stato: !caricata ? "bloccato" : l.da_abbinare === 0 && l.abbinata > 0 ? "fatto" : "daFare",
    testo: !caricata ? "Prima si carica la polimetrica."
      : l.da_abbinare === 0 && l.abbinata > 0 ? `${quanti(l.abbinata, "linea abbinata", "linee abbinate")}${l.esclusa ? `, ${quanti(l.esclusa, "esclusa", "escluse")}` : ""}.`
        : l.da_abbinare === 0 ? "Nessuna linea abbinata: senza almeno una linea abbinata non c'è niente da confrontare."
          : `${quanti(l.da_abbinare, "linea da abbinare", "linee da abbinare")}${l.proposte ? `, ${quanti(l.proposte, "con la proposta", "con la proposta")} di Cerbero` : ""}.`,
    avviso: null,
    avanzamento: caricata && l.tutte > 0 ? { fatti: decise, totale: l.tutte } : null,
  };

  const conAbbinate = caricata && l.abbinata > 0;
  const rivedi: Passo = {
    id: "rivedi", titolo: "Rivedi i percorsi",
    spiegazione: "Ogni punto tariffario sulla sua fermata: si controlla in figura e si salva.",
    stato: !conAbbinate ? "bloccato" : t && t.percorsi > 0 && t.salvati === t.percorsi ? "fatto" : t && t.percorsi === 0 ? "fatto" : "daFare",
    testo: !conAbbinate ? "Prima si abbina almeno una linea."
      : !t ? "Conto i percorsi…"
        : t.percorsi === 0 ? "Le linee abbinate non hanno punti tariffari: non ci sono percorsi da rivedere."
          : `${n(t.salvati)} su ${quanti(t.percorsi, "percorso", "percorsi")} con l'abbinamento salvato${t.proposte ? `; ${quanti(t.proposte, "proposta", "proposte")} da rivedere` : ""}${t.senza ? `; ${n(t.senza)} senza proposta, da fare a mano` : ""}.`,
    avviso: null,
    avanzamento: conAbbinate && t && t.percorsi > 0 ? { fatti: t.salvati, totale: t.percorsi } : null,
  };

  const conSalvati = conAbbinate && t != null && t.salvati > 0;
  const scarica: Passo = {
    id: "scarica", titolo: "Scarica le differenze",
    spiegazione: "Il file con le coppie che cambiano fascia, da ribattere nella bigliettazione.",
    stato: conSalvati ? "pronto" : "bloccato",
    testo: !conSalvati ? "Prima si salva l'abbinamento di almeno un percorso."
      : t!.cambianoNeiSalvati === 0 ? `Nei ${quanti(t!.salvati, "percorso salvato", "percorsi salvati")} nessuna coppia cambia fascia.`
        : `${quanti(t!.cambianoNeiSalvati, "coppia cambia", "coppie cambiano")} fascia nei ${quanti(t!.salvati, "percorso salvato", "percorsi salvati")}.`,
    avviso: conSalvati && t!.salvati < t!.percorsi ? "Nel file entrano solo i percorsi salvati: gli altri si aggiungono man mano che si rivedono." : null,
    avanzamento: null,
  };

  return [aggiorna, guarda, abbina, rivedi, scarica];
}

/** Il passo su cui lavorare adesso: il primo da fare; se sono tutti fatti, quello pronto. */
export function passoDiAdesso(passi: readonly Passo[]): IdPasso | null {
  return (passi.find((p) => p.stato === "daFare") ?? passi.find((p) => p.stato === "pronto"))?.id ?? null;
}

/**
 * Quanti passi necessari sono fatti. Quello facoltativo non conta; quello del
 * file conta quando è pronto e tutti gli altri sono fatti: prima, il file
 * avrebbe dentro solo una parte dei percorsi.
 */
export function fattiSuTotale(passi: readonly Passo[]): { fatti: number; totale: number } {
  const contano = passi.filter((p) => p.id !== "guarda");
  const altriFatti = contano.filter((p) => p.id !== "scarica").every((p) => p.stato === "fatto");
  const fatti = contano.filter((p) => p.stato === "fatto" || (p.id === "scarica" && p.stato === "pronto" && altriFatti)).length;
  return { fatti, totale: contano.length };
}
