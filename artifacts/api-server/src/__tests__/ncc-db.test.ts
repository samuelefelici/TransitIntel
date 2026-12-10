/**
 * NCC sul database (migrazione 0069; TEST_DATABASE_URL, in CI come cerbero_app):
 * chi può fare cosa, il costo di un servizio con tariffe e contratto
 * dell'archivio, le località, la verifica, il mese chiuso e l'import dello
 * storico in due passi.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { Router } from "express";
import { db, pool } from "@workspace/db";
import { sql } from "drizzle-orm";
import nccRouter from "../routes/ncc";
import { requirePermissionByPath } from "../lib/auth";
import { PARAMETRI_INIZIALI } from "../lib/ncc/regole";
import { Stili, scriviXlsx } from "../lib/xlsx-mini";
import { appDiProva, utenteDiProva } from "./helpers/app-di-prova";

const u = (n: number) => `e6900000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/* come nell'app vera: il permesso per percorso prima delle rotte */
const router = Router();
router.use(requirePermissionByPath);
router.use(nccRouter);
const perArgos = Router();
perArgos.use((req, _res, next) => { (req as any).authVia = "argos"; next(); });
perArgos.use(router);

const ADMIN = utenteDiProva(u(1), [], "admin");
const admin = request(appDiProva(router, ADMIN));
const ufficio = request(appDiProva(router, utenteDiProva(u(2), [], "user", { ruoli: ["amministrazione"] })));
const altro = request(appDiProva(router, utenteDiProva(u(3), [], "user", { ruoli: ["pianificatore"] })));
const argos = request(appDiProva(perArgos, ADMIN));

const TARIFFE = { ...PARAMETRI_INIZIALI, validoDal: undefined, provinciaSede: "AN", patrono: ["05-04"] };
const conta = async (t: "ncc_servizi" | "ncc_conducenti") =>
  Number((await db.execute<any>(sql`SELECT count(*)::int AS n FROM ${sql.raw(t)}`)).rows[0].n);

/** Excel: date seriali, ore in frazione di giorno. */
const ser = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000 + 25_569;
const ora = (hh: number, mm = 0) => (hh * 60 + mm) / 1440;
const TESTATA = ["DATA", "OPERATORE", "DESTINAZIONE", "ORARIO INIZIO", "ORARIO FINE", "PRE TURNO", "TEMPO GUIDA", "TEMPO ALTRE MANSIONI", "POST TURNO", "COSTO"];
const storico = () => scriviXlsx([
  { nome: "ottobre26", righe: [TESTATA,
    [ser("2026-10-05"), "Rossi Mario", "Osimo", ora(7), ora(12), ora(0, 15), ora(4), 0, ora(0, 5), 120],
    [ser("2026-10-06"), "Bianchi Luca", "Roma", ora(6), ora(20), ora(0, 15), ora(9), 0, ora(0, 5), 300]] },
  { nome: "novembre26", righe: [TESTATA,
    [ser("2026-11-09"), "Bianchi Luca", "Osimo", ora(8), ora(10), ora(0, 15), ora(1, 30), 0, ora(0, 5), 50]] },
], new Stili());

