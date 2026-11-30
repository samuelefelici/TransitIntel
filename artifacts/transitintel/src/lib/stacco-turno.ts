/**
 * Come si chiama il tempo fra due riprese di un turno guida.
 *
 * L'INTERRUZIONE è solo dei turni semiunici e spezzati (il conducente smonta e
 * riprende più tardi). In un turno intero (o un supplemento) quello stacco non
 * è un'interruzione: è una SOSTA se è corta, una RISERVA se dura più di 30
 * minuti (il conducente resta a disposizione, pagato). Sul foglio turno la
 * riserva è una banda verde come una corsa; vale anche per le attese lunghe
 * al capolinea fra due corse. Stessa soglia in scripts/report_builder.py e in
 * Argos (argos/api/turni_guida.py).
 */
export const SOGLIA_RISERVA_MIN = 30;

export type GenereStacco = "interruzione" | "sosta" | "riserva";

export function genereStacco(tipoTurno: string | null | undefined, minuti: number): GenereStacco {
  const t = String(tipoTurno ?? "").trim().toLowerCase();
  if (t === "semiunico" || t === "spezzato") return "interruzione";
  return minuti > SOGLIA_RISERVA_MIN ? "riserva" : "sosta";
}

/** «Interruzione», «Sosta» o «Riserva», con l'iniziale maiuscola. */
export function etichettaStacco(tipoTurno: string | null | undefined, minuti: number): string {
  const g = genereStacco(tipoTurno, minuti);
  return g.charAt(0).toUpperCase() + g.slice(1);
}

/**
 * I minuti da mostrare fra le due riprese, dallo STACCO di servizio (rilascio
 * del bus → presa in carico del successivo). Nei semiunici e negli spezzati è
 * l'INTERRUZIONE netta: lo stacco meno il post-ripresa e il pre-ripresa (0′ e
 * 12′ di base), che sono lavoro. Negli interi lo stacco è sosta o riserva
 * retribuita e resta intero. È la regola del motore
 * (scripts/crew_scheduler_v4.py, interruzione_del_turno): qui serve al valore
 * provvisorio dopo uno spostamento nel Gantt, finché la verifica del server
 * non risponde col suo.
 */
export function minutiFraRiprese(
  tipoTurno: string | null | undefined,
  staccoMin: number,
  prePost: { preRipresa?: number; postRipresa?: number } = {},
): number {
  const stacco = Math.max(0, Math.round(staccoMin) || 0);
  if (genereStacco(tipoTurno, stacco) !== "interruzione") return stacco;
  const pre = prePost.preRipresa ?? 12;
  const post = prePost.postRipresa ?? 0;
  return Math.max(0, stacco - pre - post);
}
