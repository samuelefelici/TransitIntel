/**
 * L'incasso di un piano: corrispettivo €/km della rete sui km in linea e, dove
 * la rete li paga, sui km a vuoto (lib/incasso.ts). Le regole dei vuoti sono
 * quelle del calcolo dei turni macchina.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { incassoDelPiano, kmDelleTratteAVuoto } from "../lib/incasso";
import { retiInVigore } from "../lib/reti-linee";
import { conLeRetiDiProva, senzaReti } from "./helpers/reti-di-prova";

beforeEach(conLeRetiDiProva);
afterAll(senzaReti);

const corsa = (tripId: string, routeName: string) => ({ type: "trip", tripId, routeName });
const vuoto = (km: number, depotLeg?: string) => ({ type: "deadhead", deadheadKm: km, depotLeg });

describe("incasso del piano", () => {
  it("km in linea e km a vuoto al corrispettivo della rete (urbano di Ancona, 2,60 €/km anche sui vuoti)", () => {
    const shifts = [{ trips: [vuoto(5, "out"), corsa("a", "1/4"), vuoto(2), corsa("b", "44"), vuoto(6, "in")] }];
    const km: Record<string, number> = { a: 10, b: 8.5 };
    const r = incassoDelPiano(shifts, (id) => km[id] ?? null);
    expect(r.reti).toHaveLength(1);
    const an = r.reti[0]!;
    expect(an.rete).toBe("urbano_ancona");
    expect(an.corse).toBe(2);
    expect(an.kmLinea).toBe(18.5);
    expect(an.kmVuoto).toBe(13);
    expect(an.kmVuotoPagati).toBe(13);
    expect(an.euroLinea).toBe(48.1);
    expect(an.euroVuoti).toBe(33.8);
    expect(r.totale.euro).toBe(81.9);
    expect(r.retiSenzaCorrispettivo).toEqual([]);
  });

  it("il vuoto prende la rete della corsa che va a servire; il rientro, quella appena fatta", () => {
    // una vettura che fa un'urbana di Jesi e poi un'extraurbana
    const shifts = [{ trips: [vuoto(4, "out"), corsa("j", "JE1"), vuoto(3), corsa("e", "A"), vuoto(7, "in")] }];
    const r = incassoDelPiano(shifts, () => 10);
    const jesi = r.reti.find((x) => x.rete === "urbano_jesi")!;
    const extra = r.reti.find((x) => x.rete === "extraurbano")!;
    expect(jesi.kmVuoto).toBe(4);                 // uscita verso la corsa di Jesi
    expect(extra.kmVuoto).toBe(10);               // 3 verso l'extraurbana + 7 di rientro
    expect(jesi.euro).toBe(tondo2(10 * 1.76 + 4 * 1.76));
    expect(extra.euro).toBe(tondo2(10 * 1.66 + 10 * 1.66));
  });

  it("una rete che non paga i vuoti: i km a vuoto ci sono ma non incassano", () => {
    const reti = retiInVigore().reti.map((r) => (r.rete === "urbano_ancona" ? { ...r, corrispettivoSuVuoti: false } : r));
    const r = incassoDelPiano([{ trips: [vuoto(5, "out"), corsa("a", "1/4")] }], () => 10, reti);
    expect(r.reti[0]!.kmVuoto).toBe(5);
    expect(r.reti[0]!.kmVuotoPagati).toBe(0);
    expect(r.reti[0]!.euro).toBe(26);
  });

  it("una rete senza corrispettivo incassa zero e lo dice; una corsa senza percorso resta fuori e si conta", () => {
    const reti = retiInVigore().reti.map((r) => (r.rete === "urbano_ancona" ? { ...r, corrispettivoKm: null } : r));
    const r = incassoDelPiano([{ trips: [corsa("a", "1/4"), corsa("x", "1/4")] }], (id) => (id === "a" ? 10 : null), reti);
    expect(r.reti[0]!.euro).toBe(0);
    expect(r.retiSenzaCorrispettivo).toEqual(["Urbano di Ancona"]);
    expect(r.reti[0]!.corseSenzaKm).toBe(1);
    expect(r.totale.corseSenzaKm).toBe(1);
    expect(r.reti[0]!.kmLinea).toBe(10);
  });

  it("il rientro in deposito a metà giornata conta: coi suoi km, o con quelli che mancano al totale del turno", () => {
    const rientro = (km?: number) => ({ type: "depot", ...(km != null ? { deadheadKm: km } : {}) });
    // salvato col rientro che porta i km
    const nuovo = incassoDelPiano([{ totalDeadheadKm: 15, trips: [vuoto(5, "out"), corsa("a", "1/4"), rientro(6), corsa("b", "1/4"), vuoto(4, "in")] }], () => 10);
    expect(nuovo.reti[0]!.kmVuoto).toBe(15);
    // salvato prima: il rientro senza km, la differenza col totale del turno
    const vecchio = incassoDelPiano([{ totalDeadheadKm: 15, trips: [vuoto(5, "out"), corsa("a", "1/4"), rientro(), corsa("b", "1/4"), vuoto(4, "in")] }], () => 10);
    expect(vecchio.reti[0]!.kmVuoto).toBe(15);
    expect(vecchio.totale.euro).toBe(tondo2((20 + 15) * 2.6));
    // due rientri senza km si dividono la differenza
    const due = kmDelleTratteAVuoto({ totalDeadheadKm: 13, trips: [vuoto(3, "out"), corsa("a", "1/4"), rientro(), corsa("b", "1/4"), rientro(), corsa("c", "1/4")] });
    expect([...due.values()]).toEqual([3, 5, 5]);
  });

  it("niente turni, niente incasso", () => {
    const r = incassoDelPiano([], () => 10);
    expect(r.reti).toEqual([]);
    expect(r.totale.euro).toBe(0);
  });
});

function tondo2(x: number) { return Math.round(x * 100) / 100; }
