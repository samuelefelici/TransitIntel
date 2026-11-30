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
 * I minuti da mostrare fra le due riprese. Nei semiunici e negli spezzati è
 * l'INTERRUZIONE: il tempo fermo in deposito, l'unico che non è lavoro, cioè
 * lo spazio fra la fine della prima ripresa (rientro in auto compreso) e
 * l'inizio della seconda (pre-ripresa e auto comprese): `staccoRiprese`.
 * Negli interi lo stacco di servizio è sosta o riserva retribuita:
 * `staccoServizio`. È la regola del motore (scripts/crew_scheduler_v4.py,
 * interruzione_fra_pezzi): qui serve al valore provvisorio dopo uno
 * spostamento nel Gantt, finché la verifica del server non risponde col suo.
 */
export function minutiFraRiprese(
  tipoTurno: string | null | undefined,
  staccoServizio: number,
  staccoRiprese: number,
): number {
  const servizio = Math.max(0, Math.round(staccoServizio) || 0);
  if (genereStacco(tipoTurno, servizio) !== "interruzione") return servizio;
  return Math.max(0, Math.round(staccoRiprese) || 0);
}
