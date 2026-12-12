/**
 * La polimetrica della bigliettazione vista com'è (tappa 7.46), prima di
 * qualsiasi confronto col programma: i nodi tariffari di un percorso in fila
 * coi loro km, la matrice a gradoni delle sue righe e quello che non torna
 * dentro la bigliettazione stessa.
 *
 * Una riga della bigliettazione dice, per una coppia di nodi, i km e la
 * fascia. Qui si guarda se la fascia è quella dei suoi km (con le fasce
 * chilometriche dell'azienda), se i suoi km sono la differenza dei km dei due
 * punti tariffari, e quali coppie del percorso non hanno una riga o l'hanno
 * senza fascia. Niente rete: i dati sono quelli di
 * GET /api/fares/polimetriche/ufficiale/linea.
 */
import type { FasciaKm } from "./fasce-km";
import { fasciaDeiKm } from "./polimetrica";
import type { PercorsoUfficiale, PuntoUfficiale, RigaUfficiale } from "./polimetrica-confronto";

/** Sotto questa differenza (100 m) i km di una riga e quelli dei punti si considerano uguali: i km arrivano arrotondati. */
export const TOLLERANZA_KM = 0.1;

const alMetro = (km: number) => Math.round(km * 1000) / 1000;

/** Un nodo tariffario lungo il percorso, con le località che fanno capo a lui. */
export interface NodoDelPercorso {
  /** il codice del nodo: quello che usano le righe */
  nodo: string;
  nome: string;
  /** i km del suo punto tariffario: il punto che ha il codice del nodo, altrimenti la prima località che fa capo a lui */
  km: number;
  /** l'ordine del punto che dà i km al nodo */
  punto: number;
  /** le località del percorso che fanno capo al nodo, nell'ordine, compreso il punto del nodo */
  localita: PuntoUfficiale[];
  /** il nodo torna più avanti nel percorso, dopo altri nodi: vale il primo passaggio */
  ripassa: boolean;
}

/** Il nodo a cui fa capo un punto: il suo nodo di riferimento, o lui stesso. */
export const nodoDi = (p: Pick<PuntoUfficiale, "codice" | "nodo">): string => (p.nodo && p.nodo.trim() ? p.nodo : p.codice);

/** I nodi del percorso nell'ordine in cui il bus li incontra. */
export function nodiDelPercorso(punti: readonly PuntoUfficiale[]): NodoDelPercorso[] {
  const ordinati = [...punti].sort((x, y) => x.ordine - y.ordine);
  const nodi = new Map<string, NodoDelPercorso>();
  /* i nodi di cui si è già visto il punto tariffario */
  const colPunto = new Set<string>();
  let ultimo: string | null = null;
  for (const p of ordinati) {
    const k = nodoDi(p);
    let n = nodi.get(k);
    if (!n) {
      n = { nodo: k, nome: p.nome ?? p.codice, km: p.km, punto: p.ordine, localita: [], ripassa: false };
      nodi.set(k, n);
    } else if (ultimo !== k) {
      n.ripassa = true;
    }
    n.localita.push(p);
    /* il punto del nodo stesso dà nome e km, anche se viene dopo una località che fa capo a lui; al secondo passaggio non conta più */
    if (p.codice === k && !n.ripassa && !colPunto.has(k)) { n.km = p.km; n.nome = p.nome ?? p.codice; n.punto = p.ordine; colPunto.add(k); }
    ultimo = k;
  }
  return [...nodi.values()];
}

/** Le righe che valgono per un percorso: le sue, e quelle senza percorso né direzione, che valgono per tutti. La sua vale di più. */
export function righePerCoppia(p: Pick<PercorsoUfficiale, "percorso" | "direzione">, righe: readonly RigaUfficiale[]): Map<string, RigaUfficiale> {
  const diQui = righe.filter((r) => (r.percorso === p.percorso && r.direzione === p.direzione) || (r.percorso === "" && r.direzione === ""));
  const perCoppia = new Map<string, RigaUfficiale>();
  for (const r of [...diQui].sort((x, y) => Number(x.percorso === "") - Number(y.percorso === ""))) {
    const k = `${r.da}\u0000${r.a}`;
    if (!perCoppia.has(k)) perCoppia.set(k, r);
  }
  return perCoppia;
}

/**
 * Quello che non torna in una coppia:
 * - manca: la coppia non ha una riga;
 * - spenta: la riga c'è ma senza fascia (la coppia non si vende);
 * - fascia: la fascia non è quella dei km della riga, e la riga è calcolata;
 * - forzata: la riga è scritta a mano e la sua fascia non è quella dei suoi km;
 * - km: i km della riga non sono la differenza dei km dei due punti.
 */
export type Problema = "manca" | "spenta" | "fascia" | "forzata" | "km";

