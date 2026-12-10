/**
 * Il connettore della bigliettazione, su un database vero (tappa 7.43,
 * migrazione 0071; TEST_DATABASE_URL, in CI come cerbero_app).
 *
 * Dal pannello si crea il connettore (la chiave si vede una volta sola) e si
 * chiede un aggiornamento; il connettore, con la sua chiave, chiede se c'è
 * da leggere e manda i due file della polimetrica, anche compressi. Una
 * chiave sbagliata, vecchia o di un connettore tolto non apre niente.
 */
import { gzipSync } from "node:zlib";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Router } from "express";
import request from "supertest";
import { db, pool } from "@workspace/db";
import { sql } from "drizzle-orm";
import connettoreRouter, { connettorePannelloRouter } from "../routes/connettore-bigliettazione";
import { decidi } from "../lib/permessi-rotte";
import { impronta } from "../lib/connettore-bigliettazione";
import { corpoJson } from "../middlewares/corpo-json";
import { appDiProva, utenteDiProva } from "./helpers/app-di-prova";

const CHI = "e7430000-0000-4000-8000-000000000001";
const pannello = request(appDiProva(connettorePannelloRouter, utenteDiProva(CHI, ["fares"])));
const comeInApp = Router();
comeInApp.use("/connettore-bigliettazione", connettoreRouter);
/* col lettore del corpo dell'app vera: i file del connettore li legge la sua rotta, dopo la chiave */
const connettore = request(appDiProva(comeInApp, null, corpoJson()));

const PUNTI = `linea,percorso,direzione,ordine,codice,nome,nodo,km
d,0,1,1,3001,Borgo Alto,,0
d,0,1,2,3002,"Ponte Nuovo, bivio",3900,5.1
d,0,1,3,3003,Molino,,6
d,0,1,4,3004,Senza km,,
`;
const RIGHE = `linea,percorso,direzione,da,a,km,tariffario,fascia,forzata
D,0,1,3001,3900,5.100,EXT,1,0
D,0,1,3001,3003,6.000,EXT,1,0
D,,,3900,3003,0.900,EXT,3,1
`;

const prossimo = (chiave: string) => connettore.get("/api/connettore-bigliettazione/prossimo")
  .set("Authorization", `Bearer ${chiave}`).set("X-Agent-Host", `  PC   TARIFFE ${"x".repeat(80)}`).set("X-Agent-Version", "1.0");
const consegna = (chiave: string, corpo: unknown) => connettore.post("/api/connettore-bigliettazione/risultato")
  .set("Authorization", `Bearer ${chiave}`).send(corpo as object);
const stato = async () => (await pannello.get("/api/fares/polimetriche/connettore")).body.connettore;
const nuovaChiave = async (): Promise<string> => {
  const r = await pannello.post("/api/fares/polimetriche/connettore/chiave");
  expect(r.status).toBe(200);
  expect(r.headers["cache-control"]).toBe("no-store");
  return r.body.chiave;
};
const chiedi = async (): Promise<string> => {
  const r = await pannello.post("/api/fares/polimetriche/connettore/richiesta");
  expect(r.status).toBe(200);
  return r.body.id;
};

