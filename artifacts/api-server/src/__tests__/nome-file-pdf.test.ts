import { describe, expect, it } from "vitest";
import { nomeFilePdf } from "../lib/nome-file-pdf";

describe("il nome del file PDF della relazione", () => {
  it("dal titolo, senza accenti e simboli", () => {
    expect(nomeFilePdf("Rete festiva · domenica 29 novembre 2026", "abc"))
      .toBe("relazione-Rete-festiva-domenica-29-novembre-2026.pdf");
    expect(nomeFilePdf("Perché è così", "abc")).toBe("relazione-Perche-e-cosi.pdf");
  });
  it("niente che rompa l'header o il percorso", () => {
    const n = nomeFilePdf('x"; filename=../../etc/passwd\r\nX-Evil: 1', "abc");
    expect(n).toMatch(/^relazione-[A-Za-z0-9-]+\.pdf$/);
  });
  it("senza titolo, l'inizio dell'id", () => {
    expect(nomeFilePdf(null, "1234567890ab")).toBe("relazione-12345678.pdf");
    expect(nomeFilePdf("···", "1234567890ab")).toBe("relazione-12345678.pdf");
  });
});