describe.runIf(!!process.env.TEST_DATABASE_URL)("NCC sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM ncc_mesi`);
    await db.execute(sql`DELETE FROM ncc_servizi`);
    await db.execute(sql`DELETE FROM ncc_conducenti`);
    await db.execute(sql`DELETE FROM ncc_localita`);
    await db.execute(sql`DELETE FROM ncc_parametri`);
  };
  beforeAll(pulisci);
  afterAll(async () => { await pulisci(); await pool.end(); });

  let rossi = "";
  let servizio = "";

  it("chi non ha l'area non entra, e nessuno da un servizio per conto suo", async () => {
    expect((await altro.get("/api/ncc/mesi")).status).toBe(403);
    expect((await altro.post("/api/ncc/conducenti").send({ nome: "Prova" })).status).toBe(403);
    const a = await argos.get("/api/ncc/mesi");
    expect(a.status).toBe(403);
    expect(a.body.error).toMatch(/canale/);
    expect((await ufficio.get("/api/ncc/mesi")).status).toBe(200);
  });

  it("le tariffe le scrive solo l'amministratore, controllate dal motore", async () => {
    expect((await ufficio.put("/api/ncc/parametri/2024-01-01").send(TARIFFE)).status).toBe(403);
    const vuote = await admin.put("/api/ncc/parametri/2024-01-01").send({ ...TARIFFE, provinciaSede: "" });
    expect(vuote.status).toBe(400);
    expect(vuote.body.error).toMatch(/provinciaSede/);
    expect((await admin.put("/api/ncc/parametri/2024-01-01").send({ ...TARIFFE, extra: 1 })).status).toBe(400);
    const r = await admin.put("/api/ncc/parametri/2024-01-01").send(TARIFFE);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const g = await ufficio.get("/api/ncc/parametri");
    expect(g.body.parametri).toHaveLength(1);
    expect(g.body.parametri[0]).toMatchObject({ validoDal: "2024-01-01", provinciaSede: "AN", tariffaOraria: TARIFFE.tariffaOraria, problemi: [] });
    expect(g.body.modello.provinciaSede).toBe("");
  });

  it("i conducenti: chiunque scrive l'area li aggiunge, il contratto lo decide l'amministratore", async () => {
    const r = await ufficio.post("/api/ncc/conducenti").send({ nome: " Rossi  Mario " });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.conducente).toMatchObject({ nome: "Rossi Mario", chiave: "rossi mario", partTime: false, residenzaFuoriSede: true, servizi: 0 });
    rossi = r.body.conducente.id;
    expect((await ufficio.post("/api/ncc/conducenti").send({ nome: "ROSSI MARIO" })).status).toBe(409);
    expect((await ufficio.post("/api/ncc/conducenti").send({ nome: "Verdi", partTime: true })).status).toBe(403);
    expect((await ufficio.patch(`/api/ncc/conducenti/${rossi}`).send({ minutiGiornalieri: 240 })).status).toBe(403);
    expect((await ufficio.patch(`/api/ncc/conducenti/${rossi}`).send({ stipendio: 1 })).status).toBe(400);
    const p = await admin.patch(`/api/ncc/conducenti/${rossi}`).send({ partTime: true, minutiGiornalieri: 240 });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.conducente).toMatchObject({ partTime: true, minutiGiornalieri: 240 });
    expect((await ufficio.patch(`/api/ncc/conducenti/${u(99)}`).send({ nome: "X" })).status).toBe(404);
  });

  it("un servizio: il costo dalle tariffe e dal contratto in archivio, e il riepilogo del mese", async () => {
    const senzaOrari = await ufficio.post("/api/ncc/servizi").send({ data: "2026-11-02", conducenteId: rossi, destinazione: "Osimo" });
    expect(senzaOrari.status).toBe(400);
    expect(senzaOrari.body.error).toMatch(/inizio/);
    /* lunedì 2 novembre, 7–13: 5h20 di lavoro per un part-time da 4 ore */
    const r = await ufficio.post("/api/ncc/servizi").send({
      data: "2026-11-02", conducenteId: rossi, destinazione: "Osimo", inizio: 7 * 60, fine: 13 * 60,
      preTurno: 15, guida: 300, postTurno: 5, pasti: 1, pastoRicevuta: 25,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    servizio = r.body.servizio.id;
    expect(r.body.servizio).toMatchObject({ conducente: "Rossi Mario", origine: "manuale", verificato: false });

    const m = await ufficio.get("/api/ncc/servizi?mese=2026-11");
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ mese: "2026-11", chiuso: false, parametri: ["2024-01-01"] });
    const [riga] = m.body.righe;
    expect(riga.luogo.provincia).toBe("AN");
    expect(riga.costo.euro.supplementari).toBeGreaterThan(0);
    expect(riga.costo.euro.trasferta).toBe(6);
    expect(riga.costo.euro.pasto).toBe(20);
    expect(riga.costo.euro.totale).toBeGreaterThan(100);
    expect(m.body.riepilogo).toEqual([expect.objectContaining({ conducente: "Rossi Mario", servizi: 1 })]);
    expect(m.body.totale).toBe(riga.costo.euro.totale);
    expect((await ufficio.get("/api/ncc/servizi?mese=2026-13")).status).toBe(400);
  });

  it("una destinazione che l'elenco dei comuni non conosce si riconosce dopo averla scelta", async () => {
    const r = await ufficio.post("/api/ncc/servizi").send({
      data: "2026-11-03", conducenteId: rossi, destinazione: "Torrette", inizio: 8 * 60, fine: 10 * 60, guida: 90,
    });
    expect(r.status).toBe(201);
    const riga = async () => (await ufficio.get("/api/ncc/servizi?mese=2026-11")).body.righe.find((x: any) => x.servizio.id === r.body.servizio.id);
    expect((await riga()).luogo).toMatchObject({ provincia: null, ignote: ["Torrette"] });
    expect((await ufficio.get("/api/ncc/comuni?q=anco")).body.comuni[0]).toMatchObject({ comune: "Ancona", provincia: "AN" });
    expect((await ufficio.put("/api/ncc/localita").send({ testo: "Torrette", comune: "Ancona", provincia: "an" })).status).toBe(400);
    const l = await ufficio.put("/api/ncc/localita").send({ testo: "Torrette", comune: "Ancona", provincia: "AN", nota: "frazione" });
    expect(l.status, JSON.stringify(l.body)).toBe(200);
    expect((await riga()).luogo).toMatchObject({ provincia: "AN", luoghi: [{ comune: "Ancona", provincia: "AN", nota: "frazione" }] });
    expect((await ufficio.get("/api/ncc/localita")).body.localita).toHaveLength(1);
    expect((await ufficio.delete(`/api/ncc/localita/${encodeURIComponent("TORRETTE")}`)).status).toBe(200);
    expect((await ufficio.delete("/api/ncc/localita/torrette")).status).toBe(404);
    expect((await ufficio.delete(`/api/ncc/servizi/${r.body.servizio.id}`)).status).toBe(200);
  });

  it("la verifica: una modifica successiva la toglie", async () => {
    expect((await ufficio.post(`/api/ncc/servizi/${servizio}/verifica`).send({ verificato: "si" })).status).toBe(400);
    expect((await ufficio.post(`/api/ncc/servizi/${servizio}/verifica`).send({ verificato: true })).status).toBe(200);
    const leggi = async () => (await ufficio.get("/api/ncc/servizi?mese=2026-11")).body.righe[0].servizio;
    expect((await leggi()).verificato).toBe(true);
    expect((await ufficio.get("/api/ncc/mesi")).body.mesi).toEqual([{ mese: "2026-11", servizi: 1, daVerificare: 0, chiusoIl: null }]);
    const r = await ufficio.put(`/api/ncc/servizi/${servizio}`).send({
      data: "2026-11-02", conducenteId: rossi, destinazione: "Osimo", inizio: 7 * 60, fine: 13 * 60 + 30,
      preTurno: 15, guida: 300, postTurno: 5, pasti: 1, pastoRicevuta: 25,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await leggi())).toMatchObject({ verificato: false, fine: 13 * 60 + 30 });
  });

  it("il mese chiuso: costi congelati e niente modifiche finché l'amministratore non lo riapre", async () => {
    expect((await ufficio.post("/api/ncc/mesi/2026-11/chiusura")).status).toBe(403);
    const prima = (await ufficio.get("/api/ncc/servizi?mese=2026-11")).body.totale;
    const c = await admin.post("/api/ncc/mesi/2026-11/chiusura");
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body).toEqual({ servizi: 1, totale: prima });
    expect((await admin.post("/api/ncc/mesi/2026-11/chiusura")).status).toBe(409);

    const nuovo = { data: "2026-11-20", conducenteId: rossi, inizio: 600, fine: 700 };
    expect((await ufficio.post("/api/ncc/servizi").send(nuovo)).status).toBe(409);
    expect((await ufficio.put(`/api/ncc/servizi/${servizio}`).send({ ...nuovo, data: "2026-12-01" })).status).toBe(409);
    expect((await ufficio.delete(`/api/ncc/servizi/${servizio}`)).status).toBe(409);
    expect((await ufficio.post(`/api/ncc/servizi/${servizio}/verifica`).send({ verificato: true })).status).toBe(409);

    /* le tariffe cambiano: il mese chiuso resta com'era */
    expect((await admin.put("/api/ncc/parametri/2024-01-01").send({ ...TARIFFE, tariffaOraria: 30 })).status).toBe(200);
    const chiuso = (await ufficio.get("/api/ncc/servizi?mese=2026-11")).body;
    expect(chiuso).toMatchObject({ chiuso: true, totale: prima });
    expect((await ufficio.get("/api/ncc/mesi")).body.mesi[0].chiusoIl).toEqual(expect.any(String));

    expect((await ufficio.delete("/api/ncc/mesi/2026-11/chiusura")).status).toBe(403);
    expect((await admin.delete("/api/ncc/mesi/2026-11/chiusura")).status).toBe(200);
    expect((await admin.delete("/api/ncc/mesi/2026-11/chiusura")).status).toBe(404);
    const riaperto = (await ufficio.get("/api/ncc/servizi?mese=2026-11")).body;
    expect(riaperto.chiuso).toBe(false);
    expect(riaperto.totale).toBeGreaterThan(prima);
  });

  it("un mese con servizi senza tariffe in vigore non si chiude", async () => {
    const r = await ufficio.post("/api/ncc/servizi").send({ data: "2023-05-02", conducenteId: rossi, inizio: 600, fine: 700, guida: 60 });
    expect(r.status).toBe(201);
    const c = await admin.post("/api/ncc/mesi/2023-05/chiusura");
    expect(c.status).toBe(409);
    expect(c.body.error).toMatch(/tariffe/);
    expect((await ufficio.delete(`/api/ncc/servizi/${r.body.servizio.id}`)).status).toBe(200);
  });

  it("l'import: la prova non scrive, l'applica è ripetibile e salta i mesi chiusi", async () => {
    expect((await admin.post("/api/ncc/mesi/2026-11/chiusura")).status).toBe(200);
    expect((await altro.post("/api/ncc/import/prova").attach("file", storico(), "storico.xlsx")).status).toBe(403);
    expect((await ufficio.post("/api/ncc/import/prova")).status).toBe(400);
    expect((await ufficio.post("/api/ncc/import/prova").attach("file", Buffer.from("a;b"), "storico.csv")).status).toBe(400);
    expect((await ufficio.post("/api/ncc/import/prova").attach("file", Buffer.from("non è uno zip"), "storico.xlsx")).status).toBe(400);

    const servizi = await conta("ncc_servizi"), conducenti = await conta("ncc_conducenti");
    const p = await ufficio.post("/api/ncc/import/prova").attach("file", storico(), "storico.xlsx");
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body).toMatchObject({ servizi: 3, giaImportati: 0, mesiChiusi: ["2026-11"], senzaTariffe: false });
    expect(p.body.conducenti).toEqual([
      expect.objectContaining({ chiave: "bianchi luca", servizi: 2, inArchivio: false }),
      expect.objectContaining({ chiave: "rossi mario", servizi: 1, inArchivio: true }),
    ]);
    expect(p.body.mesi.map((m: any) => [m.mese, m.servizi, m.costoFoglio])).toEqual([["2026-10", 2, 420], ["2026-11", 1, 50]]);
    expect([await conta("ncc_servizi"), await conta("ncc_conducenti")]).toEqual([servizi, conducenti]);

    const a = await ufficio.post("/api/ncc/import/applica").attach("file", storico(), "storico.xlsx");
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toEqual({ conducentiNuovi: 1, serviziNuovi: 2, giaPresenti: 0, neiMesiChiusi: 1 });
    const ottobre = (await ufficio.get("/api/ncc/servizi?mese=2026-10")).body;
    expect(ottobre.righe.map((r: any) => [r.servizio.conducente, r.servizio.origine, r.servizio.origineRif, r.servizio.costoFoglio]))
      .toEqual([["Rossi Mario", "import", "ottobre26!2", 120], ["Bianchi Luca", "import", "ottobre26!3", 300]]);
    /* il conducente nuovo: a tempo pieno e in trasferta, finché l'amministratore non decide */
    const bianchi = (await ufficio.get("/api/ncc/conducenti")).body.conducenti.find((c: any) => c.chiave === "bianchi luca");
    expect(bianchi).toMatchObject({ nome: "Bianchi Luca", partTime: false, residenzaFuoriSede: true, servizi: 1 });

    const di = await ufficio.post("/api/ncc/import/applica").attach("file", storico(), "storico.xlsx");
    expect(di.body).toEqual({ conducentiNuovi: 0, serviziNuovi: 0, giaPresenti: 2, neiMesiChiusi: 1 });
    expect((await ufficio.post("/api/ncc/import/prova").attach("file", storico(), "storico.xlsx")).body.giaImportati).toBe(2);
  });

  it("le unioni dei nomi arrivano come scelte, e solo fra nomi del file", async () => {
    await db.execute(sql`DELETE FROM ncc_mesi`);
    const file = scriviXlsx([{ nome: "dicembre26", righe: [TESTATA,
      [ser("2026-12-01"), "Bianchi Luca", "Osimo", ora(8), ora(10), 0, ora(2), 0, 0, 40],
      [ser("2026-12-02"), "Bianchi Lucaa", "Osimo", ora(8), ora(10), 0, ora(2), 0, 0, 40]] }], new Stili());
    const senza = await ufficio.post("/api/ncc/import/prova").attach("file", file, "dic.xlsx");
    expect(senza.body.conducenti.map((c: any) => c.chiave)).toEqual(["bianchi luca", "bianchi lucaa"]);
    expect(senza.body.simili).toEqual([{ a: "Bianchi Luca", b: "Bianchi Lucaa" }]);
    const scelte = JSON.stringify({ unisci: { "bianchi lucaa": "bianchi luca", "estraneo": "bianchi luca" } });
    const con = await ufficio.post("/api/ncc/import/prova").field("scelte", scelte).attach("file", file, "dic.xlsx");
    expect(con.body.conducenti).toEqual([expect.objectContaining({ chiave: "bianchi luca", servizi: 2, inArchivio: true })]);
    expect((await ufficio.post("/api/ncc/import/prova").field("scelte", "{rotto").attach("file", file, "dic.xlsx")).status).toBe(400);
    const a = await ufficio.post("/api/ncc/import/applica").field("scelte", scelte).attach("file", file, "dic.xlsx");
    expect(a.body).toMatchObject({ conducentiNuovi: 0, serviziNuovi: 2 });
  });

  it("le tariffe si tolgono, e solo l'amministratore", async () => {
    expect((await ufficio.delete("/api/ncc/parametri/2024-01-01")).status).toBe(403);
    expect((await admin.delete("/api/ncc/parametri/2024-01-01")).status).toBe(200);
    expect((await admin.delete("/api/ncc/parametri/2024-01-01")).status).toBe(404);
  });
});
