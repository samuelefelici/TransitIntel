/**
 * ═══════════════════════════════════════════════════════════════════════════
 * IL NOME DI UNA LINEA DENTRO I TURNI SALVATI
 * ───────────────────────────────────────────────────────────────────────────
 * Un turno macchina o un turno guida salvato porta con sé il nome breve delle
 * linee di quando è stato calcolato: `routeName` su ogni corsa (con il suo
 * `routeId`), l'elenco `lines` di una ripresa, la `linea` delle corse dei turni
 * importati dal file dell'azienda, gli spostamenti proposti dalla sonda. Se la
 * linea si rinomina in Planning Studio, quei turni continuano a dire il nome
 * vecchio finché non si ricalcolano — e ricalcolare li cambia.
 *
 * Qui si cambia SOLO l'etichetta: un valore che è esattamente il nome di prima
 * (maiuscole e spazi ai lati non contano), sotto una chiave che è un nome di
 * linea. Corse, orari, vetture, conducenti, costi non si toccano; un oggetto che
 * dichiara un'ALTRA linea (`routeId` diverso) non si tocca mai. I testi liberi
 * (avvisi, motivazioni) non si riscrivono: si contano e se ne dà qualche
 * esempio, perché «81» in una frase può essere un'altra cosa.
 *
 * Il chiamante garantisce che nel perimetro il nome di prima indichi solo
 * questa linea (nessun'altra linea del progetto o del feed si chiama così).
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Chiavi il cui valore è il nome breve di una linea. */
export const CHIAVI_NOME: ReadonlySet<string> = new Set([
  "routeName", "routeShortName", "route_short_name", "shortName", "linea", "line", "lineName", "nomeLinea",
]);
/** Chiavi il cui valore è il nome lungo di una linea. */
export const CHIAVI_NOME_LUNGO: ReadonlySet<string> = new Set([
  "routeLongName", "route_long_name", "longName", "nomeLungo",
]);
/** Chiavi il cui valore è un elenco di nomi brevi di linee. */
export const CHIAVI_ELENCO: ReadonlySet<string> = new Set([
  "lines", "linee", "routeNames", "lineNames", "nomiLinee",
]);
/** Chiavi il cui valore è un oggetto con una voce per linea, per nome. */
export const CHIAVI_PER_LINEA: ReadonlySet<string> = new Set([
  "perLinea", "byLine", "byRoute", "perRoute", "lineStats", "routeStats",
]);

export interface Rinomina {
  /** id della linea (ps_routes.id = route_id del feed sintetico) */
  routeId: string;
  prima: string;
  dopo: string;
  /** il nome lungo di prima e quello di adesso (facoltativi) */
  lungoPrima?: string | null;
  lungoDopo?: string | null;
}

export interface EsitoRinomina<T> {
  valore: T;
  /** etichette cambiate */
  cambi: number;
  /** dove, per percorso senza indici: «shifts[].trips[].routeName» → 214 */
  dove: Record<string, number>;
  /** valori uguali al nome di prima ma su un oggetto di un'altra linea: lasciati */
  altreLinee: number;
  /** testi liberi che citano ancora il nome di prima: non toccati */
  citazioni: number;
  esempi: string[];
}

const norma = (s: string) => s.replace(/\s+/g, " ").trim().toUpperCase();
const MAX_ESEMPI = 5;
const ALFANUM_O_BARRA = /[0-9A-Za-z/]/;

/**
 * Vero se `testo` nomina `nome` come parola a sé (non dentro «112» o «12/3»).
 * Ricerca semplice, senza un'espressione regolare costruita dal nome.
 */
export function nominaComeParola(testo: string, nome: string): boolean {
  if (!nome) return false;
  const t = testo.toUpperCase();
  for (let i = t.indexOf(nome); i !== -1; i = t.indexOf(nome, i + 1)) {
    const prima = i > 0 ? t.charAt(i - 1) : "";
    const dopo = t.charAt(i + nome.length);
    if ((!prima || !ALFANUM_O_BARRA.test(prima)) && (!dopo || !ALFANUM_O_BARRA.test(dopo))) return true;
  }
  return false;
}

/**
 * Il valore con le etichette della linea rinominate, su una COPIA (l'originale
 * non cambia). Se non c'è niente da cambiare `cambi` è 0 e il valore è uguale.
 */
