import { describe, it, expect } from "vitest";
import { genereStacco, etichettaStacco, minutiFraRiprese } from "./stacco-turno";

describe("lo stacco fra due riprese", () => {
  it("interruzione solo nei semiunici e negli spezzati", () => {
    expect(genereStacco("semiunico", 80)).toBe("interruzione");
    expect(genereStacco("spezzato", 200)).toBe("interruzione");
    expect(genereStacco("Spezzato", 10)).toBe("interruzione");
  });
  it("nell'intero: sosta fino a 30 minuti, riserva oltre", () => {
    expect(genereStacco("intero", 19)).toBe("sosta");
    expect(genereStacco("intero", 30)).toBe("sosta");
    expect(genereStacco("intero", 31)).toBe("riserva");
    expect(genereStacco("intero", 44)).toBe("riserva");
    expect(genereStacco("supplemento", 64)).toBe("riserva");
    expect(genereStacco(null, 30)).toBe("sosta");
  });
  it("l'etichetta", () => {
    expect(etichettaStacco("intero", 25)).toBe("Sosta");
    expect(etichettaStacco("intero", 36)).toBe("Riserva");
    expect(etichettaStacco("intero", 64)).toBe("Riserva");
    expect(etichettaStacco("semiunico", 79)).toBe("Interruzione");
  });
});

describe("i minuti fra le riprese (come il motore)", () => {
  it("nei semiunici e negli spezzati l'interruzione non contiene i 12′ di pre-ripresa", () => {
    expect(minutiFraRiprese("semiunico", 76)).toBe(64);
    expect(minutiFraRiprese("spezzato", 185)).toBe(173);
    expect(minutiFraRiprese("semiunico", 8)).toBe(0);
  });
  it("vale il pre/post-ripresa della configurazione", () => {
    expect(minutiFraRiprese("semiunico", 100, { preRipresa: 8, postRipresa: 3 })).toBe(89);
  });
  it("negli interi lo stacco resta intero: è attesa pagata", () => {
    expect(minutiFraRiprese("intero", 37)).toBe(37);
    expect(minutiFraRiprese("supplemento", 20)).toBe(20);
  });
});
