/**
 * Il confronto di un percorso della bigliettazione col programma, in figura
 * (tappa 7.47): i due righelli dei km, la matrice delle coppie colorata con
 * l'esito e la mappa del percorso dell'azienda coi punti tariffari sulle loro
 * fermate. Qui solo i conti: il confronto lo fa lib/polimetrica-confronto.ts,
 * la figura components/polimetriche/ConfrontoGrafico.tsx.
 */
import type { Confronto, RigaCoppia, RigaPunto } from "./polimetrica-confronto";

/** Da qui in su lo scarto fra il km della bigliettazione e il km nuovo si fa notare (come nella tabella dei punti). */
export const SCARTO_FORTE_KM = 1;

/**
 * Com'è messo un punto:
 * - vicino: la fermata sta a meno di 1 km da dove la mette la bigliettazione;
 * - lontano: a 1 km o più;
 * - fuoriOrdine: la fermata viene prima di quella del punto precedente;
 * - senzaFermata: il punto non ha una fermata.
 */
export type StatoPunto = "vicino" | "lontano" | "fuoriOrdine" | "senzaFermata";

export function statoDelPunto(p: Pick<RigaPunto, "fermata" | "kmNuovo" | "differenza" | "fuoriOrdine">): StatoPunto {
  if (!p.fermata || p.kmNuovo == null) return "senzaFermata";
  if (p.fuoriOrdine) return "fuoriOrdine";
  return p.differenza != null && Math.abs(p.differenza) >= SCARTO_FORTE_KM ? "lontano" : "vicino";
}

export const ETICHETTE_STATO_PUNTO: Record<StatoPunto, string> = {
  vicino: "fermata a meno di 1 km",
  lontano: "fermata a 1 km o più",
  fuoriOrdine: "fermata fuori ordine",
  senzaFermata: "senza fermata",
};

/** Un nodo con la sua fermata: quello che sta su una riga e una colonna della matrice del confronto. */
export interface NodoDelConfronto {
  nodo: string; nome: string; kmUfficiale: number; kmNuovo: number;
  /** il numero del suo primo punto: lo stesso dei righelli e della tabella dei punti */
  ordine: number;
}

/** I nodi che hanno una fermata, nell'ordine del percorso: il primo punto di ogni nodo, come nel confronto. */
export function nodiDelConfronto(c: Pick<Confronto, "punti">): NodoDelConfronto[] {
  const visti = new Map<string, NodoDelConfronto>();
  for (const x of c.punti) {
    if (x.kmNuovo == null || visti.has(x.nodo)) continue;
    visti.set(x.nodo, { nodo: x.nodo, nome: x.nome ?? x.codice, kmUfficiale: x.kmUfficiale, kmNuovo: x.kmNuovo, ordine: x.ordine });
  }
  return [...visti.values()];
}

export interface MatriceDelConfronto {
  nodi: NodoDelConfronto[];
  /** per il nodo r e ogni nodo c prima di lui (c < r) la sua coppia; null se il confronto non l'ha */
  celle: (RigaCoppia | null)[][];
}

/** La matrice a gradoni delle coppie del confronto. */
export function matriceDelConfronto(c: Pick<Confronto, "punti" | "coppie">): MatriceDelConfronto {
  const nodi = nodiDelConfronto(c);
  const perCoppia = new Map<string, RigaCoppia>();
  for (const x of c.coppie) {
    const k = `${x.da}\u0000${x.a}`;
    if (!perCoppia.has(k)) perCoppia.set(k, x);
  }
  const celle = nodi.map((a, r) => nodi.slice(0, r).map((da) =>
    perCoppia.get(`${da.nodo}\u0000${a.nodo}`) ?? perCoppia.get(`${a.nodo}\u0000${da.nodo}`) ?? null));
  return { nodi, celle };
}

