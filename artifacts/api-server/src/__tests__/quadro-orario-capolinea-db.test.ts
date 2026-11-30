/**
 * Il quadro orario di una linea dice, per ogni corsa, il percorso (variante e
 * codice percorso) e i capolinea veri: la prima e l'ultima fermata servite,
 * nell'ordine di stop_seq. È quello che serve per confrontare una linea con i
 * cartellini senza rileggere ogni passaggio (TEST_DATABASE_URL; in CI come
 * cerbero_app).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import router from "../routes/planning-studio-timetables";
import { appDiProva, utenteDiProva } from "./helpers/app-di-prova";

const u = (n: number) => `c5e30000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OWNER = u(1), P = u(2), R = u(10), VA = u(20), VR = u(21);
const S1 = u(30), S2 = u(31), S3 = u(32);
const TA = u(40), TR = u(41);

describe.runIf(!!process.env.TEST_DATABASE_URL)("il quadro orario con percorso e capolinea, sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM ps_stop_times WHERE trip_id IN (${TA}::uuid, ${TR}::uuid)`);
    await db.execute(sql`DELETE FROM ps_trips WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_route_variants WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_stops WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_routes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_projects WHERE id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id = ${OWNER}::uuid`);
  };

  beforeAll(async () => {
    await pulisci();
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role) VALUES (${OWNER}::uuid, 'quadro-capolinea@prova.local', 'x', 'admin')`);
    await db.execute(sql`INSERT INTO ps_projects (id, owner_user_id, name) VALUES (${P}::uuid, ${OWNER}::uuid, 'Quadro di prova')`);
    await db.execute(sql`INSERT INTO ps_routes (id, project_id, short_name) VALUES (${R}::uuid, ${P}::uuid, '1')`);
    await db.execute(sql`INSERT INTO ps_route_variants (id, project_id, route_id, name, code, direction) VALUES
      (${VA}::uuid, ${P}::uuid, ${R}::uuid, 'andata', '1A', 0), (${VR}::uuid, ${P}::uuid, ${R}::uuid, 'ritorno', NULL, 1)`);
    await db.execute(sql`INSERT INTO ps_stops (id, project_id, name, lat, lon) VALUES
      (${S1}::uuid, ${P}::uuid, 'Capolinea nord', 43.60, 13.50), (${S2}::uuid, ${P}::uuid, 'In mezzo', 43.61, 13.51),
      (${S3}::uuid, ${P}::uuid, 'Capolinea sud', 43.62, 13.52)`);
    await db.execute(sql`INSERT INTO ps_trips (id, project_id, route_id, variant_id, direction) VALUES
      (${TA}::uuid, ${P}::uuid, ${R}::uuid, ${VA}::uuid, 0), (${TR}::uuid, ${P}::uuid, ${R}::uuid, ${VR}::uuid, 1)`);
    await db.execute(sql`INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time) VALUES
      (${TA}::uuid, 1, ${S1}::uuid, '07:00:00', '07:00:00'), (${TA}::uuid, 2, ${S2}::uuid, '07:10:00', '07:10:00'),
      (${TA}::uuid, 3, ${S3}::uuid, '07:20:00', '07:20:00'),
      (${TR}::uuid, 1, ${S3}::uuid, '08:00:00', '08:00:00'), (${TR}::uuid, 2, ${S1}::uuid, '08:20:00', '08:20:00')`);
  });

  afterAll(pulisci);

  it("ogni corsa porta variante, codice percorso, prima e ultima fermata", async () => {
    const app = appDiProva(router, utenteDiProva(OWNER, [], "admin"));
    const r = await request(app).get(`/api/planning-studio/${P}/timetables/route/${R}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const per = Object.fromEntries((r.body.trips as any[]).map((t) => [t.tripId, t]));
    expect(per[TA]).toMatchObject({ variantId: VA, variantCode: "1A", firstStopName: "Capolinea nord", lastStopName: "Capolinea sud" });
    expect(per[TR]).toMatchObject({ variantId: VR, variantCode: null, firstStopName: "Capolinea sud", lastStopName: "Capolinea nord" });
  });
});
