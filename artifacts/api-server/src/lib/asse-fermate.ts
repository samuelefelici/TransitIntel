/* ═══════════════════════════════════════════════════════════════════════════
 * FERMATE SULL'ASSE DELLA STRADA
 * ───────────────────────────────────────────────────────────────────────────
 * Lo snap stradale aggancia ogni punto alla strada PIÙ VICINA. Una fermata
 * georeferenziata un po' fuori asse (sul marciapiede, in una piazzola, dal lato
 * sbagliato) finisce così su una traversa, una vietta o uno spiazzo, e il
 * percorso ci entra per «toccarla» e poi torna indietro o fa il giro
 * dell'isolato. Nessun punto di passaggio lo evita: è la fermata stessa a
 * tirarlo lì.
 *
 * Qui il punto d'aggancio di ogni fermata intermedia si porta sulla strada che
 * la linea fa comunque: il percorso dalla fermata (o dal punto) prima a quella
 * dopo, SENZA la fermata. Se la fermata è entro `raggioM` da quella strada, il
 * suo punto d'aggancio diventa il punto della strada più vicino a lei; se è più
 * lontana il bus devia davvero per servirla (una fermata in una piazza, un
 * capolinea dove si gira) e la si lascia com'è.
 *
 * Funzioni pure: la strada «passante» la calcola chi chiama (OSRM).
 * ═══════════════════════════════════════════════════════════════════════════ */

export type LngLat = [number, number];

const KY = 110540; // metri per grado di latitudine
const kx = (lat: number) => Math.cos((lat * Math.PI) / 180) * 111320;

export function metri(a: LngLat, b: LngLat): number {
  const k = kx((a[1] + b[1]) / 2);
  return Math.hypot((b[0] - a[0]) * k, (b[1] - a[1]) * KY);
}

/** Il punto di una spezzata più vicino a p, e a quanti metri. */
export function proiettaSuSpezzata(p: LngLat, spezzata: LngLat[]): { punto: LngLat; metri: number } | null {
  if (spezzata.length === 0) return null;
  if (spezzata.length === 1) return { punto: spezzata[0], metri: metri(p, spezzata[0]) };
  const k = kx(p[1]);
  let best = Infinity, punto: LngLat = spezzata[0];
  for (let i = 0; i < spezzata.length - 1; i++) {
    const a = spezzata[i], b = spezzata[i + 1];
    const ax = (a[0] - p[0]) * k, ay = (a[1] - p[1]) * KY;
    const bx = (b[0] - p[0]) * k, by = (b[1] - p[1]) * KY;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const px = ax + t * dx, py = ay + t * dy;
    const d2 = px * px + py * py;
    if (d2 < best) {
      best = d2;
      punto = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
  }
  return { punto, metri: Math.sqrt(best) };
}

/** Il vertice più vicino di ogni punto, IN ORDINE (dove la strada passa due
 * volte vince il passaggio dopo il punto precedente). */
export function indiciInOrdine(geom: LngLat[], punti: LngLat[]): number[] {
  const out: number[] = [];
  let start = 0;
  for (const w of punti) {
    const k = kx(w[1]);
    let best = Infinity, bi = start;
    for (let i = start; i < geom.length; i++) {
      const dx = (geom[i][0] - w[0]) * k, dy = (geom[i][1] - w[1]) * KY;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) { best = d2; bi = i; }
    }
    out.push(bi);
    start = bi;
  }
  return out;
}

/** Le tratte di un percorso a tappe: il pezzo di geometria fra una tappa e la
 * successiva. `tappe` = le posizioni agganciate restituite dal router. */
export function trattePerTappe(geom: LngLat[], tappe: LngLat[]): LngLat[][] {
  if (geom.length < 2 || tappe.length < 2) return [];
  const idx = indiciInOrdine(geom, tappe);
  const out: LngLat[][] = [];
  for (let q = 0; q < tappe.length - 1; q++) {
    const pezzo = geom.slice(idx[q], idx[q + 1] + 1);
    out.push(pezzo.length >= 2 ? pezzo : [tappe[q], tappe[q + 1]]);
  }
  return out;
}

export interface EsitoAsse {
  punti: LngLat[];
  /** Le fermate spostate sulla strada: indice del punto e di quanti metri. */
  spostate: { indice: number; metri: number }[];
  /** Le fermate lasciate dov'erano perché lontane dalla strada passante. */
  lontane: { indice: number; metri: number }[];
}

/** Il punto d'aggancio di ogni fermata intermedia (`ancorabile[k]`), sulla
 * strada passante fra il punto k-1 e il k+1 (`passante(k)`). */
export function ancoraAllAsse(
  punti: LngLat[], ancorabile: boolean[], passante: (k: number) => LngLat[] | null, raggioM = 30,
): EsitoAsse {
  const out = punti.map(p => [p[0], p[1]] as LngLat);
  const spostate: EsitoAsse["spostate"] = [];
  const lontane: EsitoAsse["lontane"] = [];
  for (let k = 1; k < punti.length - 1; k++) {
    if (!ancorabile[k]) continue;
    const strada = passante(k);
    if (!strada || strada.length < 2) continue;
    const pr = proiettaSuSpezzata(punti[k], strada);
    if (!pr) continue;
    if (pr.metri > raggioM) { lontane.push({ indice: k, metri: Math.round(pr.metri) }); continue; }
    if (pr.metri < 1) continue; // già sull'asse
    out[k] = [Math.round(pr.punto[0] * 1e7) / 1e7, Math.round(pr.punto[1] * 1e7) / 1e7];
    spostate.push({ indice: k, metri: Math.round(pr.metri) });
  }
  return { punti: out, spostate, lontane };
}