/** La fascia nuova rispetto a quella della bigliettazione: sale, scende o resta. */
export function versoDelCambio(x: Pick<RigaCoppia, "esito" | "fasciaUfficiale" | "fasciaNuova">): "sale" | "scende" | null {
  if (x.esito !== "cambia" || x.fasciaUfficiale == null || x.fasciaNuova == null) return null;
  return x.fasciaNuova > x.fasciaUfficiale ? "sale" : x.fasciaNuova < x.fasciaUfficiale ? "scende" : null;
}

/** Il km più lungo fra i due righelli, e le tacche: un passo tondo, al più 12 tacche. */
export function scalaDeiKm(c: Pick<Confronto, "punti">): { massimo: number; tacche: number[] } {
  const km = c.punti.flatMap((x) => (x.kmNuovo == null ? [x.kmUfficiale] : [x.kmUfficiale, x.kmNuovo])).filter(Number.isFinite);
  const massimo = Math.max(1, ...km);
  const passo = [1, 2, 5, 10, 20, 25, 50, 100].find((p) => massimo / p <= 12) ?? Math.ceil(massimo / 12);
  const tacche: number[] = [];
  for (let k = 0; k <= massimo + 1e-9; k += passo) tacche.push(k);
  return { massimo, tacche };
}

/**
 * La riga di ogni etichetta, perché non si sovrappongano: un'etichetta va
 * nella prima riga dove l'ultima etichetta sta ad almeno `distanza` a
 * sinistra; se nessuna riga ha posto, nella riga che si è liberata prima.
 */
export function righeDelleEtichette(xs: readonly number[], distanza: number, righe = 3): number[] {
  const ultima: number[] = Array.from({ length: righe }, () => -Infinity);
  return xs.map((x) => {
    let r = ultima.findIndex((u) => x - u >= distanza);
    if (r < 0) r = ultima.indexOf(Math.min(...ultima));
    ultima[r] = x;
    return r;
  });
}

export interface PuntoGeo { lat: number; lon: number }

/** Una coordinata che si può disegnare: numeri veri, dentro i limiti, e non lo 0,0 di un dato mancante. */
export const coordinataValida = (p: Partial<PuntoGeo> | null | undefined): p is PuntoGeo =>
  !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat!) <= 90 && Math.abs(p.lon!) <= 180 && !(p.lat === 0 && p.lon === 0);

/**
 * La proiezione di un riquadro di lat/lon in un disegno largo × alto, col
 * margine: la longitudine si accorcia col coseno della latitudine media, così
 * la forma del percorso non si allarga; il nord sta in alto. null senza punti.
 */
export function proiezione(punti: readonly PuntoGeo[], larghezza: number, altezza: number, margine: number): ((p: PuntoGeo) => [number, number]) | null {
  const validi = punti.filter(coordinataValida);
  if (validi.length === 0) return null;
  const lats = validi.map((p) => p.lat), lons = validi.map((p) => p.lon);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const larghezzaGeo = Math.max((maxLon - minLon) * k, 1e-6), altezzaGeo = Math.max(maxLat - minLat, 1e-6);
  const scala = Math.min((larghezza - 2 * margine) / larghezzaGeo, (altezza - 2 * margine) / altezzaGeo);
  const ox = (larghezza - larghezzaGeo * scala) / 2, oy = (altezza - altezzaGeo * scala) / 2;
  return (p) => [ox + (p.lon - minLon) * k * scala, altezza - (oy + (p.lat - minLat) * scala)];
}

/** La coordinata della fermata di ogni punto, per ordine: solo i punti con una fermata che ha la sua coordinata. */
export function coordinateDeiPunti(c: Pick<Confronto, "punti">, fermate: readonly ({ stopId: string } & Partial<PuntoGeo>)[]): Map<number, PuntoGeo> {
  const dove = new Map<string, PuntoGeo>();
  for (const f of fermate) if (coordinataValida(f) && !dove.has(f.stopId)) dove.set(f.stopId, { lat: f.lat, lon: f.lon });
  const out = new Map<number, PuntoGeo>();
  for (const x of c.punti) {
    const g = x.fermata ? dove.get(x.fermata.stopId) : undefined;
    if (g) out.set(x.ordine, g);
  }
  return out;
}
