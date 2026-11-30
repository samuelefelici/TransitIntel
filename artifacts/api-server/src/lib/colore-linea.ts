/**
 * Il colore di una linea come l'azienda lo pubblica (route_color GTFS, la
 * colonna color di ps_routes), in una tinta CSS. Lo usano le mappe della
 * relazione e il foglio turno della Fucina, così una linea ha un colore solo.
 * Il bianco vale come «senza colore»: su un foglio bianco sparirebbe, e
 * decide la tavolozza (artifacts/transitintel/src/lib/colore-linea.ts,
 * scripts/report_builder.py colore_linea).
 */
export function normalizzaColore(c: unknown): string | null {
  const t = String(c ?? "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(t)) return null;
  if (t.toLowerCase() === "ffffff") return null;
  return `#${t.toLowerCase()}`;
}
