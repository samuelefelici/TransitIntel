/**
 * Le impostazioni con cui sono stati calcolati i turni guida salvati. Il giro
 * di Argos le scrive annidate ({ crewConfig }), la Fucina le scrive piatte
 * (la configurazione dell'operatore: pesi, regole, costi). Né l'una né
 * l'altra: null, e la relazione usa quelle dello scenario.
 */
export function crewConfigDelDss(cfg: any): any | null {
  if (!cfg || typeof cfg !== "object") return null;
  if (cfg.crewConfig && typeof cfg.crewConfig === "object") return cfg.crewConfig;
  const piatta = ["weights", "bds", "costRates", "shiftRules"].some((k) => cfg[k] != null && typeof cfg[k] === "object");
  return piatta ? cfg : null;
}
