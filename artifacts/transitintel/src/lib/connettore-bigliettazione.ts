/**
 * Il connettore della bigliettazione (tappa 7.43), lato pagina: lo stato
 * detto a parole e il file da scaricare, con l'indirizzo di Cerbero e la
 * chiave scritti dentro. La chiave non si mostra mai: va solo nel file.
 * Dalla 7.44 nel file si possono scrivere anche i dati del database (server,
 * database, utente e password): la password resta nel browser e nel file, a
 * Cerbero non arriva; il connettore la toglie dal file al primo avvio.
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

/** I dati del database da scrivere nel connettore; vuoti, li chiede lui. */
export interface DatiDatabase {
  server: string;
  database: string;
  /** vuoto: entra con l'utente di Windows */
  utente: string;
  /** vuota con l'utente: la chiede lui in una finestra di Windows */
  password: string;
}

/* le righe del file che Cerbero riempie: ognuna c'è una volta sola */
const RIGHE_DATABASE = { server: "$DB_SERVER = ''", database: "$DB_NOME = ''", utente: "$DB_UTENTE = ''", password: "$DB_PASSWORD = ''" } as const;
const CONTROLLO = /[\u0000-\u001f\u007f]/;
const FORMATO_SERVER = /^[A-Za-z0-9._\\,:()-]+$/;

/** Un testo fra apici semplici di PowerShell: ogni apice (anche quelli tipografici, che PowerShell conta come apici) raddoppiato. */
export function fraApici(v: string): string {
  return `'${v.replace(/['\u2018\u2019\u201a\u201b]/g, (c) => c + c)}'`;
}

/** I dati del database, controllati: il motivo per cui non vanno, o null. */
export function erroreDatabase(d: DatiDatabase): string | null {
  const nomi: Record<keyof DatiDatabase, string> = { server: "Il server", database: "Il database", utente: "L'utente", password: "La password" };
  for (const k of Object.keys(nomi) as (keyof DatiDatabase)[]) {
    if (d[k].length > 128) return `${nomi[k]} è più lungo di 128 caratteri`;
    if (CONTROLLO.test(d[k])) return `${nomi[k]} contiene caratteri che non si possono scrivere nel file`;
  }
  if (d.server.trim() && !FORMATO_SERVER.test(d.server.trim())) return "Il server si scrive come in Management Studio, per esempio SERVER\\ISTANZA, senza spazi";
  if (!!d.server.trim() !== !!d.database.trim()) return "Server e database vanno scritti tutti e due, o lasciati vuoti tutti e due";
  if (d.password && !d.utente.trim()) return "Con la password serve anche l'utente";
  return null;
}

/** L'indirizzo a cui il connettore parla: quello dell'API, o questa stessa pagina se l'API sta qui. */
export function indirizzoDiCerbero(apiBase: string, origine: string): string {
  return (apiBase.trim() || origine).replace(/\/+$/, "");
}

/**
 * Il connettore pronto da scaricare: il file di partenza con l'indirizzo e la
 * chiave al posto dei segnaposto. Fra apici semplici in PowerShell, quindi
 * niente apici, spazi o caratteri strani: indirizzo e chiave si controllano.
 */
export function connettorePronto(script: string, indirizzo: string, chiave: string, db?: DatiDatabase): string {
  if (!FORMATO_CHIAVE.test(chiave)) throw new Error("Cerbero ha dato una chiave che non sembra giusta: riprova");
  if (!FORMATO_INDIRIZZO.test(indirizzo)) throw new Error(`L'indirizzo di Cerbero non va bene per il connettore: ${indirizzo}`);
  const righe = Object.values(RIGHE_DATABASE);
  if (script.split(SEGNAPOSTO_INDIRIZZO).length !== 2 || script.split(SEGNAPOSTO_CHIAVE).length !== 2
    || righe.some((r) => script.split(r).length !== 2)) {
    throw new Error("Il file del connettore non è quello atteso: ricarica la pagina e riprova");
  }
  let pronto = script.replace(SEGNAPOSTO_INDIRIZZO, () => `'${indirizzo}'`).replace(SEGNAPOSTO_CHIAVE, () => `'${chiave}'`);
  if (db) {
    const errore = erroreDatabase(db);
    if (errore) throw new Error(errore);
    const valori: DatiDatabase = { server: db.server.trim(), database: db.database.trim(), utente: db.utente.trim(), password: db.password };
    for (const k of Object.keys(RIGHE_DATABASE) as (keyof DatiDatabase)[]) {
      if (!valori[k]) continue;
      const riga = RIGHE_DATABASE[k];
      pronto = pronto.replace(riga, () => `${riga.slice(0, -2)}${fraApici(valori[k])}`);
    }
  }
  return pronto;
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
