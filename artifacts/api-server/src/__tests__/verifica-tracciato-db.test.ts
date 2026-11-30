/**
 * La verifica del tracciato di un percorso sul database (TEST_DATABASE_URL; in
 * CI come cerbero_app): un percorso disegnato con una retta fra due fermate,
 * mentre un'altra linea del progetto fa lo stesso tratto sulla strada che
 * curva. La verifica segnala la retta e propone quella linea per il ricalco.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import router from "../lib/planning-studio";
import { appDiProva, utenteDiProva } from "./helpers/app-di-prova";

const u = (n: number) => `c5e40000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OWNER = u(1), P = u(2), R1 = u(10), R2 = u(11), V1 = u(20), V2 = u(21);
const S1 = u(30), S2 = u(31), S3 = u(32);

const linea = (c: number[][]) => JSON.stringify({ type: "LineString", coordinates: c });

describe.runIf(!!process.env.TEST_DATABASE_URL)("la verifica del tracciato, sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM ps_shapes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_variant_stops WHERE variant_id IN (${V1}::uuid, ${V2}::uuid)`);
    await db.execute(sql`DELETE FROM ps_route_variants WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_stops WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_routes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_projects WHERE id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id = ${OWNER}::uuid`);
  };

  beforeAll(async () => {
    await pulisci();
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role) VALUES (${OWNER}::uuid, 'verifica-tracciato@prova.local', 'x', 'admin')`);
    await db.execute(sql`INSERT INTO ps_projects (id, owner_user_id, name) VALUES (${P}::uuid, ${OWNER}::uuid, 'Tracciati di prova')`);
    await db.execute(sql`INSERT INTO ps_routes (id, project_id, short_name) VALUES (${R1}::uuid, ${P}::uuid, '1'), (${R2}::uuid, ${P}::uuid, '2')`);
    await db.execute(sql`INSERT INTO ps_route_variants (id, project_id, route_id, name, code, direction) VALUES
      (${V1}::uuid, ${P}::uuid, ${R1}::uuid, 'disegnata', '1A', 0), (${V2}::uuid, ${P}::uuid, ${R2}::uuid, 'feed', '2A', 0)`);
    await db.execute(sql`INSERT INTO ps_stops (id, project_id, name, lat, lon) VALUES
      (${S1}::uuid, ${P}::uuid, 'Prima', 43.6000, 13.5000), (${S2}::uuid, ${P}::uuid, 'Seconda', 43.6000, 13.5030),
      (${S3}::uuid, ${P}::uuid, 'Terza', 43.6030, 13.5030)`);
    await db.execute(sql`INSERT INTO ps_variant_stops (variant_id, seq, stop_id) VALUES
      (${V1}::uuid, 1, ${S1}::uuid), (${V1}::uuid, 2, ${S2}::uuid), (${V1}::uuid, 3, ${S3}::uuid)`);
    await db.execute(sql`INSERT INTO ps_shapes (project_id, variant_id, geometry, distance_m) VALUES
      (${P}::uuid, ${V1}::uuid, ${linea([[13.5, 43.6], [13.5015, 43.6], [13.503, 43.6], [13.503, 43.603]])}::jsonb, 576),
      (${P}::uuid, ${V2}::uuid, ${linea([[13.5, 43.6], [13.5015, 43.6], [13.503, 43.6], [13.504, 43.601], [13.504, 43.602], [13.503, 43.603]])}::jsonb, 628)`);
  });

  afterAll(pulisci);

  it("segnala la retta e propone la linea che fa la strada", async () => {
    const app = appDiProva(router, utenteDiProva(OWNER, [], "admin"));
    const r = await request(app).get(`/api/planning-studio/projects/${P}/variants/${V1}/verifica-tracciato`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ linea: "1", codice: "1A", fermate: 3, tracciato: true, problemi: 1 });
    expect(r.body.tratti[0]).toMatchObject({ tratto: 1, da: "Prima", a: "Seconda", problema: null });
    expect(r.body.tratti[1]).toMatchObject({ tratto: 2, problema: "retta", retta: true });
    expect(r.body.tratti[1].suggerita).toMatchObject({ linea: "2", codice: "2A", retta: false });
  });

  it("la copia di lavoro dell'editor si controlla senza salvarla", async () => {
    const app = appDiProva(router, utenteDiProva(OWNER, [], "admin"));
    // Lo stesso percorso, ma l'operatore ha già ridisegnato il secondo tratto
    // sulla strada che curva: il controllo lo vede corretto.
    const r = await request(app).post(`/api/planning-studio/projects/${P}/variants/${V1}/verifica-tracciato`).send({
      fermate: [{ nome: "Prima", lat: 43.6, lon: 13.5 }, { nome: "Seconda", lat: 43.6, lon: 13.503 }, { nome: "Terza", lat: 43.603, lon: 13.503 }],
      tracciato: [[13.5, 43.6], [13.5015, 43.6], [13.503, 43.6], [13.504, 43.601], [13.504, 43.602], [13.503, 43.603]],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ linea: "1", fermate: 3, tracciato: true, problemi: 0 });
    // e quello salvato resta com'era
    const salvato = await request(app).get(`/api/planning-studio/projects/${P}/variants/${V1}/verifica-tracciato`);
    expect(salvato.body.problemi).toBe(1);
  });

  it("una copia di lavoro malformata si rifiuta", async () => {
    const app = appDiProva(router, utenteDiProva(OWNER, [], "admin"));
    const r = await request(app).post(`/api/planning-studio/projects/${P}/variants/${V1}/verifica-tracciato`)
      .send({ fermate: [{ lat: "x", lon: 13.5 }], tracciato: [] });
    expect(r.status).toBe(400);
  });

  it("una variante di un altro progetto non si legge", async () => {
    const app = appDiProva(router, utenteDiProva(OWNER, [], "admin"));
    const r = await request(app).get(`/api/planning-studio/projects/${P}/variants/${u(99)}/verifica-tracciato`);
    expect(r.status).toBe(404);
  });
});
