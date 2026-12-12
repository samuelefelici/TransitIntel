/**
 * Una linea della bigliettazione accanto al percorso dell'azienda, in due
 * colonne (tappa 7.50): a sinistra i punti tariffari in fila, a destra le
 * fermate del percorso, e una linea da ogni punto alla sua fermata. Qui solo
 * dove va ogni riga; il disegno sta in components/polimetriche/AffiancaPercorsi.tsx.
 *
 * Le fermate stanno una sotto l'altra, alla stessa distanza. Un punto con la
 * sua fermata (nell'ordine giusto) si mette alla sua altezza, così la linea
 * che li unisce resta dritta; gli altri punti si mettono subito sotto quello
 * prima. Due righe non si sovrappongono mai.
 */
import type { FermataPercorso, RigaPunto } from "./polimetrica-confronto";
import { statoDelPunto, type StatoPunto } from "./polimetrica-confronto-grafico";

/** L'altezza di una riga, in pixel. */
export const ALTEZZA_RIGA = 28;

export interface RigaDelPunto {
  ordine: number; codice: string; nome: string; km: number;
  /** dall'alto della colonna */
  y: number;
  /** la sua fermata fra quelle del percorso, o null */
  indice: number | null;
  stato: StatoPunto;
}
export interface RigaDellaFermata {
  indice: number; stopId: string; nome: string; km: number; y: number;
  /** i punti tariffari che stanno su questa fermata */
  ordini: number[];
}
export interface Legame { ordine: number; indice: number; y1: number; y2: number; stato: StatoPunto }
export interface Affiancati {
  punti: RigaDelPunto[]; fermate: RigaDellaFermata[]; legami: Legame[];
  /** l'altezza delle due colonne insieme */
  altezza: number;
}

/** La fermata di un punto fra quelle del percorso: la stessa che ha trovato il confronto. */
function indiceDellaFermata(p: Pick<RigaPunto, "fermata">, fermate: readonly FermataPercorso[]): number | null {
  if (!p.fermata) return null;
  const stessa = fermate.indexOf(p.fermata);
  if (stessa >= 0) return stessa;
  const conLoStessoCodice = fermate.findIndex((f) => f.stopId === p.fermata!.stopId);
  return conLoStessoCodice >= 0 ? conLoStessoCodice : null;
}

export function affianca(punti: readonly RigaPunto[], fermate: readonly FermataPercorso[], h: number = ALTEZZA_RIGA): Affiancati {
  const righeFermate: RigaDellaFermata[] = fermate.map((f, i) => ({ indice: i, stopId: f.stopId, nome: f.nome, km: f.km, y: i * h, ordini: [] }));
  let sopra = -h;
  const righePunti: RigaDelPunto[] = punti.map((p) => {
    const indice = indiceDellaFermata(p, fermate);
    const stato = statoDelPunto(p);
    /* fuori ordine starebbe più in alto del punto prima: resta in fila */
    const voluta = indice != null && stato !== "fuoriOrdine" ? indice * h : sopra + h;
    const y = Math.max(sopra + h, voluta);
    sopra = y;
    if (indice != null) righeFermate[indice]!.ordini.push(p.ordine);
    return { ordine: p.ordine, codice: p.codice, nome: p.nome ?? p.codice, km: p.kmUfficiale, y, indice, stato };
  });
  const legami: Legame[] = righePunti.flatMap((r) => (r.indice == null ? [] : [{
    ordine: r.ordine, indice: r.indice, y1: r.y + h / 2, y2: r.indice * h + h / 2, stato: r.stato,
  }]));
  return { punti: righePunti, fermate: righeFermate, legami, altezza: Math.max(h, righeFermate.length * h, sopra + h) };
}

/** Quanti punti hanno la loro fermata, in una frase. */
export function testoDegliAbbinati(a: Pick<Affiancati, "punti">): string {
  const con = a.punti.filter((p) => p.indice != null).length;
  return `${con} ${con === 1 ? "punto" : "punti"} su ${a.punti.length} con la ${con === 1 ? "sua" : "loro"} fermata`;
}

/** Di ogni linea della bigliettazione, quanti suoi percorsi hanno l'abbinamento salvato (per l'elenco del banco). */
export function salvatiPerLinea(voci: readonly { linea: string; stato: string }[]): Map<string, { salvati: number; totale: number }> {
  const per = new Map<string, { salvati: number; totale: number }>();
  for (const v of voci) {
    const n = per.get(v.linea) ?? { salvati: 0, totale: 0 };
    n.totale += 1;
    if (v.stato === "salvato") n.salvati += 1;
    per.set(v.linea, n);
  }
  return per;
}
