/**
 * ═══════════════════════════════════════════════════════════════════════════
 * RICALCARE UN TRATTO SUL TRACCIATO DI UN'ALTRA LINEA
 * ───────────────────────────────────────────────────────────────────────────
 * Lo snap stradale (OSRM) conosce i sensi unici delle auto, non le deroghe dei
 * bus: un senso vietato che il bus percorre lo fa girare intorno all'isolato.
 * Una retta fra le due fermate taglia invece le case. La strada vera, però,
 * quasi sempre c'è già nel progetto: un'altra linea fa lo stesso tratto, col
 * suo tracciato (quello del GTFS aziendale, o disegnato da un operatore).
 *
 * Qui si cerca, fra i tracciati del progetto, quello che passa dalla fermata
 * A e POI dalla fermata B (vicino a entrambe, nello stesso verso), si ritaglia
 * il pezzo fra le due e lo si restituisce con i suoi punti intermedi. Chi lo
 * salva li mette come waypoint del tratto a mano libera: l'editor lo ridisegna
 * uguale e non lo ri-snappa su strada.
 *
 * Se nessun tracciato copre il tratto, il risultato è null: chi chiama deve
 * dirlo, non ripiegare in silenzio su una congiungente.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { ancoraFermate, metri, type PuntoLonLat } from "./shape-segments";

/** Entro questa distanza dal tracciato una fermata si considera servita da lì. */
export const TOLLERANZA_AGGANCIO_M = 30;
/** Un ricalco più lungo di così rispetto alla retta è un giro, non il tratto. */
const FATTORE_MAX = 4;
const MARGINE_MAX_M = 300;
/** Semplificazione dei punti intermedi: abbastanza per seguire le curve. */
const SEMPLIFICA_M = 3;
export const MAX_PUNTI_INTERMEDI = 60;

export interface TracciatoCandidato {
  variantId: string;
  linea: string;        // nome breve della linea, per dire all'operatore da dove viene
  percorso: string;     // nome della variante
  codice?: string | null; // codice della variante (es. "8A"), se c'è
  coordinate: PuntoLonLat[];
}

export interface Ricalco {
  /** Dal punto della fermata A al punto della fermata B, punti intermedi compresi. */
  punti: PuntoLonLat[];
  /** I soli punti intermedi (senza le due fermate), già semplificati. */
  intermedi: PuntoLonLat[];
  metri: number;
  variantId: string;
  linea: string;
  percorso: string;
  codice: string | null;
}

const lunghezza = (p: PuntoLonLat[]): number => {
  let m = 0;
  for (let i = 1; i < p.length; i++) m += metri(p[i - 1][1], p[i - 1][0], p[i][1], p[i][0]);
  return m;
};

