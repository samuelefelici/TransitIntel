/**
 * Il Confronto Scenari a piani su un database vero (TEST_DATABASE_URL; in CI
 * come cerbero_app): la pianificazione di un piano viene dalle corse dei suoi
 * turni in Planning Studio, non dal feed GTFS del progetto (che qui non c'è).
 *
 * Il progetto ha due linee; i turni macchina coprono due corse su tre (una
 * per linea). La fermata in mezzo la servono tutte e due le linee: è di
 * interscambio. Una sezione di censimento sta a due passi dalla prima fermata.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import router from "../lib/planning-compare";
import { appDiProva, utenteDiProva } from "./helpers/app-di-prova";

const u = (n: number) => `c5e20000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OWNER = u(1), P = u(2), UDP = u(3), SP = u(4), TM = u(5);
const R1 = u(10), R2 = u(11), V1 = u(20), V2 = u(21);
const S1 = u(30), S2 = u(31), S3 = u(32);
const T1 = u(40), T2 = u(41), T3 = u(42);
const CENSO = u(50);

describe.runIf(!!process.env.TEST_DATABASE_URL)("il confronto a piani, sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM census_sections WHERE id = ${CENSO}::uuid`);
    await db.execute(sql`DELETE FROM service_program_scenarios WHERE project_id = ${SP}::uuid`);
    await db.execute(sql`DELETE FROM scheduling_projects WHERE id = ${SP}::uuid`);
    await db.execute(sql`DELETE FROM ps_stop_times WHERE trip_id IN (${T1}::uuid, ${T2}::uuid, ${T3}::uuid)`);
    await db.execute(sql`DELETE FROM ps_trips WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_shapes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_route_variants WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_stops WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_routes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_validity_units WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_projects WHERE id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id = ${OWNER}::uuid`);
  };

  beforeAll(async () => {
    await pulisci();
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role) VALUES (${OWNER}::uuid, 'confronto-piani@prova.local', 'x', 'admin')`);
    await db.execute(sql`INSERT INTO ps_projects (id, owner_user_id, name) VALUES (${P}::uuid, ${OWNER}::uuid, 'Piani di prova')`);
    await db.execute(sql`INSERT INTO ps_routes (id, project_id, short_name) VALUES (${R1}::uuid, ${P}::uuid, '1'), (${R2}::uuid, ${P}::uuid, '2')`);
    await db.execute(sql`INSERT INTO ps_route_variants (id, project_id, route_id, name) VALUES
      (${V1}::uuid, ${P}::uuid, ${R1}::uuid, 'uno'), (${V2}::uuid, ${P}::uuid, ${R2}::uuid, 'due')`);
    await db.execute(sql`INSERT INTO ps_shapes (project_id, variant_id, geometry, distance_m) VALUES
      (${P}::uuid, ${V1}::uuid, '{"type":"LineString","coordinates":[]}'::jsonb, 4000),
      (${P}::uuid, ${V2}::uuid, '{"type":"LineString","coordinates":[]}'::jsonb, 6000)`);
    await db.execute(sql`INSERT INTO ps_stops (id, project_id, name, lat, lon) VALUES
      (${S1}::uuid, ${P}::uuid, 'Prima', 43.60, 13.50), (${S2}::uuid, ${P}::uuid, 'In mezzo', 43.61, 13.51),
      (${S3}::uuid, ${P}::uuid, 'Ultima', 43.62, 13.52)`);
    await db.execute(sql`INSERT INTO ps_trips (id, project_id, route_id, variant_id) VALUES
      (${T1}::uuid, ${P}::uuid, ${R1}::uuid, ${V1}::uuid), (${T2}::uuid, ${P}::uuid, ${R2}::uuid, ${V2}::uuid),
      (${T3}::uuid, ${P}::uuid, ${R1}::uuid, ${V1}::uuid)`);
    await db.execute(sql`INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time) VALUES
      (${T1}::uuid, 1, ${S1}::uuid, '07:00:00', '07:00:00'), (${T1}::uuid, 2, ${S2}::uuid, '07:10:00', '07:10:00'),
      (${T2}::uuid, 1, ${S2}::uuid, '08:00:00', '08:00:00'), (${T2}::uuid, 2, ${S3}::uuid, '08:15:00', '08:15:00'),
      (${T3}::uuid, 1, ${S1}::uuid, '09:00:00', '09:00:00'), (${T3}::uuid, 2, ${S3}::uuid, '09:20:00', '09:20:00')`);
    await db.execute(sql`INSERT INTO ps_validity_units (id, project_id, validity_id, name, trip_ids) VALUES
      (${UDP}::uuid, ${P}::uuid, 'v-festivo', 'Festivo', '[]'::jsonb)`);
    await db.execute(sql`INSERT INTO scheduling_projects (id, owner_user_id, name, planning_studio_project_id, validity_unit_id) VALUES
      (${SP}::uuid, ${OWNER}::uuid, 'Festivo', ${P}::uuid, ${UDP}::uuid)`);
    const risultato = { summary: { totalVehicles: 1 }, shifts: [{ vehicleType: "12m", totalDeadheadKm: 0, trips: [
      { type: "trip", tripId: T1, routeName: "1", departureMin: 420, arrivalMin: 430 },
      { type: "trip", tripId: T2, routeName: "2", departureMin: 480, arrivalMin: 495 },
    ] }] };
    await db.execute(sql`INSERT INTO service_program_scenarios (id, name, date, input, result, project_id, owner_user_id)
      VALUES (${TM}::uuid, 'giro di prova', '20261129', '{}'::jsonb, ${JSON.stringify(risultato)}::jsonb, ${SP}::uuid, ${OWNER}::uuid)`);
    // una sezione di censimento a ~100 m dalla prima fermata
    await db.execute(sql`INSERT INTO census_sections (id, istat_code, centroid_lat, centroid_lng, population)
      VALUES (${CENSO}::uuid, '042002000001', 43.6009, 13.5001, 120)`);
  });

  afterAll(pulisci);

  it("la pianificazione viene dalle corse dei turni, senza il feed del progetto", async () => {
    const app = appDiProva(router, utenteDiProva(OWNER, [], "admin"));
    const chiave = `${P}:${TM}`;
    const r = await request(app).get(`/api/planning/compare-piani?p=${encodeURIComponent(chiave)}&p=${encodeURIComponent(chiave + ":")}`);
    // due volte lo stesso piano non è un errore del server: si guarda il primo
    expect(r.status).toBe(200);
    const a = r.body.piani[0];
    expect(a.pianificazioneDa).toBe("corse");
    expect(a.materialized).toBe(true);
    expect(a.planning).toMatchObject({ routes: 2, trips: 2, stops: 3, interchangeStops: 1, networkKm: 10 });
    expect(a.planning.coveredPopulation).toBeGreaterThanOrEqual(120);
    expect(a.metriche.corse).toBe(2);
    expect(a.metriche.kmLinea).toBe(10);
  });
});
