/**
 * Il colore delle linee sul foglio turno: gli stessi casi di
 * scripts/tests/test_report_builder.py, così il foglio della Fucina e quello
 * della relazione colorano la stessa linea allo stesso modo.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { coloreLinea, normalizzaColore, testoSuColore, TAVOLOZZA_LINEE } from "./colore-linea";

const CASI = JSON.parse(readFileSync(
  resolve(__dirname, "../../../../scripts/tests/fixtures/colori_linea_casi.json"), "utf-8",
)) as { casi: { colore: string | null; nome: string; atteso: { sfondo: string; testo: string } }[] };

describe("il colore della linea, sui casi comuni con la relazione", () => {
  for (const c of CASI.casi) {
    it(`${c.nome} (${c.colore ?? "senza colore"})`, () => {
      expect(coloreLinea(c.colore, c.nome)).toEqual(c.atteso);
    });
  }
});

describe("le regole", () => {
  it("il colore del Planning Studio vince; il bianco vale come «senza colore»", () => {
    expect(normalizzaColore("FF9900")).toBe("#ff9900");
    expect(normalizzaColore("#ffffff")).toBeNull();
    expect(normalizzaColore("#12345")).toBeNull();
  });
  it("sui colori chiari il numero è scuro, sugli scuri è bianco", () => {
    expect(testoSuColore("#ffff00")).toBe("#0f172a");
    expect(testoSuColore("#cccccc")).toBe("#0f172a");
    expect(testoSuColore("#ff9900")).toBe("#0f172a");
    expect(testoSuColore("#0033ff")).toBe("#ffffff");
    expect(testoSuColore("#583400")).toBe("#ffffff");
  });
  it("la tavolozza di riserva si legge col numero bianco", () => {
    for (const t of TAVOLOZZA_LINEE) expect(testoSuColore(t)).toBe("#ffffff");
  });
});
