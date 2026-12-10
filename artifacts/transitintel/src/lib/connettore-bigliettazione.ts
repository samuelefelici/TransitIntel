/**
 * Il connettore della bigliettazione (tappa 7.43), lato pagina: lo stato
 * detto a parole e il file da scaricare, con l'indirizzo di Cerbero e la
 * chiave scritti dentro. La chiave non si mostra mai: va solo nel file.
 *
 * API: /api/fares/polimetriche/connettore (routes/connettore-bigliettazione.ts).
 * Il file: public/strumenti/connettore-bigliettazione.ps1.
 */

export interface StatoConnettore {
  creataIl: string;
  creataDa: string | null;
  vistoIl: string | null;
  vistoComputer: string | null;
  vistoVersione: string | null;
  /** si è fatto sentire negli ultimi due minuti */
  collegato: boolean;
  /** l'aggiornamento chiesto e non ancora finito */
  richiesta: { id: string; il: string; da: string | null; presaIl: string | null } | null;
  /** com'è andato l'ultimo */
  esito: { esito: "ok" | "errore"; il: string; testo: string | null } | null;
}

export const SEGNAPOSTO_INDIRIZZO = "'__INDIRIZZO_DI_CERBERO__'";
export const SEGNAPOSTO_CHIAVE = "'__CHIAVE_DEL_CONNETTORE__'";
const FORMATO_CHIAVE = /^cb_[A-Za-z0-9_-]{43}$/;
const FORMATO_INDIRIZZO = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;

/** L'indirizzo a cui il connettore parla: quello dell'API, o questa stessa pagina se l'API sta qui. */
export function indirizzoDiCerbero(apiBase: string, origine: string): string {
  return (apiBase.trim() || origine).replace(/\/+$/, "");
}

/**
 * Il connettore pronto da scaricare: il file di partenza con l'indirizzo e la
 * chiave al posto dei segnaposto. Fra apici semplici in PowerShell, quindi
 * niente apici, spazi o caratteri strani: indirizzo e chiave si controllano.
 */
export function connettorePronto(script: string, indirizzo: string, chiave: string): string {
  if (!FORMATO_CHIAVE.test(chiave)) throw new Error("Cerbero ha dato una chiave che non sembra giusta: riprova");
  if (!FORMATO_INDIRIZZO.test(indirizzo)) throw new Error(`L'indirizzo di Cerbero non va bene per il connettore: ${indirizzo}`);
  if (script.split(SEGNAPOSTO_INDIRIZZO).length !== 2 || script.split(SEGNAPOSTO_CHIAVE).length !== 2) {
    throw new Error("Il file del connettore non è quello atteso: ricarica la pagina e riprova");
  }
  return script.replace(SEGNAPOSTO_INDIRIZZO, () => `'${indirizzo}'`).replace(SEGNAPOSTO_CHIAVE, () => `'${chiave}'`);
}

const ora = (iso: string) => new Date(iso).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" });

/** Da quanto non si sente, detto come lo si direbbe. */
export function daQuanto(iso: string, adesso: number): string {
  const s = Math.max(0, Math.round((adesso - new Date(iso).getTime()) / 1000));
  if (s < 60) return "adesso";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "un minuto fa" : `${m} minuti fa`;
  return `il ${ora(iso)}`;
}

/** La riga dello stato: collegato o no, da quale computer, quando l'ultima volta. */
export function testoContatto(c: StatoConnettore, adesso: number): string {
  if (!c.vistoIl) return "Non si è ancora fatto sentire: va lanciato sul computer che vede il database della bigliettazione.";
  const dove = c.vistoComputer ? ` dal computer ${c.vistoComputer}` : "";
  if (c.collegato) return `Collegato${dove}${c.vistoVersione ? ` (versione ${c.vistoVersione})` : ""}.`;
  return `Non collegato: l'ultima volta si è fatto sentire${dove} ${daQuanto(c.vistoIl, adesso)}. Il computer è acceso, con l'utente entrato in Windows?`;
}

/** L'aggiornamento in corso, a parole. */
export function testoRichiesta(c: StatoConnettore): string | null {
  if (!c.richiesta) return null;
  if (c.richiesta.presaIl) return "Il connettore sta leggendo la bigliettazione…";
  return c.collegato ? "Aggiornamento chiesto: il connettore lo prende entro pochi secondi…"
    : "Aggiornamento chiesto: parte appena il connettore si fa sentire.";
}

/** Com'è andato l'ultimo aggiornamento. */
export function testoEsito(c: StatoConnettore): string | null {
  if (!c.esito) return null;
  const quando = ora(c.esito.il);
  return c.esito.esito === "ok" ? `Ultimo aggiornamento il ${quando}: ${c.esito.testo ?? "riuscito"}.`
    : `Ultimo aggiornamento il ${quando}, non riuscito: ${c.esito.testo ?? "errore"}`;
}