/** Dal più grave al meno grave: il colore di una casella è quello del primo. */
export const PROBLEMI: readonly Problema[] = ["fascia", "manca", "spenta", "km", "forzata"];

export const ETICHETTE_PROBLEMA: Record<Problema, string> = {
  fascia: "fascia diversa dai suoi km",
  manca: "manca la riga",
  spenta: "senza fascia",
  km: "km diversi dai punti",
  forzata: "scritta a mano, fascia diversa dai km",
};

export interface Cella {
  /** il nodo che viene prima nel percorso */
  da: NodoDelPercorso;
  a: NodoDelPercorso;
  riga: RigaUfficiale | null;
  /** la differenza dei km dei due punti tariffari */
  kmPunti: number;
  /** la fascia della riga nella bigliettazione */
  fascia: number | null;
  /** la fascia dei km della riga (o dei punti, se la riga non ha km) con le fasce dell'azienda; null senza fasce */
  fasciaDeiKm: number | null;
  problemi: Problema[];
}

export interface MatriceBigliettazione {
  nodi: NodoDelPercorso[];
  /** per il nodo r e ogni nodo c prima di lui (c < r) la sua casella */
  celle: Cella[][];
}

/** La matrice a gradoni di un percorso della bigliettazione, con quello che non torna in ogni casella. */
export function matriceBigliettazione(
  p: Pick<PercorsoUfficiale, "percorso" | "direzione" | "punti">, righe: readonly RigaUfficiale[], fasce: readonly FasciaKm[],
): MatriceBigliettazione {
  const nodi = nodiDelPercorso(p.punti);
  const perCoppia = righePerCoppia(p, righe);
  const celle = nodi.map((a, r) => nodi.slice(0, r).map((da): Cella => {
    const riga = perCoppia.get(`${da.nodo}\u0000${a.nodo}`) ?? perCoppia.get(`${a.nodo}\u0000${da.nodo}`) ?? null;
    const kmPunti = alMetro(Math.abs(a.km - da.km));
    const fascia = riga?.fascia ?? null;
    const fasciaKm = riga ? fasciaDeiKm(riga.km ?? kmPunti, fasce) : fasciaDeiKm(kmPunti, fasce);
    const problemi: Problema[] = [];
    if (!riga) problemi.push("manca");
    else {
      if (fascia == null || fascia === 0) problemi.push("spenta");
      else if (fasciaKm != null && fascia !== fasciaKm) problemi.push(riga.forzata ? "forzata" : "fascia");
      if (riga.km != null && Math.abs(riga.km - kmPunti) >= TOLLERANZA_KM) problemi.push("km");
    }
    return { da, a, riga, kmPunti, fascia, fasciaDeiKm: fasciaKm, problemi: PROBLEMI.filter((x) => problemi.includes(x)) };
  }));
  return { nodi, celle };
}

/** Un punto tariffario coi km più bassi di quello prima: l'ordine o i km non tornano. */
export function puntiCheTornanoIndietro(punti: readonly PuntoUfficiale[]): PuntoUfficiale[] {
  const ordinati = [...punti].sort((x, y) => x.ordine - y.ordine);
  return ordinati.filter((x, i) => i > 0 && x.km < ordinati[i - 1]!.km);
}

export interface RiassuntoVista {
  nodi: number;
  localita: number;
  coppie: number;
  /** le coppie senza nessun problema */
  coerenti: number;
  perProblema: Record<Problema, number>;
  indietro: number;
}

export function riassuntoVista(m: MatriceBigliettazione, punti: readonly PuntoUfficiale[]): RiassuntoVista {
  const tutte = m.celle.flat();
  const perProblema = Object.fromEntries(PROBLEMI.map((x) => [x, tutte.filter((c) => c.problemi.includes(x)).length])) as Record<Problema, number>;
  return {
    nodi: m.nodi.length, localita: punti.length, coppie: tutte.length,
    coerenti: tutte.filter((c) => c.problemi.length === 0).length,
    perProblema, indietro: puntiCheTornanoIndietro(punti).length,
  };
}

/** Le caselle con un problema, nell'ordine del percorso (per nodo di arrivo, poi di partenza). */
export const caselleCheNonTornano = (m: MatriceBigliettazione, filtro: Problema | null = null): Cella[] =>
  m.celle.flat().filter((c) => (filtro ? c.problemi.includes(filtro) : c.problemi.length > 0));

/** La fascia di ogni punto contata dal primo punto del percorso: dice in che fascia sta ogni località partendo dal capolinea. */
export function fasceDalCapolinea(punti: readonly PuntoUfficiale[], fasce: readonly FasciaKm[]): (number | null)[] {
  const ordinati = [...punti].sort((x, y) => x.ordine - y.ordine);
  const primo = ordinati[0]?.km ?? 0;
  return ordinati.map((x) => fasciaDeiKm(x.km - primo, fasce));
}
