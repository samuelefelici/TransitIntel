/**
 * La relazione legge le manopole dei turni guida salvati, scritte in due forme:
 * annidate dal giro di Argos, piatte dalla Fucina.
 */
import { describe, it, expect } from "vitest";
import { crewConfigDelDss } from "../lib/config-turni-guida";

describe("le impostazioni dei turni guida salvati", () => {
  it("dal giro: annidate sotto crewConfig", () => {
    const cc = { weights: { preferIntero: 8 }, bds: { shiftRules: {} } };
    expect(crewConfigDelDss({ crewConfig: cc, vcsp: {} })).toBe(cc);
  });
  it("dalla Fucina: la configurazione dell'operatore, piatta", () => {
    const cfg = { weights: { preferIntero: 9 }, bds: { shiftRules: { intero: { maxNastro: 410 } } }, solverMode: "v4" };
    expect(crewConfigDelDss(cfg)).toBe(cfg);
  });
  it("niente impostazioni: null, e la relazione usa quelle dello scenario", () => {
    expect(crewConfigDelDss(null)).toBeNull();
    expect(crewConfigDelDss({ solverMode: "v4" })).toBeNull();
    expect(crewConfigDelDss("x")).toBeNull();
  });
});
