/**
 * Gli orari di oggi nei turni salvati, su un database vero (TEST_DATABASE_URL;
 * in CI come cerbero_app).
 *
 * Il progetto Planning ha due corse: l'andata arriva ora 08:24:30 (prima
 * 08:25:16) e il ritorno finisce a NODO NUOVO alle 08:47 (prima a NODO
 * VECCHIO alle 08:54:57). Il progetto di esercizio ha un turni macchina con il
 * suo turno guida, e un turni macchina IN ESERCIZIO che non si tocca. La
 * verifica normativa è finta: qui si prova il database, non il motore.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { orariNeiTurni } from "../lib/orari-nei-turni-db";

const u = (n: number) => `0da10000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OWNER = u(1), P = u(2), SP = u(3), L = u(4), V = u(5), S_NUOVO = u(6), S_EST = u(7);
const T1 = u(10), T2 = u(11);
const TM = u(20), TG = u(21), TM_OP = u(30);

const turnoMacchina = () => ({
  summary: { totalServiceHours: 0.9, efficiency: 70 },
  shifts: [{
    vehicleId: "V1", startMin: 465, endMin: 545, totalServiceMin: 56, totalDeadheadMin: 20,
    trips: [
      { type: "deadhead", tripId: "", depotLeg: "out", departureTime: "07:45", arrivalTime: "07:55", departureMin: 465, arrivalMin: 475, firstStopName: "Deposito", lastStopName: "NODO VECCHIO" },
      { type: "trip", tripId: T1, routeName: "44", departureTime: "07:55:00", arrivalTime: "08:25:16", departureMin: 475, arrivalMin: 505, firstStopName: "NODO VECCHIO", lastStopName: "CAPOLINEA EST" },
      { type: "trip", tripId: T2, routeName: "44", departureTime: "08:28:00", arrivalTime: "08:54:57", departureMin: 508, arrivalMin: 534, firstStopName: "CAPOLINEA EST", lastStopName: "NODO VECCHIO" },
      { type: "deadhead", tripId: "", depotLeg: "in", departureTime: "08:54", arrivalTime: "09:05", departureMin: 534, arrivalMin: 545, firstStopName: "NODO VECCHIO", lastStopName: "Deposito" },
    ],
  }],
});
const turniGuida = () => ({
  summary: { totalWorkHours: 1.5, avgWorkMin: 90 },
  driverShifts: [{
    driverId: "G1", type: "intero", workMin: 90, nastroMin: 90,
    riprese: [{
      startMin: 463, endMin: 545, serviceStartMin: 475, serviceEndMin: 534, workMin: 82,
      transferToStop: "NODO VECCHIO", lastStop: "NODO VECCHIO",
      trips: [
        { tripId: T1, departureTime: "07:55:00", arrivalTime: "08:25:16", departureMin: 475, arrivalMin: 505, firstStopName: "NODO VECCHIO", lastStopName: "CAPOLINEA EST", vehicleId: "V1" },
        { tripId: T2, departureTime: "08:28:00", arrivalTime: "08:54:57", departureMin: 508, arrivalMin: 534, firstStopName: "CAPOLINEA EST", lastStopName: "NODO VECCHIO", vehicleId: "V1" },
      ],
    }],
  }],
});
const leggi = async (tabella: "service_program_scenarios" | "driver_shift_scenarios", id: string) => {
  const q = tabella === "service_program_scenarios"
    ? sql`SELECT result FROM service_program_scenarios WHERE id = ${id}::uuid`
    : sql`SELECT result FROM driver_shift_scenarios WHERE id = ${id}::uuid`;
  return (await db.execute<any>(q)).rows[0]?.result;
};

describe.runIf(!!process.env.TEST_DATABASE_URL)("gli orari di oggi nei turni salvati, sul database", () => {
  const pulisci = async () => {
    await db.execute(sql`DELETE FROM service_program_scenarios WHERE project_id = ${SP}::uuid`);
    await db.execute(sql`DELETE FROM project_activity_log WHERE project_id = ${SP}::uuid`);
    await db.execute(sql`DELETE FROM scheduling_projects WHERE id = ${SP}::uuid`);
    await db.execute(sql`DELETE FROM ps_trips WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_route_variants WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_stops WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_routes WHERE project_id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM ps_projects WHERE id = ${P}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id = ${OWNER}::uuid`);
  };

  beforeAll(async () => {
    await pulisci();
    await db.execute(sql`INSERT INTO users (id, email, password_hash, role) VALUES (${OWNER}::uuid, 'orari-turni@prova.local', 'x', 'admin')`);
    await db.execute(sql`INSERT INTO ps_projects (id, owner_user_id, name) VALUES (${P}::uuid, ${OWNER}::uuid, 'Orari nei turni')`);
    await db.execute(sql`INSERT INTO ps_routes (id, project_id, short_name, long_name) VALUES (${L}::uuid, ${P}::uuid, '44', 'LINEA 44')`);
    await db.execute(sql`INSERT INTO ps_route_variants (id, project_id, route_id, name) VALUES (${V}::uuid, ${P}::uuid, ${L}::uuid, 'andata')`);
    await db.execute(sql`INSERT INTO ps_stops (id, project_id, name, lat, lon) VALUES
      (${S_NUOVO}::uuid, ${P}::uuid, 'NODO NUOVO', 43.6, 13.5), (${S_EST}::uuid, ${P}::uuid, 'CAPOLINEA EST', 43.55, 13.55)`);
    await db.execute(sql`INSERT INTO ps_trips (id, project_id, route_id, variant_id, direction) VALUES
      (${T1}::uuid, ${P}::uuid, ${L}::uuid, ${V}::uuid, 0), (${T2}::uuid, ${P}::uuid, ${L}::uuid, ${V}::uuid, 1)`);
    await db.execute(sql`INSERT INTO ps_stop_times (trip_id, stop_seq, stop_id, arrival_time, departure_time) VALUES
      (${T1}::uuid, 1, ${S_NUOVO}::uuid, '07:55:00', '07:55:00'), (${T1}::uuid, 2, ${S_EST}::uuid, '08:24:30', '08:24:30'),
      (${T2}::uuid, 1, ${S_EST}::uuid, '08:28:00', '08:28:00'), (${T2}::uuid, 2, ${S_NUOVO}::uuid, '08:47:00', '08:47:00')`);
    await db.execute(sql`INSERT INTO scheduling_projects (id, owner_user_id, name, planning_studio_project_id)
      VALUES (${SP}::uuid, ${OWNER}::uuid, 'Festivo', ${P}::uuid)`);
    for (const [id, op] of [[TM, false], [TM_OP, true]] as const) {
      await db.execute(sql`INSERT INTO service_program_scenarios (id, name, date, input, result, project_id, owner_user_id, is_operational)
        VALUES (${id}::uuid, ${op ? "in esercizio" : "festivo 337"}, '20261129', '{}'::jsonb, ${JSON.stringify(turnoMacchina())}::jsonb,
                ${SP}::uuid, ${OWNER}::uuid, ${op})`);
    }
    await db.execute(sql`INSERT INTO driver_shift_scenarios (id, service_program_scenario_id, name, result, config, project_id, owner_user_id)
      VALUES (${TG}::uuid, ${TM}::uuid, '32 interi', ${JSON.stringify(turniGuida())}::jsonb, NULL, ${SP}::uuid, ${OWNER}::uuid)`);
  });

  afterAll(pulisci);

  const sempre = async () => true;
  const verificati: string[][] = [];
  const verificaFinta = async (shifts: any[]) => {
    verificati.push(shifts.map(s => String(s.driverId)));
    return Object.fromEntries(shifts.map(s => [s.driverId, {
      type: "intero", bdsValidation: { valid: true, violations: [] }, nastroMin: 84, workMin: 84, interruptionMin: 0,
      nastroStartMin: 463, nastroEndMin: 547, preTurnoMin: 12, transferMin: 0, transferBackMin: 10,
    }]));
  };

  it("l'anteprima dice cosa cambia e cosa resta fermo, e non scrive niente", async () => {
    const e = await orariNeiTurni(P, {}, sempre, verificaFinta);
    if (!e.ok) throw new Error(e.errore);
    expect(e.applicato).toBe(false);
    expect(e.esaminati).toEqual({ turniMacchina: 2, turniGuida: 1 });
    expect(e.aggiornati).toEqual([expect.objectContaining({ id: TM, corse: 2, vetture: ["V1"] })]);
    // la verifica (finta) dice 1h24 di nastro e lavoro: il turno salvato ne aveva 1h30
    expect(e.aggiornati[0].turniGuida).toEqual([expect.objectContaining({ id: TG, corse: 2, turni: ["G1"], riallineati: [],
      verifica: [expect.objectContaining({ codice: "G1", tipoPrima: "intero", tipoDopo: "intero", nastroPrima: 90, nastroDopo: 84, lavoroPrima: 90, lavoroDopo: 84 })] })]);
    expect(e.fermi).toEqual([expect.objectContaining({ id: TM_OP, motivo: expect.stringContaining("in esercizio") })]);
    expect((await leggi("service_program_scenarios", TM)).shifts[0].trips[2].arrivalTime).toBe("08:54:57");
  });

  it("applica: corse, rientro, ripresa e verifica nei turni; quello in esercizio resta com'era", async () => {
    const e = await orariNeiTurni(P, { applica: true }, sempre, verificaFinta);
    if (!e.ok) throw new Error(e.errore);
    expect(e.applicato).toBe(true);
    const tm = await leggi("service_program_scenarios", TM);
    expect(tm.shifts[0].trips[1]).toMatchObject({ arrivalTime: "08:24:30", arrivalMin: 504, firstStopName: "NODO NUOVO" });
    expect(tm.shifts[0].trips[2]).toMatchObject({ arrivalTime: "08:47:00", arrivalMin: 527, lastStopName: "NODO NUOVO" });
    expect(tm.shifts[0].trips[3]).toMatchObject({ departureMin: 527, arrivalMin: 538, firstStopName: "NODO NUOVO" });
    const tg = await leggi("driver_shift_scenarios", TG);
    const g1 = tg.driverShifts[0];
    expect(g1.riprese[0]).toMatchObject({ serviceEndMin: 527, endMin: 538, lastStop: "NODO NUOVO", transferToStop: "NODO NUOVO" });
    expect(g1).toMatchObject({ workMin: 84, work: "1h24", nastroEnd: "09:07" });
    expect(tg.summary.totalWorkHours).toBe(1.4);
    expect((await leggi("service_program_scenarios", TM_OP)).shifts[0].trips[2].arrivalTime).toBe("08:54:57");
    // rifatto: già allineato, niente da scrivere
    const ancora = await orariNeiTurni(P, {}, sempre, verificaFinta);
    if (!ancora.ok) throw new Error(ancora.errore);
    expect(ancora.aggiornati).toEqual([]);
    expect(ancora.giaAllineati).toContain("festivo 337");
  });

  it("corse uguali, ma lavoro diverso dal motore e una presa prima del rilascio: si riallinea il turno guida, non il turni macchina", async () => {
    const tg = await leggi("driver_shift_scenarios", TG);
    tg.driverShifts[0].workMin = 70;
    tg.driverShifts[0].handovers = [{ vehicleId: "V1", atMin: 527, atTime: "08:47", takenMin: 526, takenTime: "08:46", unattendedMin: 0,
      atStop: "NODO NUOVO", role: "outgoing", otherDriver: "G2", kind: "inline", description: "x", detail: "x",
      label: "08:47 · In NODO NUOVO lascia la vettura V1 al turno G2" }];
    tg.driverShifts[0].vehicleHandoverLabels = ["08:47 · In NODO NUOVO lascia la vettura V1 al turno G2"];
    await db.execute(sql`UPDATE driver_shift_scenarios SET result = ${JSON.stringify(tg)}::jsonb WHERE id = ${TG}::uuid`);
    const tmPrima = JSON.stringify(await leggi("service_program_scenarios", TM));

    const e = await orariNeiTurni(P, {}, sempre, verificaFinta);
    if (!e.ok) throw new Error(e.errore);
    expect(e.aggiornati).toEqual([expect.objectContaining({ id: TM, corse: 0 })]);
    expect(e.aggiornati[0].turniGuida).toEqual([expect.objectContaining({ id: TG, corse: 0, turni: ["G1"], riallineati: ["G1"] })]);
    expect(e.aggiornati[0].turniGuida[0].verifica).toEqual([expect.objectContaining({ codice: "G1", lavoroPrima: 70, lavoroDopo: 84 })]);
    expect(e.aggiornati[0].esempi.some(x => x.includes("turno G1: corse uguali") && x.includes("lavoro 1:10 → 1:24"))).toBe(true);

    const a = await orariNeiTurni(P, { applica: true }, sempre, verificaFinta);
    if (!a.ok) throw new Error(a.errore);
    const g1 = (await leggi("driver_shift_scenarios", TG)).driverShifts[0];
    expect(g1.workMin).toBe(84);
    expect(g1.handovers[0]).toMatchObject({ atMin: 527, takenMin: 527, takenTime: "08:47", unattendedMin: 0 });
    expect(g1.vehicleHandoverLabels).toEqual([g1.handovers[0].label]);
    // il turni macchina non si riscrive: le corse sono le stesse
    expect(JSON.stringify(await leggi("service_program_scenarios", TM))).toBe(tmPrima);
    const ancora = await orariNeiTurni(P, {}, sempre, verificaFinta);
    if (!ancora.ok) throw new Error(ancora.errore);
    expect(ancora.aggiornati).toEqual([]);
  });

  it("un turni macchina in cui la vettura non ce la fa più non si aggiorna", async () => {
    await db.execute(sql`UPDATE ps_stop_times SET arrival_time = '08:31:00', departure_time = '08:31:00' WHERE trip_id = ${T1}::uuid AND stop_seq = 2`);
    const e = await orariNeiTurni(P, { applica: true }, sempre, verificaFinta);
    if (!e.ok) throw new Error(e.errore);
    expect(e.aggiornati).toEqual([]);
    expect(e.fermi.find(f => f.id === TM)?.motivo).toContain("non ce la fanno");
    expect((await leggi("service_program_scenarios", TM)).shifts[0].trips[1].arrivalTime).toBe("08:24:30");
  });

  it("richiesta sbagliata: niente da fare", async () => {
    const e = await orariNeiTurni(P, { applica: "sì" }, sempre, verificaFinta);
    expect(e.ok).toBe(false);
  });
});
