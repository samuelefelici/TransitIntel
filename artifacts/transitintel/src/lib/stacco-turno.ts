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
