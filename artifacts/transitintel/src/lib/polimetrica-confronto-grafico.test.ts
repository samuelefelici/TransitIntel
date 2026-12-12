import { describe, it, expect } from "vitest";
import {
  coordinataValida, coordinateDeiPunti, matriceDelConfronto, nodiDelConfronto, proiezione, righeDelleEtichette, scalaDeiKm, statoDelPunto, versoDelCambio,
} from "./polimetrica-confronto-grafico";
import type { Confronto, RigaCoppia, RigaPunto } from "./polimetrica-confronto";

/* dati inventati */
const punto = (ordine: number, codice: string, nome: string, kmUfficiale: number, stopId: string | null, kmNuovo: number | null, altro: Partial<RigaPunto> = {}): RigaPunto => ({
  ordine, codice, nome, nodo: codice, kmUfficiale,
  fermata: stopId ? { stopId, nome, km: kmNuovo ?? 0 } : null,
  kmNuovo, differenza: kmNuovo == null ? null : Math.round((kmNuovo - kmUfficiale) * 1000) / 1000, fuoriOrdine: false, ...altro,
});
const coppia = (da: string, a: string, fasciaUfficiale: number | null, fasciaNuova: number | null, esito: RigaCoppia["esito"]): RigaCoppia => ({
  da, a, nomeDa: da, nomeA: a, kmUfficiale: 1, kmNuovo: 1, fasciaUfficiale, fasciaNuova, tariffario: "EXT", forzata: false, esito,
});

const CONFRONTO: Confronto = {
  punti: [
    punto(1, "100", "Borgo Alto", 0, "S1", 0),
    punto(2, "110", "Borgo scuole", 0.4, null, null, { nodo: "100" }),
    punto(3, "200", "Ponte Nuovo", 5, "S2", 5.3),
    punto(4, "300", "Molino", 9, "S3", 10.6),
    punto(5, "200", "Ponte Nuovo", 12, "S2", 5.3, { fuoriOrdine: true }),
    punto(6, "400", "Fornace", 14, "S4", 14.2),
  ],
  coppie: [
    coppia("100", "200", 1, 1, "uguale"),
    coppia("100", "300", 1, 2, "cambia"),
    coppia("100", "400", 3, 3, "uguale"),
    coppia("200", "300", null, 1, "spenta"),
    coppia("400", "200", 2, 1, "cambia"), // al contrario: vale per la coppia 200-400
  ],
  righeSenzaPunto: 0,
};

describe("lo stato dei punti", () => {
  it("vicino, lontano, fuori ordine o senza fermata", () => {
    expect(CONFRONTO.punti.map(statoDelPunto)).toEqual(["vicino", "senzaFermata", "vicino", "lontano", "fuoriOrdine", "vicino"]);
  });
  it("1 km esatto è lontano, anche all'indietro", () => {
    expect(statoDelPunto(punto(1, "1", "A", 5, "S", 4))).toBe("lontano");
    expect(statoDelPunto(punto(1, "1", "A", 5, "S", 5.99))).toBe("vicino");
  });
});

describe("la matrice del confronto", () => {
  it("prende i nodi con la fermata, il primo punto di ognuno", () => {
    expect(nodiDelConfronto(CONFRONTO).map((n) => [n.nodo, n.kmNuovo, n.ordine])).toEqual([["100", 0, 1], ["200", 5.3, 3], ["300", 10.6, 4], ["400", 14.2, 6]]);
  });
  it("mette ogni coppia nella sua casella, anche se è al contrario", () => {
    const m = matriceDelConfronto(CONFRONTO);
    expect(m.celle.map((r) => r.length)).toEqual([0, 1, 2, 3]);
    expect(m.celle[1]![0]!.esito).toBe("uguale");
    expect(m.celle[2]![0]!.esito).toBe("cambia");
    expect(m.celle[2]![1]!.esito).toBe("spenta");
    expect(m.celle[3]![1]!.da).toBe("400");
    expect(m.celle[3]![2]).toBeNull();
  });
  it("dice se la fascia sale o scende", () => {
    expect(versoDelCambio(CONFRONTO.coppie[1]!)).toBe("sale");
    expect(versoDelCambio(CONFRONTO.coppie[4]!)).toBe("scende");
    expect(versoDelCambio(CONFRONTO.coppie[0]!)).toBeNull();
  });
});

describe("i righelli", () => {
  it("arrivano al km più lungo dei due, con tacche tonde", () => {
    expect(scalaDeiKm(CONFRONTO)).toEqual({ massimo: 14.2, tacche: [0, 2, 4, 6, 8, 10, 12, 14] });
    expect(scalaDeiKm({ punti: [punto(1, "1", "A", 0, null, null)] }).tacche).toEqual([0, 1]);
    expect(scalaDeiKm({ punti: [punto(1, "1", "A", 130, "S", 131)] }).tacche).toEqual([0, 20, 40, 60, 80, 100, 120]);
  });
  it("mettono su righe diverse le etichette troppo vicine", () => {
    expect(righeDelleEtichette([0, 30, 35, 40, 100], 20)).toEqual([0, 0, 1, 2, 0]);
    /* senza posto: la riga che si è liberata prima */
    expect(righeDelleEtichette([0, 1, 2, 3], 20, 2)).toEqual([0, 1, 0, 1]);
  });
});

describe("la mappa", () => {
  const ll = (lat: number, lon: number) => ({ lat, lon });
  it("scarta le coordinate che non si possono disegnare", () => {
    expect(coordinataValida(ll(10, 20))).toBe(true);
    expect(coordinataValida(ll(0, 0))).toBe(false);
    expect(coordinataValida(ll(95, 20))).toBe(false);
    expect(coordinataValida({ lat: Number.NaN, lon: 1 })).toBe(false);
    expect(coordinataValida(null)).toBe(false);
  });
  it("proietta col nord in alto, dentro il margine, senza deformare", () => {
    const p = proiezione([ll(10, 20), ll(11, 21), ll(0, 0)], 200, 100, 10)!;
    const [x1, y1] = p(ll(10, 20)), [x2, y2] = p(ll(11, 21));
    expect(y2).toBeLessThan(y1);
    expect(x2).toBeGreaterThan(x1);
    for (const v of [x1, x2]) { expect(v).toBeGreaterThanOrEqual(10); expect(v).toBeLessThanOrEqual(190); }
    for (const v of [y1, y2]) { expect(v).toBeGreaterThanOrEqual(10); expect(v).toBeLessThanOrEqual(90); }
    /* un grado di longitudine a 10,5 gradi di latitudine è più corto di un grado di latitudine */
    expect(x2 - x1).toBeLessThan(y1 - y2);
    expect(proiezione([ll(0, 0)], 200, 100, 10)).toBeNull();
  });
  it("dà la coordinata di ogni punto dalla sua fermata", () => {
    const c = coordinateDeiPunti(CONFRONTO, [{ stopId: "S1", ...ll(10, 20) }, { stopId: "S2", ...ll(10, 21) }, { stopId: "S3" }, { stopId: "S4", ...ll(0, 0) }]);
    expect([...c.keys()]).toEqual([1, 3, 5]);
    expect(c.get(5)).toEqual(ll(10, 21));
  });
});
