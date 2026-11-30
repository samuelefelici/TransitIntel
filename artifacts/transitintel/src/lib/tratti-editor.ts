/**
 * Geometria dei TRATTI dell'editor dei percorsi (tratto k = dalla fermata k
 * alla k+1 della sequenza): a quale tratto appartiene un punto della linea,
 * dove entra un punto di passaggio nuovo, i numeri di ogni tratto per
 * l'elenco. Funzioni pure, senza mappa né React: si provano da sole.
 *
 * Perché esistono: l'editor capiva il tratto cliccato o trascinato in
 * PROPORZIONE sulla lunghezza (punto a metà linea → metà dei km delle tratte).
 * Le km delle tratte e la lunghezza disegnata non coincidono mai del tutto, e
 * lo scarto cresce lungo la linea: in testa il conto tornava, a metà linea
 * finiva sul tratto accanto — il punto di passaggio entrava nel tratto
 * sbagliato e il percorso faceva avanti e indietro. Qui si usa la stessa
 * proiezione che ritaglia il tracciato (waypoint → vertice, in ordine), che
 * non deriva.
 */

export type LngLat = [number, number];
export interface PuntoMappa { lng: number; lat: number }

const KY = 110540; // metri per grado di latitudine
const kx = (lat: number) => Math.cos((lat * Math.PI) / 180) * 111320;

function metri(a: LngLat, b: LngLat): number {
  const k = kx((a[1] + b[1]) / 2);
  return Math.hypot((b[0] - a[0]) * k, (b[1] - a[1]) * KY);
}

/** Proietta i punti sui vertici del tracciato IN ORDINE (robusto ai passaggi
 * doppi sulla stessa strada): per ogni punto il vertice più vicino a partire
 * da quello del punto precedente. È la proiezione con cui l'editor ritaglia
 * il tracciato tratto per tratto. */
export function proiettaInOrdine(coords: LngLat[], punti: PuntoMappa[]): number[] {
  const out: number[] = [];
  let start = 0;
  for (const w of punti) {
    const k = kx(w.lat);
    let best = Infinity, bi = start;
    for (let i = start; i < coords.length; i++) {
      const dx = (coords[i][0] - w.lng) * k, dy = (coords[i][1] - w.lat) * KY;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) { best = d2; bi = i; }
    }
    out.push(bi);
    start = bi;
  }
  return out;
}

/** Come proiettaInOrdine, ma con la posizione FRAZIONARIA lungo i vertici
 * (12,5 = a metà fra il vertice 12 e il 13): un punto di passaggio che non
 * cade esattamente su un vertice resta al suo posto, e due punti vicini non
 * finiscono sullo stesso vertice. Serve a decidere dove entra un punto nuovo. */
export function posizioniInOrdine(coords: LngLat[], punti: PuntoMappa[]): number[] {
  const out: number[] = [];
  let start = 0;
  for (const w of punti) {
    const sul = posizioneSulTracciato(coords, [w.lng, w.lat], Math.floor(start), coords.length - 1);
    const pos = sul ? Math.max(start, sul.pos) : start;
    out.push(pos);
    start = pos;
  }
  return out;
}

/** Il segmento del tracciato (fra i vertici [from, to]) più vicino a p, con la
 * posizione frazionaria lungo i vertici (es. 12,4 = fra il 12 e il 13). */
export function posizioneSulTracciato(coords: LngLat[], p: LngLat, from: number, to: number): { pos: number; d: number } | null {
  if (to <= from || from < 0 || to >= coords.length) return null;
  const k = kx(p[1]);
  let best = Infinity, pos = from;
  for (let i = from; i < to; i++) {
    const ax = (coords[i][0] - p[0]) * k, ay = (coords[i][1] - p[1]) * KY;
    const bx = (coords[i + 1][0] - p[0]) * k, by = (coords[i + 1][1] - p[1]) * KY;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const px = ax + t * dx, py = ay + t * dy;
    const d2 = px * px + py * py;
    if (d2 < best) { best = d2; pos = i + t; }
  }
  return { pos, d: Math.sqrt(best) };
}

/** Dove entra un punto di passaggio afferrato in p SULLA LINEA: l'indice del
 * waypoint davanti al quale va inserito (fra wpts[i-1] e wpts[i]).
 * `pos` = posizioniInOrdine(coords, wpts). Con `limiti` = [lo, hi] (waypoint
 * del tratto selezionato) il punto resta DENTRO quel tratto: dove la linea
 * passa due volte sulla stessa strada vince il passaggio del tratto scelto. */
export function indiceViaSulTracciato(
  coords: LngLat[], pos: number[], wpts: PuntoMappa[], p: LngLat, limiti?: [number, number],
): number {
  const n = wpts.length;
  if (n < 2) return n;
  const lo = limiti ? Math.max(0, limiti[0]) : 0;
  const hi = limiti ? Math.min(n - 1, limiti[1]) : n - 1;
  if (hi <= lo) return Math.min(n - 1, lo + 1);
  const sul = pos.length === n
    ? posizioneSulTracciato(coords, p, Math.floor(pos[lo]), Math.min(coords.length - 1, Math.ceil(pos[hi])))
    : null;
  if (!sul) return indiceViaPiuEconomico(wpts, lo, hi, p);
  for (let k = lo; k < hi; k++) {
    if (pos[k + 1] > sul.pos) return k + 1;
  }
  return hi;
}

