/**
 * L'orario-percorso delle corse di un piano, su un database vero
 * (TEST_DATABASE_URL; in CI come cerbero_app).
 *
 * Una linea A→B→C: l'orario dà 5′ + 5′, le ultime domeniche i bus hanno fatto
 * 6′ fra A e B; fra B e C non c'è nessun passaggio. Una corsa che non è nel
 * piano non conta.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { orarioPercorsoDelPiano } from "../lib/orario-percorso-db";
import { tipoDelGiorno } from "../lib/percorrenze-reali";
import { giornataOggi } from "../lib/service-day";

const u = (n: number) => `d4900000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ADMIN = u(1), P = u(2), L = u(3), V = u(4), SA = u(6), SB = u(7), SC = u(8);
const T1 = u(20), T2 = u(21), FUORI = u(22);

/** le ultime sei giornate festive prima di oggi */
const festivi = (() => {
  const out: string[] = [];
  let t = new Date(`${giornataOggi()}T12:00:00Z`).getTime() - 86_400_000;
  while (out.length < 6) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (tipoDelGiorno(d) === "festivo") out.push(d);
    t -= 86_400_000;
  }
  return out;
})();

describe.runIf(!!process.env.TEST_DATABASE_URL)("orario-percorso del piano, sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM caronte.stop_transits WHERE stop_id LIKE 'orp-%'`);
    await db.execute(sql`DELETE FROM ps_stop_times WHERE trip_id IN (${T1}::uuid, ${T2}::uuid, ${FUORI}::uuid)`);
    await db.execute(sql`DELETE FROM ps_trips WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_stops WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_route_variants WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_routes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_projects WHERE id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id = ${ADMIN}::uuid`);
  };

  beforeAll(async () => {
    await pulisci();
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role) VALUES (${ADMIN}::uuid, 'orario-percorso@prova.local', 'x', 'admin')`);
    await db.execute(sql`INSERT INTO ps_projects (id, owner_user_id, name) VALUES (${P}::uuid, ${ADMIN}::uuid, 'Orario-percorso')`);
    await db.execute(sql`INSERT INTO ps_routes (id, project_id, short_name, color) VALUES (${L}::uuid, ${P}::uuid, '5', 'FF9900')`);
    await db.execute(sql`INSERT INTO ps_route_variants (id, project_id, route_id, name, direction) VALUES
      (${V}::uuid, ${P}::uuid, ${L}::uuid, 'Andata', 0)`);
    await db.execute(sql`INSERT INTO ps_stops (id, project_id, name, lat, lon, gtfs_id) VALUES
      (${SA}::uuid, ${P}::uuid, 'Capolinea Nord', 43.60, 13.50, 'orp-A'),
      (${SB}::uuid, ${P}::uuid, 'Piazza Centrale', 43.61, 13.51, 'orp-B'),
      (${SC}::uuid, ${P}::uuid, 'Capolinea Sud', 43.62, 13.52, 'orp-C')`);
    for (const t of [T1, T2, FUORI]) {
      await db.execute(sql`INSERT INTO ps_trips (id, project_id, route_id, variant_id, direction) VALUES
        (${t}::uuid, ${P}::uuid, ${L}::uuid, ${V}::uuid, 0)`);
    }
    await db.execute(sql`INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time) VALUES
      (${T1}::uuid, 1, ${SA}::uuid, '08:00:00', '08:00:00'), (${T1}::uuid, 2, ${SB}::uuid, '08:05:00', '08:05:00'),
      (${T1}::uuid, 3, ${SC}::uuid, '08:10:00', '08:10:00'),
      (${T2}::uuid, 1, ${SA}::uuid, '09:00:00', '09:00:00'), (${T2}::uuid, 2, ${SB}::uuid, '09:05:00', '09:05:00'),
      (${T2}::uuid, 3, ${SC}::uuid, '09:10:00', '09:10:00'),
      (${FUORI}::uuid, 1, ${SA}::uuid, '10:00:00', '10:00:00'), (${FUORI}::uuid, 2, ${SB}::uuid, '10:30:00', '10:30:00'),
      (${FUORI}::uuid, 3, ${SC}::uuid, '10:31:00', '10:31:00')`);
    for (const [i, d] of festivi.entries()) {
      const v = `orp-v${i}`;
      await db.execute(sql`INSERT INTO caronte.stop_transits (trip_id, route_id, vehicle_id, stop_id, stop_seq, actual_ts, source) VALUES
        ('orp-T1', 'orp-L', ${v}, 'orp-A', 1, (${d}::date + time '08:00') AT TIME ZONE 'Europe/Rome', 'siri'),
        ('orp-T1', 'orp-L', ${v}, 'orp-B', 2, (${d}::date + time '08:06') AT TIME ZONE 'Europe/Rome', 'siri')`);
    }
  });
  afterAll(pulisci);

  it("le corse del piano, il reale dove c'è e l'orario dove manca", async () => {
    const o = await orarioPercorsoDelPiano(P, [T1, T2, "non-un-id"], "festivo", { feedId: null });
    expect(o.osservazione).toMatchObject({ tipoGiorno: "festivo", disponibile: true });
    expect(o.osservazione.transiti).toBe(6);
    expect(o.versi).toHaveLength(1);
    const [v] = o.versi;
    expect(v).toMatchObject({
      linea: "5", colore: "#ff9900", direzione: 0, variante: "Andata", corse: 2,
      da: "Capolinea Nord", a: "Capolinea Sud",
      progTotS: 600, realeTotS: 660, scartoS: 60, coperturaPct: 50,
    });
    expect(v.punti.map(p => [p.progS, p.realeS, p.osservato])).toEqual([[0, 0, true], [300, 360, true], [600, 660, false]]);
  });

  it("senza corse del piano non legge niente", async () => {
    const o = await orarioPercorsoDelPiano(P, [], "festivo", { feedId: null });
    expect(o.versi).toEqual([]);
  });
});
