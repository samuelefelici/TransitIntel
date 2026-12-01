/**
 * ═══════════════════════════════════════════════════════════════════════════
 * L'ORARIO-PERCORSO DEL PIANO: la corsa tipica di ogni linea, verso per verso
 * ───────────────────────────────────────────────────────────────────────────
 * È il diagramma della pagina Tempi di percorrenza (MareyChart) portato nella
 * relazione: le fermate in verticale, i minuti dalla partenza in orizzontale,
 * l'orario contro la realtà. Là si guarda UNA corsa in UNA giornata; qui serve
 * la corsa tipica della linea, perché la relazione descrive un piano e non
 * una giornata.
 *
 * Per ogni linea e verso si prende il percorso con più corse nel piano. Il
 * programmato di ogni tratto è la mediana fra quelle corse; il reale è la
 * mediana dei passaggi osservati sullo stesso tratto nelle giornate del tipo
 * del piano (le domeniche per un piano festivo), con la sosta di regolazione
 * già tolta: è lo stesso calcolo unico della pagina e dell'analisi della
 * linea in Planning Studio (trattiENodi). Un tratto senza dati vale il suo
 * programmato e lo si dichiara: il punto esce vuoto, come «ricostruita».
 *
 * Le regole stanno qui; il database (orario-percorso-db.ts) fornisce le corse
 * e le osservazioni.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { trattiENodi, type CorsaProgetto, type Osservato } from "./percorrenze-reali";

export interface CorsaDiLinea extends CorsaProgetto {
  /** il nome breve della linea («44») */
  linea: string;
  colore: string | null;
  /** il nome del percorso nel progetto */
  variante: string | null;
}

export interface PuntoOrario {
  fermata: string;
  /** secondi dalla partenza, secondo l'orario */
  progS: number;
  /** secondi dalla partenza, secondo i passaggi osservati */
  realeS: number;
  /** il tratto che arriva qui (alla prima fermata: quello che parte) ha dati */
  osservato: boolean;
}

export interface VersoOrario {
  linea: string;
  colore: string | null;
  direzione: number | null;
  variante: string | null;
  da: string;
  a: string;
  /** corse del piano sul percorso disegnato, e su tutto il verso */
  corse: number;
  corseDelVerso: number;
  punti: PuntoOrario[];
  progTotS: number;
  realeTotS: number;
  /** reale − programmato al capolinea: positivo = la corsa ci mette di più */
  scartoS: number;
  /** quota dei tratti con dati osservati */
  coperturaPct: number;
}

/** Il percorso da disegnare: quello con più corse, a pari corse il più lungo. */
function percorsoPrincipale(corse: CorsaDiLinea[]): CorsaDiLinea[] {
  const per = new Map<string, CorsaDiLinea[]>();
  for (const c of corse) {
    const a = per.get(c.variantId) ?? [];
    a.push(c);
    per.set(c.variantId, a);
  }
  const lungo = (cc: CorsaDiLinea[]) => Math.max(...cc.map(c => c.fermate.length));
  return [...per.values()].sort((a, b) => b.length - a.length || lungo(b) - lungo(a))[0] ?? [];
}

/** Ordine naturale delle linee: «2» prima di «10», «1/3» prima di «1/4». */
const perLinea = (a: string, b: string) => a.localeCompare(b, "it", { numeric: true });

export function orarioPercorso(corse: CorsaDiLinea[], oss: Osservato): VersoOrario[] {
  const versi = new Map<string, CorsaDiLinea[]>();
  for (const c of corse) {
    if (c.fermate.length < 2) continue;
    const k = `${c.linea}\u0000${c.direzione ?? ""}`;
    const a = versi.get(k) ?? [];
    a.push(c);
    versi.set(k, a);
  }
  const out: VersoOrario[] = [];
  for (const tutte of versi.values()) {
    const scelte = percorsoPrincipale(tutte);
    const { tratti, coperturaPct } = trattiENodi(scelte, oss);
    if (tratti.length === 0) continue;
    const primo = scelte[0];
    const punti: PuntoOrario[] = [{ fermata: tratti[0].da, progS: 0, realeS: 0, osservato: !!tratti[0].reale }];
    let p = 0, r = 0;
    for (const t of tratti) {
      const prog = t.programmatoS ?? 0;
      p += prog;
      r += t.reale ? t.reale.medianaS : prog;
      punti.push({ fermata: t.a, progS: Math.round(p), realeS: Math.round(r), osservato: !!t.reale });
    }
    const ultimo = punti[punti.length - 1];
    out.push({
      linea: primo.linea, colore: primo.colore, direzione: primo.direzione, variante: primo.variante,
      da: punti[0].fermata, a: ultimo.fermata,
      corse: scelte.length, corseDelVerso: tutte.length,
      punti,
      progTotS: ultimo.progS, realeTotS: ultimo.realeS, scartoS: ultimo.realeS - ultimo.progS,
      coperturaPct,
    });
  }
  return out.sort((a, b) => perLinea(a.linea, b.linea) || (a.direzione ?? 9) - (b.direzione ?? 9));
}
