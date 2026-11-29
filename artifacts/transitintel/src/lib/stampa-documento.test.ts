import { describe, it, expect } from "vitest";
import { documentoPerLaStampa } from "./stampa-documento";

const DOC = `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>R</title><style>p{color:#000}</style></head><body><div class="page"><p>Testo</p></div></body></html>`;

describe("documentoPerLaStampa", () => {
  it("aggiunge stile, barra e avvio della stampa senza toccare il documento", () => {
    const out = documentoPerLaStampa(DOC);
    expect(out).toContain('<div class="page"><p>Testo</p></div>');
    // lo stile prima della fine di <head>, la barra subito dopo <body>, l'avvio prima della fine di <body>
    expect(out.indexOf("@media print{.cerbero-stampa{display:none!important}}")).toBeLessThan(out.indexOf("</head>"));
    expect(out).toMatch(/<body><div data-cerbero-stampa class="cerbero-stampa"/);
    expect(out).toMatch(/window\.print\(\);},400\);}\);}\);<\/script><\/body><\/html>$/);
    expect(out).toContain("print-color-adjust:exact");
  });

  it("si può preparare due volte: una barra sola", () => {
    const una = documentoPerLaStampa(DOC);
    expect(documentoPerLaStampa(una)).toBe(una);
    expect(una.match(/class="cerbero-stampa"/g)).toHaveLength(1);
  });

  it("senza stampa automatica la barra resta, l'avvio no", () => {
    const out = documentoPerLaStampa(DOC, { automatica: false });
    expect(out).toContain("Stampa / Salva PDF");
    expect(out).not.toContain('addEventListener("load"');
  });

  it("regge un frammento senza head né body", () => {
    const out = documentoPerLaStampa("<p>solo</p>");
    expect(out.startsWith("<style data-cerbero-stampa>")).toBe(true);
    expect(out).toContain("<p>solo</p>");
    expect(out).toContain("Stampa / Salva PDF");
  });

  it("i caratteri speciali del documento restano com'erano", () => {
    const strano = DOC.split("Testo").join("costo $& € «89» $1");
    expect(documentoPerLaStampa(strano)).toContain("costo $& € «89» $1");
  });
});
