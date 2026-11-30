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
  it("nei semiunici e negli spezzati è il tempo fra le riprese: rientro, pre-ripresa e auto sono lavoro", () => {
    // stacco di servizio 76′, ma 10′ d'auto dopo e 5′+10′ prima: 51′ fermi in deposito
    expect(minutiFraRiprese("semiunico", 76, 51)).toBe(51);
    expect(minutiFraRiprese("spezzato", 200, 175)).toBe(175);
    expect(minutiFraRiprese("semiunico", 10, -3)).toBe(0);
  });
  it("negli interi lo stacco di servizio resta intero: è attesa pagata", () => {
    expect(minutiFraRiprese("intero", 37, 12)).toBe(37);
    expect(minutiFraRiprese("supplemento", 20, 0)).toBe(20);
  });
});