/** Dove entra un punto di passaggio p messo col CLIC (anche lontano dalla
 * linea attuale: è dove la linea DEVE passare) fra i waypoint [lo, hi]: fra la
 * coppia che allunga meno il giro (inserimento più economico). */
export function indiceViaPiuEconomico(wpts: PuntoMappa[], lo: number, hi: number, p: LngLat): number {
  const a = Math.max(0, lo), b = Math.min(wpts.length - 1, hi);
  if (b <= a) return Math.min(wpts.length, a + 1);
  let best = Infinity, idx = a + 1;
  for (let k = a; k < b; k++) {
    const u: LngLat = [wpts[k].lng, wpts[k].lat], v: LngLat = [wpts[k + 1].lng, wpts[k + 1].lat];
    const costo = metri(u, p) + metri(p, v) - metri(u, v);
    if (costo < best - 1e-9) { best = costo; idx = k + 1; }
  }
  return idx;
}

/** Il waypoint di ogni fermata della sequenza (match per stopId in ordine,
 * robusto ai duplicati e ai via liberi in mezzo); -1 se manca. */
export function waypointDelleFermate(wpts: { stopId?: string | null }[], stopIds: string[]): number[] {
  const out: number[] = [];
  let w = 0;
  for (const id of stopIds) {
    while (w < wpts.length && wpts[w].stopId !== id) w++;
    if (w >= wpts.length) { out.push(-1); continue; }
    out.push(w);
    w++;
  }
  return out;
}

export interface InfoTratto {
  /** 0 = dalla prima alla seconda fermata. */
  k: number;
  /** Waypoint di testa e di coda del tratto; null se la sequenza non torna. */
  range: [number, number] | null;
  /** km su strada del tratto (dalle tratte del disegno); null se non noti. */
  metri: number | null;
  /** a mano libera (mai ri-snappato): ricalchi e tratti disegnati a mano. */
  manuale: boolean;
  /** punti di passaggio fra le due fermate. */
  punti: number;
}

/** I numeri di ogni tratto per l'elenco delle fermate. */
export function infoTratti(
  wpts: { stopId?: string | null; legMode?: "manual" }[],
  stopIds: string[],
  legDistances: number[] | null,
): InfoTratto[] {
  const at = waypointDelleFermate(wpts, stopIds);
  const allineate = !!legDistances && legDistances.length === wpts.length - 1;
  const out: InfoTratto[] = [];
  for (let k = 0; k < stopIds.length - 1; k++) {
    const lo = at[k], hi = at[k + 1];
    if (lo < 0 || hi <= lo) { out.push({ k, range: null, metri: null, manuale: false, punti: 0 }); continue; }
    let m = 0;
    if (allineate) for (let i = lo; i < hi; i++) m += legDistances![i] || 0;
    out.push({
      k, range: [lo, hi], metri: allineate ? m : null,
      manuale: wpts[lo]?.legMode === "manual", punti: hi - lo - 1,
    });
  }
  return out;
}

/** Il riquadro [[minLng, minLat], [maxLng, maxLat]] di un pezzo di tracciato,
 * allargato di poco se è un punto solo (lo zoom sul tratto non impazzisce). */
export function riquadro(coords: LngLat[]): [[number, number], [number, number]] | null {
  const ok = coords.filter(c => Number.isFinite(c[0]) && Number.isFinite(c[1]));
  if (ok.length === 0) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of ok) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const pad = 0.0008; // ~80 m
  if (x1 - x0 < pad) { x0 -= pad / 2; x1 += pad / 2; }
  if (y1 - y0 < pad) { y0 -= pad / 2; y1 += pad / 2; }
  return [[x0, y0], [x1, y1]];
}

const km = (m: number) => `${(m / 1000).toFixed(2).replace(".", ",")} km`;

/** Il problema di un tratto in parole, per il pannello e l'elenco. */
export function descriviProblema(e: {
  problema: "giro" | "retta" | "fuori" | null;
  metri: number | null;
  metriRetta: number;
  suggerita?: { linea: string; metri: number };
}): { breve: string; lunga: string } | null {
  if (!e.problema) return null;
  if (e.problema === "fuori") {
    return { breve: "non passa dalla fermata", lunga: "Il disegno non passa da una delle due fermate (più di 30 m): rifallo su strada o ricalcalo." };
  }
  if (e.problema === "retta") {
    return {
      breve: "retta",
      lunga: e.suggerita
        ? `È una linea retta; la strada vera, come la fa la linea ${e.suggerita.linea}, è di ${km(e.suggerita.metri)}.`
        : "È una linea retta e nessun'altra linea fa questo tratto: rifallo su strada o modellalo trascinando la linea.",
    };
  }
  const mio = e.metri ?? 0;
  if (e.suggerita) {
    const piu = mio - e.suggerita.metri;
    return {
      breve: `giro +${km(Math.max(0, piu))}`,
      lunga: `Fa un giro: ${km(mio)} contro i ${km(e.suggerita.metri)} della linea ${e.suggerita.linea}.`,
    };
  }
  return { breve: "giro", lunga: `Fa un giro: ${km(mio)} per ${km(e.metriRetta)} in linea d'aria, e nessun'altra linea da confrontare.` };
}
