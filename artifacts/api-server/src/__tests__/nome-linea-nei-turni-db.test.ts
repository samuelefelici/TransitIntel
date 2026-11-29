/**
 * Il nome di una linea rinominata nei turni salvati, su un database vero
 * (TEST_DATABASE_URL; in CI come cerbero_app).
 *
 * Il progetto Planning ha la linea «19» (prima «12») e la «30». Il suo
 * progetto di esercizio ha due turni macchina sul feed sintetico F1 (uno con
 * un turno guida) e uno sul feed F2, dove un'altra linea si chiama ancora «12»:
 * quello si salta. Un progetto di esercizio di un altro progetto Planning ha
 * un turno con la sua linea «12»: non si tocca mai.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { nomeLineaNeiTurni } from "../lib/nome-linea-nei-turni-db";

const u = (n: number) => `c5e10000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OWNER = u(1), P = u(2), P_ALTRO = u(3), SP = u(5), SP_ALTRO = u(6);
const L19 = u(7), L30 = u(8), L_ALTRO = u(9);
const F1 = u(40), F2 = u(41);
const TM1 = u(10), TM2 = u(20), TM_F2 = u(30), TM_ALTRO = u(90);
const TG11 = u(11);

const corsa = (routeId: string, routeName: string, tripId: string) =>
  ({ type: "trip", tripId, routeId, routeName, departureTime: "07:00:00", arrivalTime: "07:30:00" });
const risultato = (routeId: string, nome: string) => ({
  shifts: [{ vehicleId: "1", trips: [corsa(routeId, nome, "t1"), corsa(L30, "30", "t2")] }],
  summary: { totalTrips: 2, totalVehicles: 1 },
  advisories: [{ description: `La linea ${nome} ha un capolinea senza sosta`, action: "Controlla" }],
});
const leggi = async (tabella: "service_program_scenarios" | "driver_shift_scenarios", id: string) => {
  const q = tabella === "service_program_scenarios"
    ? sql`SELECT result, input FROM service_program_scenarios WHERE id = ${id}::uuid`
    : sql`SELECT result, config FROM driver_shift_scenarios WHERE id = ${id}::uuid`;
  return (await db.execute<any>(q)).rows[0];
};
const nomeNelFeed = async (feed: string, route: string) =>
  (await db.execute<any>(sql`SELECT route_short_name AS n FROM gtfs_routes WHERE feed_id = ${feed}::uuid AND route_id = ${route}`)).rows[0]?.n;

describe.runIf(!!process.env.TEST_DATABASE_URL)("il nome di una linea nei turni salvati, sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM service_program_scenarios WHERE project_id IN (${SP}::uuid, ${SP_ALTRO}::uuid)`);
    await db.execute(sql`DELETE FROM project_activity_log WHERE project_id IN (${SP}::uuid, ${SP_ALTRO}::uuid)`);
    await db.execute(sql`DELETE FROM scheduling_projects WHERE id IN (${SP}::uuid, ${SP_ALTRO}::uuid)`);
    await db.execute(sql`DELETE FROM gtfs_routes WHERE feed_id IN (${F1}::uuid, ${F2}::uuid)`);
    await db.execute(sql`DELETE FROM gtfs_feeds WHERE id IN (${F1}::uuid, ${F2}::uuid)`);
    await db.execute(sql`DELETE FROM ps_routes WHERE project_id IN (${P}::uuid, ${P_ALTRO}::uuid)`);
    await db.execute(sql`DELETE FROM ps_projects WHERE id IN (${P}::uuid, ${P_ALTRO}::uuid)`);
    await db.execute(sql`DELETE FROM users WHERE id = ${OWNER}::uuid`);
  };

  beforeAll(async () => {
    await pulisci();
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role) VALUES (${OWNER}::uuid, 'nome-linea@prova.local', 'x', 'admin')`);
    await db.execute(sql`INSERT INTO ps_projects (id, owner_user_id, name) VALUES
      (${P}::uuid, ${OWNER}::uuid, 'Linea rinominata'), (${P_ALTRO}::uuid, ${OWNER}::uuid, 'Un altro progetto')`);
    await db.execute(sql`INSERT INTO ps_routes (id, project_id, short_name, long_name) VALUES
      (${L19}::uuid, ${P}::uuid, '19', 'LINEA 19 CENTRO - OSPEDALE'),
      (${L30}::uuid, ${P}::uuid, '30', 'LINEA 30 STAZIONE - PORTO'),
      (${L_ALTRO}::uuid, ${P_ALTRO}::uuid, '12', 'LINEA 12 DI UN ALTRO PROGETTO')`);
    await db.execute(sql`INSERT INTO gtfs_feeds (id, filename) VALUES
      (${F1}::uuid, 'ps-nome-linea-1.synthetic'), (${F2}::uuid, 'ps-nome-linea-2.synthetic')`);
    await db.execute(sql`INSERT INTO gtfs_routes (feed_id, route_id, route_short_name, route_long_name) VALUES
      (${F1}::uuid, ${L19}, '12', 'LINEA 12  CENTRO - OSPEDALE'), (${F1}::uuid, ${L30}, '30', 'LINEA 30 STAZIONE - PORTO'),
      (${F2}::uuid, ${L19}, '12', 'LINEA 12  CENTRO - OSPEDALE'), (${F2}::uuid, 'vecchia', '12', 'UN''ALTRA LINEA 12')`);
    await db.execute(sql`INSERT INTO scheduling_projects (id, owner_user_id, name, planning_studio_project_id, feed_id) VALUES
      (${SP}::uuid, ${OWNER}::uuid, 'Festivo', ${P}::uuid, ${F1}::uuid),
      (${SP_ALTRO}::uuid, ${OWNER}::uuid, 'Altro', ${P_ALTRO}::uuid, NULL)`);
    for (const [id, sp, feed, route] of [[TM1, SP, F1, L19], [TM2, SP, F1, L19], [TM_F2, SP, F2, L19], [TM_ALTRO, SP_ALTRO, null, L_ALTRO]] as const) {
      await db.execute(sql`INSERT INTO service_program_scenarios (id, name, date, feed_id, input, result, project_id, owner_user_id)
        VALUES (${id}::uuid, ${`giro ${id.slice(-2)}`}, '20260920', ${feed}::uuid,
                ${JSON.stringify({ routes: [{ routeId: route, vehicleType: "12m" }] })}::jsonb,
                ${JSON.stringify(risultato(route, "12"))}::jsonb, ${sp}::uuid, ${OWNER}::uuid)`);
    }
    await db.execute(sql`INSERT INTO driver_shift_scenarios (id, service_program_scenario_id, name, result, config, project_id, owner_user_id)
      VALUES (${TG11}::uuid, ${TM1}::uuid, 'turni 11',
              ${JSON.stringify({ driverShifts: [{ driverId: "A001", riprese: [{ trips: [corsa(L19, "12", "t1")] }] }], dutyList: [{ pieces: [{ lines: ["12", "30"] }] }] })}::jsonb,
              NULL, ${SP}::uuid, ${OWNER}::uuid)`);
  });

  afterAll(pulisci);

  const sempre = async () => true;

  it("l'anteprima dice cosa cambierebbe e non scrive niente", async () => {
    const e = await nomeLineaNeiTurni(P, L19, { nomePrima: "12", nomeLungoPrima: "LINEA 12  CENTRO - OSPEDALE" }, sempre);
    if (!e.ok) throw new Error(e.errore);
    expect(e.applicato).toBe(false);
    expect(e.linea).toMatchObject({ prima: "12", dopo: "19", lungoDopo: "LINEA 19 CENTRO - OSPEDALE" });
    expect(e.esaminati).toEqual({ turniMacchina: 3, turniGuida: 1 });
    expect(e.turniMacchina.map(s => s.id).sort()).toEqual([TM1, TM2].sort());
    expect(e.turniMacchina.every(s => s.cambi === 1 && s.citazioni === 1)).toBe(true);
    expect(e.turniGuida).toEqual([expect.objectContaining({ id: TG11, cambi: 2 })]);
    expect(e.saltati).toEqual([`giro ${TM_F2.slice(-2)}`]);
    expect(e.feed).toBe(1);
    expect(e.dove).toMatchObject({ "shifts[].trips[].routeName": 2 });
    expect((await leggi("service_program_scenarios", TM1)).result.shifts[0].trips[0].routeName).toBe("12");
    expect(await nomeNelFeed(F1, L19)).toBe("12");
  });

  it("applica: le etichette e il feed, nient'altro; il resto resta com'era", async () => {
    const e = await nomeLineaNeiTurni(P, L19, { nomePrima: "12", nomeLungoPrima: "LINEA 12  CENTRO - OSPEDALE", applica: true }, sempre);
    if (!e.ok) throw new Error(e.errore);
    expect(e.applicato).toBe(true);
    const tm1 = await leggi("service_program_scenarios", TM1);
    expect(tm1.result.shifts[0].trips).toEqual([corsa(L19, "19", "t1"), corsa(L30, "30", "t2")]);
    expect(tm1.result.summary).toEqual({ totalTrips: 2, totalVehicles: 1 });
    expect(tm1.result.advisories[0].description).toBe("La linea 12 ha un capolinea senza sosta");
    expect(tm1.input).toEqual({ routes: [{ routeId: L19, vehicleType: "12m" }] });
    const tg = await leggi("driver_shift_scenarios", TG11);
    expect(tg.result.driverShifts[0].riprese[0].trips[0].routeName).toBe("19");
    expect(tg.result.dutyList[0].pieces[0].lines).toEqual(["19", "30"]);
    expect(tg.config).toBeNull();
    // il feed ambiguo e l'altro progetto non si toccano
    expect((await leggi("service_program_scenarios", TM_F2)).result.shifts[0].trips[0].routeName).toBe("12");
    expect((await leggi("service_program_scenarios", TM_ALTRO)).result.shifts[0].trips[0].routeName).toBe("12");
    expect(await nomeNelFeed(F1, L19)).toBe("19");
    expect(await nomeNelFeed(F1, L30)).toBe("30");
    expect(await nomeNelFeed(F2, L19)).toBe("12");
    // rifatto: niente più da cambiare
    const ancora = await nomeLineaNeiTurni(P, L19, { nomePrima: "12" }, sempre);
    if (!ancora.ok) throw new Error(ancora.errore);
    expect(ancora.turniMacchina).toEqual([]);
    expect(ancora.turniGuida).toEqual([]);
    expect(ancora.feed).toBe(0);
  });

  it("i progetti di esercizio dove non si scrive restano; gli errori non scrivono", async () => {
    const no = await nomeLineaNeiTurni(P, L19, { nomePrima: "12" }, async () => false);
    if (!no.ok) throw new Error(no.errore);
    expect(no.nonModificabili).toEqual(["Festivo"]);
    expect(no.esaminati).toEqual({ turniMacchina: 0, turniGuida: 0 });
    expect(await nomeLineaNeiTurni(P, L19, { nomePrima: "19" }, sempre)).toMatchObject({ ok: false, stato: 400 });
    expect(await nomeLineaNeiTurni(P, L19, { nomePrima: "30" }, sempre)).toMatchObject({ ok: false, stato: 409 });
    expect(await nomeLineaNeiTurni(P, L_ALTRO, { nomePrima: "12" }, sempre)).toMatchObject({ ok: false, stato: 404 });
    expect(await nomeLineaNeiTurni(P, L19, {}, sempre)).toMatchObject({ ok: false, stato: 400 });
  });
});
