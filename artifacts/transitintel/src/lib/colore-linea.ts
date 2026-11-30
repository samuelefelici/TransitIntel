/**
 * IL COLORE DI UNA LINEA sul foglio turno: il numero della linea in un
 * bollino del suo colore, così il conducente la riconosce prima di leggerla.
 *
 * Vale il colore con cui la linea è salvata in Planning Studio (lo stesso
 * delle mappe della relazione). Una linea senza colore, o bianca (sul foglio
 * bianco sparirebbe), prende una tinta fissa dalla tavolozza qui sotto, scelta
 * dal nome: la stessa linea ha lo stesso colore su tutti i fogli e in tutte
 * le relazioni. Stessa regola e stessi casi di scripts/report_builder.py
 * (colore_linea), provati su scripts/tests/fixtures/colori_linea_casi.json.
 */

/** Tinte scure abbastanza perché il numero bianco si legga (contrasto ≥ 4,5). */
export const TAVOLOZZA_LINEE = [
  "#1d4ed8", "#b91c1c", "#047857", "#7c3aed", "#c2410c", "#0e7490",
  "#be185d", "#4d7c0f", "#a16207", "#4338ca", "#0f766e", "#92400e",
] as const;

const TESTO_SCURO = "#0f172a";
const TESTO_CHIARO = "#ffffff";

/** "E2001A", "#e2001a" → "#e2001a"; vuoto, malformato o bianco → null. */
export function normalizzaColore(c: unknown): string | null {
  const t = String(c ?? "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(t)) return null;
  if (t.toLowerCase() === "ffffff") return null;
  return `#${t.toLowerCase()}`;
}

/** FNV-1a a 32 bit sui caratteri del nome: un numero fisso per ogni nome. */
function impronta(nome: string): number {
  let h = 0x811c9dc5;
  for (const ch of nome) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function luminanza(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

/** Il testo che si legge meglio sul colore: bianco o quasi nero. */
export function testoSuColore(sfondo: string): string {
  const l = luminanza(sfondo);
  const suBianco = 1.05 / (l + 0.05);
  const suScuro = (l + 0.05) / (luminanza(TESTO_SCURO) + 0.05);
  return suBianco >= suScuro ? TESTO_CHIARO : TESTO_SCURO;
}

/** Sfondo e testo del bollino di una linea. */
export function coloreLinea(colore: unknown, nome: string | null | undefined): { sfondo: string; testo: string } {
  const sfondo = normalizzaColore(colore)
    ?? TAVOLOZZA_LINEE[impronta(String(nome ?? "").trim()) % TAVOLOZZA_LINEE.length]!;
  return { sfondo, testo: testoSuColore(sfondo) };
}