describe.runIf(!!process.env.TEST_DATABASE_URL)("il connettore della bigliettazione, sul database", () => {
  const TABELLE = ["connettore_bigliettazione", "polim_ufficiale_punti", "polim_ufficiale_righe", "polim_ufficiale_caricamento"] as const;
  const prima: Record<string, unknown[]> = {};

  beforeAll(async () => {
    /* una copia di quello che c'è (vuoto in CI): si rimette alla fine */
    for (const t of TABELLE) prima[t] = (await db.execute<any>(sql`SELECT to_jsonb(x) AS riga FROM ${sql.identifier(t)} x`)).rows.map((r) => r.riga);
    for (const t of TABELLE) await db.execute(sql`DELETE FROM ${sql.identifier(t)}`);
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role, full_name)
      VALUES (${CHI}::uuid, 'tariffe-7.43@prova.local', 'x', 'user', 'Tea Tariffe') ON CONFLICT (id) DO NOTHING`);
  });

  afterAll(async () => {
    for (const t of TABELLE) await db.execute(sql`DELETE FROM ${sql.identifier(t)}`);
    for (const t of TABELLE) {
      for (const riga of prima[t] ?? []) {
        await db.execute(sql`INSERT INTO ${sql.identifier(t)} SELECT * FROM jsonb_populate_record(NULL::${sql.identifier(t)}, ${JSON.stringify(riga)}::jsonb)`);
      }
    }
    await db.execute(sql`DELETE FROM users WHERE id = ${CHI}::uuid`);
    await pool.end();
  });

  const finta = `cb_${"A".repeat(43)}`;
  let chiave = "";

  it("senza connettore: lo stato è vuoto, non si chiede niente e nessuna chiave vale", async () => {
    expect(await stato()).toBeNull();
    const r = await pannello.post("/api/fares/polimetriche/connettore/richiesta");
    expect([r.status, r.body.error]).toEqual([409, "Non c'è nessun connettore: prima lo si crea e lo si installa"]);
    expect((await prossimo(finta)).status).toBe(401);
    expect((await connettore.get("/api/connettore-bigliettazione/prossimo")).status).toBe(401);
  });

  it("si crea: la chiave si vede una volta, nel database resta solo la sua impronta", async () => {
    chiave = await nuovaChiave();
    expect(chiave).toMatch(/^cb_[A-Za-z0-9_-]{43}$/);
    const salvata = (await db.execute<any>(sql`SELECT chiave_hash, creata_da FROM connettore_bigliettazione`)).rows;
    expect(salvata).toEqual([{ chiave_hash: impronta(chiave), creata_da: CHI }]);
    const s = await stato();
    expect([s.creataDa, s.vistoIl, s.collegato, s.richiesta, s.esito]).toEqual(["Tea Tariffe", null, false, null, null]);
    expect(JSON.stringify(s)).not.toContain(chiave);
  });

  it("il connettore si fa sentire: niente da fare, ma il pannello lo vede collegato, col nome del computer pulito e accorciato", async () => {
    expect((await prossimo(chiave)).status).toBe(204);
    const s = await stato();
    expect([s.collegato, s.vistoComputer, s.vistoVersione]).toEqual([true, `PC TARIFFE ${"x".repeat(53)}`, "1.0"]);
    expect((await prossimo(finta)).status).toBe(401);
    expect((await prossimo(`${chiave}x`)).status).toBe(401);
    expect((await connettore.get("/api/connettore-bigliettazione/prossimo").set("Authorization", chiave)).status).toBe(401);
  });

  it("«Aggiorna»: il connettore prende il lavoro una volta sola", async () => {
    const id = await chiedi();
    expect((await stato()).richiesta).toMatchObject({ id, da: "Tea Tariffe", presaIl: null });
    const preso = await prossimo(chiave);
    expect([preso.status, preso.body]).toEqual([200, { id, lavoro: "polimetrica" }]);
    expect((await prossimo(chiave)).status).toBe(204);
    expect((await stato()).richiesta.presaIl).not.toBeNull();
  });

  it("un file che non va chiude l'aggiornamento con l'errore e non tocca la polimetrica", async () => {
    const id = (await stato()).richiesta.id;
    const vecchio = await consegna(chiave, { id: "e7430000-0000-4000-8000-0000000000ff", punti: PUNTI, polimetrica: RIGHE });
    expect(vecchio.status).toBe(409);
    expect((await consegna(chiave, { id, punti: PUNTI })).status).toBe(400);
    const r = await consegna(chiave, { id, punti: PUNTI, polimetrica: RIGHE.replace("EXT,3,1", "EXT,tre,1") });
    expect([r.status, r.body.error]).toEqual([422, "Il file della polimetrica non va: riga 4: la fascia «tre» non è un numero intero fra 0 e 999"]);
    const s = await stato();
    expect([s.richiesta, s.esito.esito, s.esito.testo]).toEqual([null, "errore", r.body.error]);
    expect((await db.execute<any>(sql`SELECT count(*)::int AS n FROM polim_ufficiale_punti`)).rows[0].n).toBe(0);
    expect((await consegna(chiave, { id, punti: PUNTI, polimetrica: RIGHE })).status).toBe(409);
  });

  it("i due file, compressi: la polimetrica entra a nome di chi ha chiesto l'aggiornamento", async () => {
    const id = await chiedi();
    expect((await prossimo(chiave)).body.id).toBe(id);
    // I byte compressi partono così come sono: senza serialize() la libreria
    // di prova trasformerebbe il Buffer in JSON.
    const r = await connettore.post("/api/connettore-bigliettazione/risultato")
      .set("Authorization", `Bearer ${chiave}`).set("Content-Type", "application/json").set("Content-Encoding", "gzip")
      .serialize((b) => b as string)
      .send(gzipSync(Buffer.from(JSON.stringify({ id, punti: PUNTI, polimetrica: RIGHE }))));
    expect([r.status, r.body]).toEqual([200, { ok: true, punti: 3, righe: 3 }]);
    const c = (await db.execute<any>(sql`SELECT caricata_da, file_punti, file_righe, punti, righe FROM polim_ufficiale_caricamento`)).rows;
    expect(c).toEqual([{ caricata_da: CHI, file_punti: "dal connettore", file_righe: "dal connettore", punti: 3, righe: 3 }]);
    const s = await stato();
    expect([s.richiesta, s.esito.esito, s.esito.testo]).toEqual([null, "ok", "3 punti tariffari e 3 righe (1 punti senza km lasciati fuori)"]);
  });

  it("una polimetrica più grande dei 4 MB delle altre richieste entra, ma solo con la chiave", async () => {
    const percorso = "p".repeat(40), tariffario = "T".repeat(40);
    const grande = [RIGHE.split("\n")[0]];
    for (let i = 0; i < 50_000; i++) grande.push(`D,${percorso},1,${1000 + Math.floor(i / 250)},${5000 + (i % 250)},1.000,${tariffario},1,0`);
    const polimetrica = grande.join("\n");
    expect(polimetrica.length).toBeGreaterThan(4 * 1024 * 1024);
    const id = await chiedi();
    expect((await prossimo(chiave)).body.id).toBe(id);
    expect((await consegna(finta, { id, punti: PUNTI, polimetrica })).status).toBe(401);
    const r = await consegna(chiave, { id, punti: PUNTI, polimetrica });
    expect([r.status, r.body]).toEqual([200, { ok: true, punti: 3, righe: 50_000 }]);
  });

  it("se il connettore non riesce a leggere lo dice, e il pannello lo mostra", async () => {
    const id = await chiedi();
    await prossimo(chiave);
    const r = await consegna(chiave, { id, errore: "Login failed for user\n'lettore'." });
    expect(r.status).toBe(200);
    const s = await stato();
    expect([s.richiesta, s.esito.esito, s.esito.testo]).toEqual([null, "errore", "Il connettore non è riuscito a leggere la bigliettazione: Login failed for user 'lettore'."]);
    expect((await db.execute<any>(sql`SELECT count(*)::int AS n FROM polim_ufficiale_punti`)).rows[0].n).toBe(3);
  });

  it("una chiave nuova spegne la vecchia; togliere il connettore spegne tutto", async () => {
    const id = await chiedi();
    const nuova = await nuovaChiave();
    expect((await prossimo(chiave)).status).toBe(401);
    const s = await stato();
    expect([s.richiesta, s.vistoIl, s.esito.esito]).toEqual([null, null, "errore"]);
    expect((await consegna(nuova, { id, punti: PUNTI, polimetrica: RIGHE })).status).toBe(409);
    expect((await prossimo(nuova)).status).toBe(204);
    expect((await pannello.delete("/api/fares/polimetriche/connettore")).body).toEqual({ ok: true });
    expect(await stato()).toBeNull();
    expect((await prossimo(nuova)).status).toBe(401);
  });

  it("legge chi ha le tariffe; crea, chiede e toglie chi può scriverle", () => {
    const tariffista = { admin: false, diritti: utenteDiProva(CHI, ["fares"]).diritti };
    const altro = { admin: false, diritti: utenteDiProva(CHI, ["roster"]).diritti };
    const ROTTE = [["GET", "/fares/polimetriche/connettore"], ["POST", "/fares/polimetriche/connettore/chiave"],
      ["POST", "/fares/polimetriche/connettore/richiesta"], ["DELETE", "/fares/polimetriche/connettore"]] as const;
    for (const [m, p] of ROTTE) {
      expect(decidi(tariffista, m, p), `${m} ${p}`).toEqual({ passa: true });
      expect(decidi(altro, m, p).passa, `${m} ${p}`).toBe(false);
    }
  });
});