/** Distanza di un punto da un segmento, in metri (equirettangolare locale). */
function distanzaDaSegmento(p: PuntoLonLat, a: PuntoLonLat, b: PuntoLonLat): number {
  const kx = Math.cos((p[1] * Math.PI) / 180) * 111_320, ky = 110_540;
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky;
  const bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** Douglas–Peucker: tiene i punti che spostano la linea di più di 'tol' metri. */
export function semplifica(punti: PuntoLonLat[], tol: number): PuntoLonLat[] {
  if (punti.length <= 2) return punti.slice();
  const tieni = new Array(punti.length).fill(false);
  tieni[0] = tieni[punti.length - 1] = true;
  const pila: [number, number][] = [[0, punti.length - 1]];
  while (pila.length) {
    const [i, j] = pila.pop()!;
    let max = -1, k = -1;
    for (let m = i + 1; m < j; m++) {
      const d = distanzaDaSegmento(punti[m], punti[i], punti[j]);
      if (d > max) { max = d; k = m; }
    }
    if (k >= 0 && max > tol) { tieni[k] = true; pila.push([i, k], [k, j]); }
  }
  return punti.filter((_, i) => tieni[i]);
}

/** Inizi dei passaggi del tracciato vicino al punto: un indice per ogni volta
 *  che la linea ci passa (un anello o un'andata-ritorno ci passa due volte). */
function passaggi(coord: PuntoLonLat[], p: PuntoLonLat, tol: number): number[] {
  const out: number[] = [];
  let dentro = false;
  for (let i = 0; i < coord.length - 1; i++) {
    const vicino = distanzaDaSegmento(p, coord[i], coord[i + 1]) <= tol;
    if (vicino && !dentro) out.push(i);
    dentro = vicino;
  }
  return out;
}

/** Il pezzo di UN tracciato fra A e B, se lo copre nel verso giusto. */
export function ritaglia(
  coord: PuntoLonLat[], a: PuntoLonLat, b: PuntoLonLat, tol = TOLLERANZA_AGGANCIO_M,
): { punti: PuntoLonLat[]; metri: number } | null {
  if (coord.length < 2) return null;
  const retta = metri(a[1], a[0], b[1], b[0]);
  let migliore: { punti: PuntoLonLat[]; metri: number } | null = null;
  for (const inizio of passaggi(coord, a, tol)) {
    const parte = coord.slice(inizio);
    const [ea, eb] = ancoraFermate(parte, [{ lat: a[1], lon: a[0] }, { lat: b[1], lon: b[0] }]);
    if (!ea || !eb || ea.distanzaM > tol || eb.distanzaM > tol) continue;
    if (eb.i < ea.i || (eb.i === ea.i && eb.t <= ea.t)) continue;
    const grezzi: PuntoLonLat[] = [a, [ea.lon, ea.lat]];
    for (let i = ea.i + 1; i <= eb.i; i++) grezzi.push(parte[i]);
    grezzi.push([eb.lon, eb.lat], b);
    const punti = grezzi.filter((p, i) => i === 0 || p[0] !== grezzi[i - 1][0] || p[1] !== grezzi[i - 1][1]);
    const m = lunghezza(punti);
    if (m > retta * FATTORE_MAX + MARGINE_MAX_M) continue;
    if (!migliore || m < migliore.metri) migliore = { punti, metri: m };
  }
  return migliore;
}

function comeRicalco(c: TracciatoCandidato, r: { punti: PuntoLonLat[]; metri: number }): Ricalco {
  let tol = SEMPLIFICA_M;
  let semplici = semplifica(r.punti, tol);
  while (semplici.length - 2 > MAX_PUNTI_INTERMEDI) { tol *= 2; semplici = semplifica(r.punti, tol); }
  return {
    punti: semplici, intermedi: semplici.slice(1, -1), metri: r.metri,
    variantId: c.variantId, linea: c.linea, percorso: c.percorso, codice: c.codice ?? null,
  };
}

/** Il ricalco del tratto A→B: dal più corto fra tutti i tracciati, oppure
 *  SOLO dalla variante indicata ('preferita' = id della variante) quando
 *  l'operatore ha scelto lui da quale linea copiare. null se non lo copre. */
export function ricalcaTratto(
  candidati: TracciatoCandidato[], a: PuntoLonLat, b: PuntoLonLat,
  opzioni?: { preferita?: string | null },
): Ricalco | null {
  const scelti = opzioni?.preferita ? candidati.filter(c => c.variantId === opzioni.preferita) : candidati;
  let migliore: { c: TracciatoCandidato; r: { punti: PuntoLonLat[]; metri: number } } | null = null;
  for (const c of scelti) {
    const r = ritaglia(c.coordinate, a, b);
    if (!r || (migliore && r.metri >= migliore.r.metri)) continue;
    migliore = { c, r };
  }
  return migliore ? comeRicalco(migliore.c, migliore.r) : null;
}

/** Tutte le linee che fanno il tratto A→B, dalla più corta: per far scegliere
 *  all'operatore da quale copiare. Una riga per variante. */
export function elencaRicalchi(
  candidati: TracciatoCandidato[], a: PuntoLonLat, b: PuntoLonLat, max = 8,
): Ricalco[] {
  const trovati: { c: TracciatoCandidato; r: { punti: PuntoLonLat[]; metri: number } }[] = [];
  for (const c of candidati) {
    const r = ritaglia(c.coordinate, a, b);
    if (r) trovati.push({ c, r });
  }
  trovati.sort((x, y) => x.r.metri - y.r.metri);
  return trovati.slice(0, Math.max(0, max)).map(t => comeRicalco(t.c, t.r));
}

/** Le coordinate di un LineString salvato, solo se tutte numeriche e plausibili. */
export function coordinateValide(geometry: unknown): PuntoLonLat[] {
  const cs = (geometry as any)?.type === "LineString" ? (geometry as any).coordinates : null;
  if (!Array.isArray(cs)) return [];
  const out: PuntoLonLat[] = [];
  for (const c of cs) {
    const lng = Number(c?.[0]), lat = Number(c?.[1]);
    if (Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90) out.push([lng, lat]);
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * VERIFICA DEL TRACCIATO DI UN PERCORSO, TRATTO PER TRATTO
 * ───────────────────────────────────────────────────────────────────────────
 * Lo snap stradale sbaglia in due modi che a occhio si vedono e nei numeri no:
 * entra in una stradina per toccare la fermata e ne riesce (il «giro»), oppure
 * non trova la strada e tira una congiungente (la «retta»). Qui ogni tratto si
 * misura sul tracciato salvato e si confronta con le ALTRE linee del progetto
 * che fanno lo stesso tratto nello stesso verso: se un'altra linea lo fa su
 * strada ed è sensibilmente più corta, il nostro è un giro; se il nostro è una
 * retta e la strada vera curva, è una retta da rifare. Per ogni problema si
 * propone la linea su cui ricalcarlo: la più corta fra quelle che seguono una
 * strada (mai un'altra retta).
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Un tratto è una retta se nessun punto si scosta di più di così dalla congiungente. */
const SCOSTAMENTO_RETTA_M = 5;
/** Sotto questa lunghezza una retta non si segnala (due fermate quasi attaccate). */
const RETTA_MINIMA_M = 120;
/** La strada vera è «curva» se è almeno così più lunga della congiungente. */
const STRADA_CURVA = 1.05;
/** Un tratto è un giro se supera la strada più corta di un'altra linea di tanto. */
const GIRO_FATTORE = 1.15;
const GIRO_MARGINE_M = 40;
/** Senza altre linee: giro solo se lontanissimo dalla congiungente. */
const GIRO_SOLO_FATTORE = 2;
const GIRO_SOLO_MARGINE_M = 150;

export interface FermataDelTracciato { nome: string; lon: number; lat: number }

export interface AlternativaTratto {
  variantId: string; linea: string; percorso: string; codice: string | null;
  metri: number; retta: boolean;
}

export interface EsitoTratto {
  /** 1 = dalla prima alla seconda fermata, come nell'editor. */
  tratto: number;
  da: string;
  a: string;
  /** Sul tracciato salvato; null = il tracciato non passa da una delle due fermate. */
  metri: number | null;
  metriRetta: number;
  retta: boolean;
  problema: "giro" | "retta" | "fuori" | null;
  nota?: string;
  /** La linea su cui ricalcarlo: la più corta che segue una strada. */
  suggerita?: AlternativaTratto;
  alternative: AlternativaTratto[];
}

const eRetta = (punti: PuntoLonLat[]): boolean => semplifica(punti, SCOSTAMENTO_RETTA_M).length <= 2;

export function verificaTracciato(
  fermate: FermataDelTracciato[], tracciato: PuntoLonLat[], candidati: TracciatoCandidato[], maxAlternative = 4,
): EsitoTratto[] {
  const out: EsitoTratto[] = [];
  for (let i = 0; i < fermate.length - 1; i++) {
    const fa = fermate[i], fb = fermate[i + 1];
    const a: PuntoLonLat = [fa.lon, fa.lat], b: PuntoLonLat = [fb.lon, fb.lat];
    const retta = metri(a[1], a[0], b[1], b[0]);
    const mio = ritaglia(tracciato, a, b);
    const alternative: AlternativaTratto[] = elencaRicalchi(candidati, a, b, 8).map(r => ({
      variantId: r.variantId, linea: r.linea, percorso: r.percorso, codice: r.codice,
      metri: Math.round(r.metri), retta: eRetta(r.punti),
    }));
    // La linea di riferimento: la più corta che segue una strada; se tutte le
    // altre sono dritte, la strada È dritta e vale la più corta.
    const migliore = alternative.find(x => !x.retta) ?? alternative[0];
    const esito: EsitoTratto = {
      tratto: i + 1, da: fa.nome, a: fb.nome,
      metri: mio ? Math.round(mio.metri) : null, metriRetta: Math.round(retta),
      retta: mio ? eRetta(mio.punti) : false, problema: null,
      alternative: alternative.slice(0, maxAlternative),
    };
    if (!mio) {
      esito.problema = "fuori";
      esito.nota = "il tracciato non passa da una delle due fermate (più di 30 m)";
    } else if (esito.retta && retta >= RETTA_MINIMA_M && (!migliore || (!migliore.retta && migliore.metri >= retta * STRADA_CURVA))) {
      esito.problema = "retta";
      esito.nota = migliore
        ? `è una retta; la strada vera (${migliore.linea}) è di ${migliore.metri} m`
        : "è una retta e nessun'altra linea fa questo tratto: da controllare nell'editor";
    } else if (migliore && mio.metri > migliore.metri * GIRO_FATTORE + GIRO_MARGINE_M) {
      esito.problema = "giro";
      esito.nota = `${Math.round(mio.metri)} m contro i ${migliore.metri} m della ${migliore.linea}`;
    } else if (!migliore && mio.metri > retta * GIRO_SOLO_FATTORE + GIRO_SOLO_MARGINE_M) {
      esito.problema = "giro";
      esito.nota = `${Math.round(mio.metri)} m per ${Math.round(retta)} m in linea d'aria e nessun'altra linea da confrontare`;
    }
    if (esito.problema && migliore) esito.suggerita = migliore;
    out.push(esito);
  }
  return out;
}
