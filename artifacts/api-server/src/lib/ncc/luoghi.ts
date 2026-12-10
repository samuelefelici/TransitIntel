/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — dalla destinazione scritta a mano al comune e alla sua provincia
 * ───────────────────────────────────────────────────────────────────────────
 * La provincia decide l'inoperoso (15% nella provincia della residenza di
 * servizio del conducente, 40% fuori): una destinazione non riconosciuta
 * finiva fuori provincia senza che nessuno se ne accorgesse (una frazione
 * della stessa provincia contata fuori).
 *
 * Le fonti:
 *   · comuni-istat.json: l'elenco nazionale dei comuni (nome, sigla della
 *     provincia), scritto alla maniera ISTAT («Citta' Di Castello»);
 *   · le località dell'azienda (frazioni, comuni soppressi, estero), che
 *     passa chi chiama: sono dati dell'azienda, non stanno nel codice.
 *
 * Il confronto ignora maiuscole, accenti, apostrofi («città» = «citta'»),
 * trattini e spazi doppi. Più destinazioni nella stessa cella («A + B») si
 * riconoscono una per una: in provincia solo se lo sono tutte.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import elenco from "./comuni-istat.json";

/** Sigla convenzionale per una destinazione all'estero: è sempre fuori provincia. */
export const ESTERO = "EE";

export interface Luogo {
  /** il comune, com'è nell'elenco (o il nome dello stato estero) */
  comune: string;
  provincia: string;
  /** come si è arrivati al comune, quando non è il nome esatto */
  nota?: string;
}

export interface Riconoscimento {
  /** i luoghi riconosciuti, uno per ogni parte della destinazione */
  luoghi: Luogo[];
  /** le parti che non si sono riconosciute */
  ignote: string[];
  /** la provincia da usare per l'inoperoso: null se manca anche una parte */
  provincia: string | null;
  /** più destinazioni nella stessa cella */
  multipla: boolean;
}

/** La chiave di confronto: minuscole, senza accenti, apostrofi e trattini. */
export function chiave(testo: string): string {
  return testo
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’`´‘]/g, "'")
    .replace(/([aeiou])'(?=\s|$)/g, "$1")
    .replace(/[-–—_.]/g, " ")
    .replace(/'/g, "' ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Frazioni, località, comuni soppressi e destinazioni estere dell'azienda,
 * per chiave (vedi `chiave`). Sono dati dell'azienda, non del programma:
 * arrivano da chi chiama (l'archivio delle località, che l'operatore allunga
 * quando sceglie il comune di una destinazione nuova).
 */
export type Localita = ReadonlyMap<string, Luogo>;

/** Le località da un elenco «testo scritto → luogo», con le chiavi di confronto. */
export function localitaDa(elenco: Iterable<readonly [string, Luogo]>): Localita {
  const m = new Map<string, Luogo>();
  for (const [testo, luogo] of elenco) m.set(chiave(testo), luogo);
  return m;
}

const NESSUNA: Localita = new Map();

let indice: Map<string, Luogo> | null = null;
function comuni(): Map<string, Luogo> {
  if (!indice) {
    indice = new Map();
    for (const [nome, prov] of elenco as [string, string][]) indice.set(chiave(nome), { comune: nome, provincia: prov });
  }
  return indice;
}

/** Un singolo luogo: prima le località dell'azienda, poi l'elenco dei comuni. */
export function trovaLuogo(testo: string, localita: Localita = NESSUNA): Luogo | null {
  const k = chiave(testo);
  if (!k) return null;
  return localita.get(k) ?? comuni().get(k) ?? null;
}

/**
 * La destinazione di un servizio, anche multipla («A + B», «A+B»).
 * `provinciaRiferimento` (quella della residenza del conducente) decide la
 * provincia di una destinazione multipla: la stessa se tutte le parti sono
 * lì, altrimenti la prima parte fuori.
 */
export function riconosciDestinazione(
  testo: string | null | undefined, provinciaRiferimento: string, localita: Localita = NESSUNA,
): Riconoscimento {
  const intero = (testo ?? "").trim();
  if (!intero) return { luoghi: [], ignote: [""], provincia: null, multipla: false };
  const diretto = trovaLuogo(intero, localita);
  if (diretto) return { luoghi: [diretto], ignote: [], provincia: diretto.provincia, multipla: false };
  const parti = intero.split(/\s*(?:\+|\/|;|,|\s-\s|\se\s)\s*/i).map(x => x.trim()).filter(Boolean);
  const luoghi: Luogo[] = [], ignote: string[] = [];
  for (const p of parti) {
    const l = trovaLuogo(p, localita);
    if (l) luoghi.push(l); else ignote.push(p);
  }
  const multipla = parti.length > 1;
  const provincia = ignote.length > 0 || luoghi.length === 0
    ? null
    : (luoghi.find(l => l.provincia !== provinciaRiferimento)?.provincia ?? provinciaRiferimento);
  return { luoghi, ignote, provincia, multipla };
}

/** I comuni il cui nome comincia (o, dopo, contiene) il testo: per scegliere il comune di una destinazione nuova. */
export function cercaComuni(testo: string, quanti = 20): Luogo[] {
  const k = chiave(testo);
  if (k.length < 2) return [];
  const inizio: Luogo[] = [], dentro: Luogo[] = [];
  for (const [c, l] of comuni()) {
    if (c.startsWith(k)) inizio.push(l);
    else if (dentro.length < quanti && c.includes(k)) dentro.push(l);
  }
  const perNome = (a: Luogo, b: Luogo) => a.comune.localeCompare(b.comune, "it");
  return [...inizio.sort(perNome), ...dentro.sort(perNome)].slice(0, quanti);
}