export function rinominaLinea<T>(valore: T, r: Rinomina): EsitoRinomina<T> {
  const prima = norma(r.prima);
  const dopo = r.dopo.trim();
  const lungoPrima = r.lungoPrima ? norma(r.lungoPrima) : null;
  const lungoDopo = r.lungoDopo?.trim() || null;
  const esito: EsitoRinomina<T> = { valore, cambi: 0, dove: {}, altreLinee: 0, citazioni: 0, esempi: [] };
  if (!prima || !dopo || prima === norma(dopo)) return esito;

  const copia: any = valore == null || typeof valore !== "object" ? valore : structuredClone(valore);
  esito.valore = copia;
  const eNome = (x: unknown): x is string => typeof x === "string" && norma(x) === prima;
  const eLungo = (x: unknown): x is string => !!lungoPrima && typeof x === "string" && norma(x) === lungoPrima;
  const segna = (p: string) => { esito.cambi++; esito.dove[p] = (esito.dove[p] ?? 0) + 1; };
  const cita = (p: string, testo: string) => {
    esito.citazioni++;
    if (esito.esempi.length < MAX_ESEMPI) esito.esempi.push(`${p}: ${testo.length > 90 ? testo.slice(0, 87) + "…" : testo}`);
  };

  const visita = (nodo: unknown, percorso: string): void => {
    if (Array.isArray(nodo)) { for (const v of nodo) visita(v, `${percorso}[]`); return; }
    if (!nodo || typeof nodo !== "object") return;
    const o = nodo as Record<string, unknown>;
    const id = o.routeId ?? o.route_id;
    const altraLinea = typeof id === "string" && id !== "" && id !== r.routeId;
    for (const k of Object.keys(o)) {
      const v = o[k];
      const qui = percorso ? `${percorso}.${k}` : k;
      if (typeof v === "string") {
        if (CHIAVI_NOME.has(k) && eNome(v)) {
          if (altraLinea) esito.altreLinee++;
          else { o[k] = dopo; segna(qui); }
        } else if (CHIAVI_NOME_LUNGO.has(k) && lungoDopo && v !== lungoDopo && eLungo(v)) {
          // (gli spazi dentro contano: «LINEA 12  CENTRO» con due spazi è un'etichetta diversa)
          if (altraLinea) esito.altreLinee++;
          else { o[k] = lungoDopo; segna(qui); }
        } else if (/\s/.test(v) && nominaComeParola(v, prima)) {
          // una frase che lo nomina (avviso, motivo): si dice, non si riscrive
          cita(qui, v);
        }
        continue;
      }
      if (Array.isArray(v) && CHIAVI_ELENCO.has(k) && !altraLinea) {
        v.forEach((el, i) => { if (eNome(el)) { v[i] = dopo; segna(`${qui}[]`); } });
      }
      if (v && typeof v === "object" && !Array.isArray(v) && CHIAVI_PER_LINEA.has(k)) {
        const m = v as Record<string, unknown>;
        for (const kk of Object.keys(m)) {
          if (eNome(kk) && !(dopo in m)) { m[dopo] = m[kk]; delete m[kk]; segna(`${qui}{linea}`); }
        }
      }
      visita(v, qui);
    }
  };
  visita(copia, "");
  return esito;
}

/** Somma i «dove» di più esiti (per il riepilogo di più scenari). */
export function sommaDove(esiti: Pick<EsitoRinomina<unknown>, "dove">[]): Record<string, number> {
  const tot: Record<string, number> = {};
  for (const e of esiti) for (const [k, n] of Object.entries(e.dove)) tot[k] = (tot[k] ?? 0) + n;
  return Object.fromEntries(Object.entries(tot).sort((a, b) => b[1] - a[1]));
}

export type RichiestaRinomina =
  | { ok: true; nomePrima: string; nomeLungoPrima: string | null; applica: boolean }
  | { ok: false; errore: string };

/** Il corpo della richiesta: { nomePrima, nomeLungoPrima?, applica? }. */
export function leggiRichiestaRinomina(body: unknown): RichiestaRinomina {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const nomePrima = typeof b.nomePrima === "string" ? b.nomePrima.replace(/\s+/g, " ").trim() : "";
  if (!nomePrima) return { ok: false, errore: "serve nomePrima: il nome breve che la linea aveva prima" };
  if (nomePrima.length > 40) return { ok: false, errore: "nomePrima: al più 40 caratteri" };
  const lungo = typeof b.nomeLungoPrima === "string" ? b.nomeLungoPrima.trim() : "";
  if (lungo.length > 300) return { ok: false, errore: "nomeLungoPrima: al più 300 caratteri" };
  return { ok: true, nomePrima, nomeLungoPrima: lungo || null, applica: b.applica === true };
}
