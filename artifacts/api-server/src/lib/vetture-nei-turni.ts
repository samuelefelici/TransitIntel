/**
 * ═══════════════════════════════════════════════════════════════════════════
 * LE VETTURE NEI TURNI SALVATI — le regole (funzioni pure)
 * ───────────────────────────────────────────────────────────────────────────
 * Un turni macchina salvato si ritocca SENZA rifarlo, con tre operazioni:
 *
 *   «tipo»   una vettura cambia tipo di mezzo (10 m → 12 m): stesse corse;
 *   «pezzo»  la parte di una vettura dopo un rientro in deposito a metà
 *            giornata passa a un'altra vettura che in quel momento è in
 *            deposito, o a una vettura nuova: la prima finisce al rientro;
 *   «corsa»  una corsa passa a un'altra vettura che in quell'ora è libera fra
 *            due corse (niente fuorilinea nuovi: se servono, va rifatto il giro).
 *
 * I turni guida salvati su quel turni macchina seguono: le corse prendono la
 * vettura nuova; nella «corsa» la corsa passa dal conducente che l'aveva a
 * quello che in quell'ora guida la vettura di destinazione; i passaggi di
 * vettura in deposito si rifanno (quelli che non valgono più si tolgono,
 * quelli nuovi si aggiungono con le frasi del foglio). Nastro, lavoro e
 * verifica normativa li rifà la verifica della Fucina (crew_tools «validate»).
 *
 * Il tipo di mezzo non supera mai quello che la linea ammette (attributes
 * .vehicleTypes.ammesse del percorso): un mezzo più grande lì non passa.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { hhmm, testiDelCambio } from "./orari-nei-turni";

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Le taglie dei mezzi, dal più piccolo (come la Fucina). */
export const TAGLIA: Record<string, number> = { pollicino: 0, "10m": 1, "12m": 2, filobus: 2, autosnodato: 3 };

export type Operazione =
  | { op: "tipo"; vettura: string; tipo: string }
  | { op: "pezzo"; vettura: string; dalle: number; verso: string; tipo?: string }
  | { op: "corsa"; tripId: string; verso: string };

/** La linea di una corsa: nome e mezzi ammessi (vuoto = non dichiarato). */
export interface LineaDellaCorsa { nome: string; ammesse: string[]; preferita: string | null }

export interface EsitoVetture {
  valore: any;
  /** una riga per operazione, da leggere all'utente */
  cambi: string[];
  errori: string[];
  /** la vettura e il tipo di ogni corsa che cambia vettura o tipo */
  corse: Map<string, { vehicleId: string; vehicleType: string }>;
  /** le corse spostate da una vettura all'altra con «corsa» */
  spostate: { tripId: string; da: string; a: string }[];
  /** vetture toccate */
  vetture: string[];
}

/* ─────────────────────────────── utilità ─────────────────────────────── */

export function minutiOra(t: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return mi < 60 ? h * 60 + mi : null;
}

const eCorsa = (e: any) => e && e.type === "trip";
const eDeposito = (e: any) => e && e.type === "depot";
const eRientro = (e: any) => e && e.type === "deadhead" && (e.depotLeg === "in" || /^rientro/i.test(String(e.routeName ?? "")));
const eUscita = (e: any) => e && e.type === "deadhead" && (e.depotLeg === "out" || /^uscita/i.test(String(e.routeName ?? "")));

/** Sposta di d minuti un orario (minuti e, se c'è, "HH:MM"). */
function sposta(o: any, campoMin: string, campoOra: string, d: number): void {
  if (!o || !d || !num(o[campoMin])) return;
  o[campoMin] += d;
  if (typeof o[campoOra] === "string") o[campoOra] = hhmm(o[campoMin]);
}

/** Il nome di una tratta col deposito, coi km nuovi se il nome li porta ("Rientro Ancona (2.1 Km)"). */
function nomeConKm(nome: unknown, km: number): string {
  const s = String(nome ?? "");
  return /\(\s*[\d.,]+\s*km\s*\)/i.test(s) ? s.replace(/\(\s*[\d.,]+\s*km\s*\)/i, `(${km.toFixed(1)} Km)`) : s;
}

function conOrari(e: any, dep: number, arr: number): void {
  e.departureMin = dep; e.arrivalMin = arr;
  e.departureTime = hhmm(dep); e.arrivalTime = hhmm(arr);
}

/** I km e i minuti tipici delle uscite (verso una fermata) e dei rientri (da una fermata) nel turni macchina. */
function tratteDeposito(shifts: any[]): { uscita: Map<string, { min: number; km: number }>; rientro: Map<string, { min: number; km: number }> } {
  const uscita = new Map<string, { min: number; km: number }>(), rientro = new Map<string, { min: number; km: number }>();
  for (const sh of shifts) for (const e of (Array.isArray(sh?.trips) ? sh.trips : [])) {
    const min = num(e?.deadheadMin) ? e.deadheadMin : (num(e?.arrivalMin) && num(e?.departureMin) ? e.arrivalMin - e.departureMin : null);
    const km = num(e?.deadheadKm) ? e.deadheadKm : null;
    if (min == null || km == null) continue;
    if (eUscita(e) && e.lastStopName) uscita.set(String(e.lastStopName), { min, km });
    if (eRientro(e) && e.firstStopName) rientro.set(String(e.firstStopName), { min, km });
  }
  return { uscita, rientro };
}

/** I totali di un turno macchina (recomputeShift della Fucina). */
export function ricalcolaVettura(sh: any, linee: Map<string, LineaDellaCorsa>): void {
  const trips: any[] = Array.isArray(sh.trips) ? sh.trips : [];
  const corse = trips.filter(eCorsa), vuoti = trips.filter(e => e?.type === "deadhead"), depositi = trips.filter(eDeposito);
  sh.totalServiceMin = corse.reduce((a, t) => a + Math.max(0, t.arrivalMin - t.departureMin), 0);
  sh.totalDeadheadMin = vuoti.reduce((a, t) => a + (num(t.deadheadMin) ? t.deadheadMin : Math.max(0, t.arrivalMin - t.departureMin)), 0)
    + depositi.reduce((a, t) => a + (num(t.deadheadMin) ? t.deadheadMin : 0), 0);
  sh.totalDeadheadKm = Math.round([...vuoti, ...depositi].reduce((a, t) => a + (num(t.deadheadKm) ? t.deadheadKm : 0), 0) * 10) / 10;
  if (trips.length) {
    sh.startMin = trips[0].departureMin;
    sh.endMin = trips[trips.length - 1].arrivalMin;
    if (num(sh.firstOut)) sh.firstOut = sh.startMin;
    if (num(sh.lastIn)) sh.lastIn = sh.endMin;
    sh.shiftDuration = Math.max(0, sh.endMin - sh.startMin);
  }
  sh.depotReturns = depositi.length;
  sh.tripCount = corse.length;
  // il declassamento: la corsa su un mezzo più piccolo di quello che la linea vuole
  let declassate = 0;
  for (const t of corse) {
    const l = linee.get(String(t.tripId));
    const voluto = t.originalVehicle ?? l?.preferita ?? null;
    const sotto = !!voluto && (TAGLIA[sh.vehicleType] ?? 2) < (TAGLIA[voluto] ?? 2);
    if (sotto) { t.downsized = true; t.originalVehicle = voluto; declassate++; }
    else { if ("downsized" in t) t.downsized = false; if (l?.preferita && t.originalVehicle === l.preferita) delete t.originalVehicle; }
  }
  if (num(sh.downsizedTrips) || declassate) sh.downsizedTrips = declassate;
}

/** Il riepilogo del turni macchina (recomputeSummary della Fucina). Costi e punteggi restano quelli salvati. */
export function ricalcolaRiepilogoVetture(valore: any): void {
  const shifts: any[] = Array.isArray(valore?.shifts) ? valore.shifts : [];
  const s = valore?.summary;
  if (!s || typeof s !== "object") return;
  const byType: Record<string, number> = {};
  for (const x of shifts) byType[x.vehicleType] = (byType[x.vehicleType] ?? 0) + 1;
  const servizio = shifts.reduce((a, x) => a + (num(x.totalServiceMin) ? x.totalServiceMin : 0), 0);
  const vuoto = shifts.reduce((a, x) => a + (num(x.totalDeadheadMin) ? x.totalDeadheadMin : 0), 0);
  s.totalVehicles = shifts.length;
  s.byType = byType;
  if (s.byCategory && typeof s.byCategory === "object") {
    const bc: Record<string, number> = {};
    for (const x of shifts) bc[x.category ?? "urbano"] = (bc[x.category ?? "urbano"] ?? 0) + 1;
    s.byCategory = bc;
  }
  if (num(s.totalTrips)) s.totalTrips = shifts.reduce((a, x) => a + (num(x.tripCount) ? x.tripCount : 0), 0);
  if (num(s.totalServiceHours)) s.totalServiceHours = +(servizio / 60).toFixed(1);
  if (num(s.totalDeadheadHours)) s.totalDeadheadHours = +(vuoto / 60).toFixed(1);
  if (num(s.totalDeadheadKm)) s.totalDeadheadKm = +shifts.reduce((a, x) => a + (num(x.totalDeadheadKm) ? x.totalDeadheadKm : 0), 0).toFixed(1);
  if (num(s.depotReturns)) s.depotReturns = shifts.reduce((a, x) => a + (num(x.depotReturns) ? x.depotReturns : 0), 0);
  if (num(s.efficiency) && servizio > 0) s.efficiency = +((servizio / (servizio + vuoto)) * 100).toFixed(1);
  if (num(s.downsizedTrips)) s.downsizedTrips = shifts.reduce((a, x) => a + (num(x.downsizedTrips) ? x.downsizedTrips : 0), 0);
}

/** Le corse di una vettura che la linea non ammette con quel mezzo. */
function corseNonAmmesse(sh: any, tipo: string, linee: Map<string, LineaDellaCorsa>): string[] {
  const fuori: string[] = [];
  for (const t of (Array.isArray(sh?.trips) ? sh.trips : []).filter(eCorsa)) {
    const l = linee.get(String(t.tripId));
    const ammesse = l?.ammesse?.length ? l.ammesse : ["12m", "10m"];
    if (!ammesse.includes(tipo)) fuori.push(`linea ${l?.nome ?? t.routeName ?? "?"} ${hhmm(t.departureMin)}`);
  }
  return fuori;
}

/* ─────────────────────────────── vetture ─────────────────────────────── */

/**
 * Applica le operazioni, in ordine, a una copia del turni macchina. Se una
 * operazione non si può fare lo dice in `errori` e il risultato non va scritto.
 */
export function applicaAlleVetture(result: unknown, ops: Operazione[], linee: Map<string, LineaDellaCorsa>): EsitoVetture {
  const valore: any = result && typeof result === "object" ? structuredClone(result) : result;
  const out: EsitoVetture = { valore, cambi: [], errori: [], corse: new Map(), spostate: [], vetture: [] };
  const shifts: any[] = Array.isArray(valore?.shifts) ? valore.shifts : [];
  if (!shifts.length) { out.errori.push("il turni macchina non ha vetture"); return out; }
  const trova = (id: string) => shifts.find(s => String(s?.vehicleId) === id);
  const toccate = new Set<string>();
  const tratte = tratteDeposito(shifts);
  const segna = (sh: any) => {
    toccate.add(String(sh.vehicleId));
    for (const t of sh.trips.filter(eCorsa)) out.corse.set(String(t.tripId), { vehicleId: String(sh.vehicleId), vehicleType: String(sh.vehicleType) });
  };

  for (const op of ops) {
    if (op.op === "tipo") {
      const sh = trova(op.vettura);
      if (!sh) { out.errori.push(`vettura ${op.vettura}: non c'è nel turni macchina`); continue; }
      if (!(op.tipo in TAGLIA)) { out.errori.push(`tipo ${op.tipo}: sconosciuto`); continue; }
      const prima = String(sh.vehicleType);
      sh.vehicleType = op.tipo;
      segna(sh);
      out.cambi.push(`vettura ${op.vettura}: ${prima} → ${op.tipo} (${sh.trips.filter(eCorsa).length} corse)`);
      continue;
    }

    if (op.op === "pezzo") {
      const sh = trova(op.vettura);
      if (!sh) { out.errori.push(`vettura ${op.vettura}: non c'è nel turni macchina`); continue; }
      const voci: any[] = sh.trips;
      const iD = voci.findIndex(e => eDeposito(e) && num(e.arrivalMin) && Math.abs(e.arrivalMin - op.dalle) <= 2);
      if (iD < 0) {
        const rientri = voci.filter(eDeposito).map(e => `${hhmm(e.departureMin)}→${hhmm(e.arrivalMin)}`);
        out.errori.push(`vettura ${op.vettura}: nessuna uscita dal deposito alle ${hhmm(op.dalle)} dopo un rientro`
          + (rientri.length ? ` (rientri a metà giornata: ${rientri.join(", ")})` : " (non ha rientri a metà giornata)"));
        continue;
      }
      const D = voci[iD];
      const prima = voci[iD - 1];
      const pezzo = voci.slice(iD + 1);
      const primaDelPezzo = pezzo.find(e => num(e?.departureMin));
      if (!prima || !primaDelPezzo || !num(prima.arrivalMin)) { out.errori.push(`vettura ${op.vettura}: il rientro delle ${hhmm(D.departureMin)} non ha corse prima e dopo`); continue; }
      const ultima = voci[voci.length - 1];
      const fineDep = eRientro(ultima) ? ultima : null;
      const nomeDeposito = String(fineDep?.lastStopName ?? voci.find(eUscita)?.firstStopName ?? "Deposito");
      const rientroMin = D.departureMin - prima.arrivalMin;        // dall'ultima fermata al deposito
      const uscitaMin = primaDelPezzo.departureMin - D.arrivalMin; // dal deposito alla prima fermata del pezzo
      const kmTot = num(D.deadheadKm) ? D.deadheadKm : null;
      const noto = (m: Map<string, { min: number; km: number }>, stop: unknown) => m.get(String(stop ?? ""));
      const kmRientro = noto(tratte.rientro, prima.lastStopName)?.km
        ?? (kmTot != null && rientroMin + uscitaMin > 0 ? kmTot * rientroMin / (rientroMin + uscitaMin) : 0);
      const kmUscita = noto(tratte.uscita, D.lastStopName)?.km
        ?? (kmTot != null ? Math.max(0, kmTot - kmRientro) : 0);

      // la vettura di partenza finisce al rientro
      const modelloRientro = fineDep ?? { type: "deadhead", tripId: "", routeId: "", routeName: "Rientro Deposito", headsign: null, depotLeg: "in" };
      const rientro: any = structuredClone(modelloRientro);
      conOrari(rientro, prima.arrivalMin, D.departureMin);
      rientro.firstStopName = prima.lastStopName ?? D.firstStopName;
      rientro.lastStopName = nomeDeposito;
      rientro.deadheadMin = rientroMin;
      rientro.deadheadKm = Math.round(kmRientro * 10) / 10;
      rientro.routeName = nomeConKm(modelloRientro.routeName, rientro.deadheadKm);

      let dest = trova(op.verso);
      if (dest && dest === sh) { out.errori.push(`vettura ${op.vettura}: il pezzo non può passare a se stessa`); continue; }
      if (dest) {
        // la destinazione è in deposito: il suo rientro finale diventa un rientro a metà giornata
        const dv: any[] = dest.trips;
        const fine = dv[dv.length - 1];
        if (!eRientro(fine)) { out.errori.push(`vettura ${op.verso}: non finisce con un rientro in deposito`); continue; }
        if (fine.arrivalMin > D.arrivalMin) {
          out.errori.push(`vettura ${op.verso}: rientra in deposito alle ${hhmm(fine.arrivalMin)}, dopo l'uscita del pezzo delle ${hhmm(D.arrivalMin)}`);
          continue;
        }
        const nuovo: any = structuredClone(D);
        conOrari(nuovo, fine.arrivalMin, D.arrivalMin);
        nuovo.firstStopName = fine.firstStopName;
        nuovo.lastStopName = D.lastStopName;
        nuovo.deadheadMin = (num(fine.deadheadMin) ? fine.deadheadMin : fine.arrivalMin - fine.departureMin) + uscitaMin;
        nuovo.deadheadKm = Math.round(((num(fine.deadheadKm) ? fine.deadheadKm : 0) + kmUscita) * 10) / 10;
        dv.splice(dv.length - 1, 1, nuovo, ...pezzo);
        out.cambi.push(`vettura ${op.vettura}: la parte dalle ${hhmm(D.arrivalMin)} (${pezzo.filter(eCorsa).length} corse) passa alla vettura ${op.verso}, `
          + `che rientra alle ${hhmm(fine.arrivalMin)} ed esce di nuovo alle ${hhmm(D.arrivalMin)}; la ${op.vettura} finisce alle ${hhmm(D.departureMin)}`);
      } else {
        // una vettura nuova
        const tipo = op.tipo ?? String(sh.vehicleType);
        if (!(tipo in TAGLIA)) { out.errori.push(`tipo ${tipo}: sconosciuto`); continue; }
        const modelloUscita = voci.find(eUscita) ?? { type: "deadhead", tripId: "", routeId: "", routeName: "Uscita Deposito", headsign: null, depotLeg: "out" };
        const uscita: any = structuredClone(modelloUscita);
        conOrari(uscita, D.arrivalMin, primaDelPezzo.departureMin);
        uscita.firstStopName = nomeDeposito;
        uscita.lastStopName = D.lastStopName ?? primaDelPezzo.firstStopName;
        uscita.deadheadMin = uscitaMin;
        uscita.deadheadKm = Math.round(kmUscita * 10) / 10;
        uscita.routeName = nomeConKm(modelloUscita.routeName, uscita.deadheadKm);
        const fifo = Math.max(0, ...shifts.map(s => (num(s?.fifoOrder) ? s.fifoOrder : 0))) + 1;
        dest = { ...structuredClone(sh), vehicleId: op.verso, vehicleType: tipo, trips: [uscita, ...pezzo], fifoOrder: fifo, locked: false };
        shifts.push(dest);
        out.cambi.push(`vettura ${op.vettura}: la parte dalle ${hhmm(D.arrivalMin)} (${pezzo.filter(eCorsa).length} corse) passa a una vettura nuova ${op.verso} da ${tipo}; `
          + `la ${op.vettura} finisce alle ${hhmm(D.departureMin)}`);
      }
      voci.splice(iD, voci.length - iD, rientro);
      segna(sh); segna(dest);
      continue;
    }

    // «corsa»: una corsa su un'altra vettura libera in quell'ora
    let da: any = null, i = -1;
    for (const s of shifts) { const k = s.trips.findIndex((e: any) => eCorsa(e) && String(e.tripId) === op.tripId); if (k >= 0) { da = s; i = k; break; } }
    if (!da) { out.errori.push(`corsa ${op.tripId}: non è nel turni macchina`); continue; }
    const c = da.trips[i];
    const nome = `linea ${c.routeName ?? "?"} delle ${hhmm(c.departureMin)}`;
    const a = trova(op.verso);
    if (!a) { out.errori.push(`${nome}: la vettura ${op.verso} non c'è`); continue; }
    if (a === da) { out.errori.push(`${nome}: è già sulla vettura ${op.verso}`); continue; }
    const vicino = [da.trips[i - 1], da.trips[i + 1]].filter(Boolean);
    if (vicino.some((e: any) => !eCorsa(e))) {
      out.errori.push(`${nome}: sulla vettura ${da.vehicleId} è attaccata a un fuorilinea o a un rientro; spostarla cambia i vuoti, va rifatto il giro`);
      continue;
    }
    const av: any[] = a.trips;
    const k = av.findIndex(e => num(e?.departureMin) && e.departureMin >= c.arrivalMin);
    const prec = k > 0 ? av[k - 1] : (k < 0 ? av[av.length - 1] : null);
    const succ = k >= 0 ? av[k] : null;
    if (!prec || !succ || !eCorsa(prec) || !eCorsa(succ) || prec.arrivalMin > c.departureMin) {
      out.errori.push(`${nome}: la vettura ${op.verso} non è libera fra due corse in quell'ora`);
      continue;
    }
    da.trips.splice(i, 1);
    av.splice(k, 0, c);
    const fermate = (x: unknown, y: unknown) => String(x ?? "").trim().toUpperCase() === String(y ?? "").trim().toUpperCase();
    const note: string[] = [];
    if (!fermate(prec.lastStopName, c.firstStopName)) note.push(`arriva a ${prec.lastStopName}, la corsa parte da ${c.firstStopName}`);
    if (!fermate(c.lastStopName, succ.firstStopName)) note.push(`la corsa arriva a ${c.lastStopName}, la dopo parte da ${succ.firstStopName}`);
    out.cambi.push(`${nome}: dalla vettura ${da.vehicleId} alla ${op.verso} (sosta prima ${c.departureMin - prec.arrivalMin}′, dopo ${succ.departureMin - c.arrivalMin}′`
      + `${note.length ? `; ${note.join("; ")}` : ""})`);
    out.spostate.push({ tripId: op.tripId, da: String(da.vehicleId), a: String(a.vehicleId) });
    segna(da); segna(a);
  }

  // il mezzo deve passare su tutte le linee della vettura
  for (const id of toccate) {
    const sh = trova(id);
    if (!sh) continue;
    const fuori = corseNonAmmesse(sh, String(sh.vehicleType), linee);
    if (fuori.length) out.errori.push(`vettura ${id} da ${sh.vehicleType}: ${fuori.length} corse di linee che non lo ammettono (${fuori.slice(0, 6).join(", ")}${fuori.length > 6 ? ", …" : ""})`);
    ricalcolaVettura(sh, linee);
  }
  ricalcolaRiepilogoVetture(valore);
  out.vetture = [...toccate].sort();
  return out;
}

/** Corse per tipo di mezzo, linea per linea (solo le linee indicate). */
export function mezziPerLinea(result: any, linee: Map<string, LineaDellaCorsa>, quali: Set<string>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const sh of (Array.isArray(result?.shifts) ? result.shifts : [])) {
    for (const t of (Array.isArray(sh?.trips) ? sh.trips : []).filter(eCorsa)) {
      const nome = linee.get(String(t.tripId))?.nome ?? String(t.routeName ?? "?");
      if (!quali.has(nome)) continue;
      out[nome] ??= {};
      out[nome][sh.vehicleType] = (out[nome][sh.vehicleType] ?? 0) + 1;
    }
  }
  return out;
}

/* ───────────────────────────── turni guida ───────────────────────────── */

export interface EsitoGuida {
  valore: any;
  /** turni guida toccati (codici) */
  turni: string[];
  errori: string[];
  cambi: string[];
}

/**
 * I turni guida salvati seguono le vetture: corse con la vettura e il tipo
 * nuovi, la corsa spostata passa al conducente della vettura di destinazione,
 * i passaggi in deposito rifatti. `vetture` è il turni macchina DOPO.
 */
export function applicaAiTurniGuida(result: unknown, vett: EsitoVetture): EsitoGuida {
  const valore: any = result && typeof result === "object" ? structuredClone(result) : result;
  const out: EsitoGuida = { valore, turni: [], errori: [], cambi: [] };
  const shifts: any[] = Array.isArray(valore?.driverShifts) ? valore.driverShifts : [];
  const toccati = new Set<string>();
  const veicoli: any[] = Array.isArray(vett.valore?.shifts) ? vett.valore.shifts : [];

  // 1. vettura e tipo nuovi su ogni copia delle corse
  const rifaiVetture = (rip: any) => {
    const ids = [...new Set((rip.trips ?? []).map((t: any) => String(t.vehicleId ?? "")).filter(Boolean))];
    if (ids.length) rip.vehicleIds = ids;
    const primo = (rip.trips ?? [])[0];
    if (primo?.vehicleType) rip.vehicleType = primo.vehicleType;
  };
  for (const sh of shifts) for (const rip of (sh.riprese ?? [])) {
    let cambia = false;
    for (const t of (rip.trips ?? [])) {
      const n = vett.corse.get(String(t.tripId));
      if (!n) continue;
      if (t.vehicleId !== n.vehicleId || t.vehicleType !== n.vehicleType) { t.vehicleId = n.vehicleId; t.vehicleType = n.vehicleType; cambia = true; }
    }
    if (cambia) { rifaiVetture(rip); toccati.add(String(sh.driverId)); }
  }

  // 2. la corsa spostata passa al conducente che guida la vettura di destinazione prima e dopo
  for (const sp of vett.spostate) {
    const dove: { sh: any; rip: any; t: any }[] = [];
    for (const sh of shifts) for (const rip of (sh.riprese ?? [])) for (const t of (rip.trips ?? [])) if (String(t.tripId) === sp.tripId) dove.push({ sh, rip, t });
    if (dove.length !== 1) { out.errori.push(`corsa ${sp.tripId}: è in ${dove.length} riprese (spezzata da un cambio?), non si sposta`); continue; }
    const { sh: daSh, rip: daRip, t } = dove[0];
    let meta: { sh: any; rip: any } | null = null;
    for (const sh of shifts) for (const rip of (sh.riprese ?? [])) {
      const suA = (rip.trips ?? []).filter((x: any) => x !== t && String(x.vehicleId) === sp.a);
      if (suA.some((x: any) => x.arrivalMin <= t.departureMin) && suA.some((x: any) => x.departureMin >= t.arrivalMin)) meta = { sh, rip };
    }
    if (!meta) { out.errori.push(`corsa delle ${hhmm(t.departureMin)}: nessun conducente guida la vettura ${sp.a} prima e dopo quella corsa`); continue; }
    if (meta.rip === daRip) continue;
    if ((daRip.trips ?? []).length <= 1) { out.errori.push(`corsa delle ${hhmm(t.departureMin)}: è l'unica della ripresa del turno ${daSh.driverId}`); continue; }
    const ordinate = [...daRip.trips].sort((x: any, y: any) => x.departureMin - y.departureMin);
    const eraPrima = ordinate[0] === t, eraUltima = ordinate[ordinate.length - 1] === t;
    daRip.trips = daRip.trips.filter((x: any) => x !== t);
    // la ripresa che perde la corsa al bordo finisce (o comincia) con la corsa accanto
    if (eraUltima) {
      const d = ordinate[ordinate.length - 2].arrivalMin - t.arrivalMin;
      sposta(daRip, "serviceEndMin", "serviceEndTime", d); sposta(daRip, "endMin", "endTime", d);
      if (num(daRip.workMin)) daRip.workMin += d;
      if (daRip.carPoolReturn) { sposta(daRip.carPoolReturn, "departMin", "departTime", d); sposta(daRip.carPoolReturn, "arriveMin", "arriveTime", d); }
    }
    if (eraPrima) {
      const d = ordinate[1].departureMin - t.departureMin;
      sposta(daRip, "serviceStartMin", "serviceStartTime", d); sposta(daRip, "startMin", "startTime", d);
      if (num(daRip.workMin)) daRip.workMin -= d;
      if (daRip.carPoolOut) { sposta(daRip.carPoolOut, "departMin", "departTime", d); sposta(daRip.carPoolOut, "arriveMin", "arriveTime", d); }
    }
    meta.rip.trips = [...meta.rip.trips, t].sort((x: any, y: any) => x.departureMin - y.departureMin);
    rifaiVetture(daRip); rifaiVetture(meta.rip);
    toccati.add(String(daSh.driverId)); toccati.add(String(meta.sh.driverId));
    out.cambi.push(`corsa ${t.routeName ?? ""} delle ${hhmm(t.departureMin)}: dal turno ${daSh.driverId} al turno ${meta.sh.driverId}`);
  }

  // 3. i passaggi di vettura: chi guida ogni vettura, in ordine (solo le vetture toccate)
  const toccate = new Set(vett.vetture);
  const pezzi = new Map<string, { driver: string; da: number; a: number }[]>();
  for (const sh of shifts) for (const rip of (sh.riprese ?? [])) {
    const perV = new Map<string, any[]>();
    for (const t of (rip.trips ?? [])) { const v = String(t.vehicleId ?? ""); if (toccate.has(v)) perV.set(v, [...(perV.get(v) ?? []), t]); }
    for (const [v, ts] of perV) {
      const l = pezzi.get(v) ?? [];
      l.push({ driver: String(sh.driverId), da: Math.min(...ts.map(t => t.departureMin)), a: Math.max(...ts.map(t => t.arrivalMin)) });
      pezzi.set(v, l);
    }
  }
  interface Coppia { v: string; out: string; in: string; a: number; da: number; dep: any | null }
  const coppie: Coppia[] = [];
  for (const [v, l] of pezzi) {
    l.sort((x, y) => x.da - y.da);
    const voci: any[] = veicoli.find(s => String(s.vehicleId) === v)?.trips ?? [];
    for (let i = 0; i + 1 < l.length; i++) {
      if (l[i].driver === l[i + 1].driver) continue;
      const dep = voci.find(e => eDeposito(e) && e.departureMin >= l[i].a && e.arrivalMin <= l[i + 1].da) ?? null;
      coppie.push({ v, out: l[i].driver, in: l[i + 1].driver, a: l[i].a, da: l[i + 1].da, dep });
    }
  }

  // i passaggi salvati: nell'elenco del piano e/o dentro i turni (un piano
  // salvato a parte può averli solo dentro i turni)
  interface Salvato { v: string; out: string; in: string; at: number; top: any | null; viste: { sh: any; h: any }[]; deposito: boolean }
  const salvati: Salvato[] = [];
  const trovaSalvato = (v: string, o: string, i: string, at: number) =>
    salvati.find(x => x.v === v && x.out === o && x.in === i && Math.abs(x.at - at) <= 1);
  const globali: any[] = Array.isArray(valore?.handovers) ? valore.handovers : [];
  for (const h of globali) {
    const v = String(h?.vehicleId ?? ""), o = String(h?.outgoingDriver ?? ""), i = String(h?.incomingDriver ?? "");
    const at = num(h?.atMin) ? h.atMin : 0;
    salvati.push({ v, out: o, in: i, at, top: h, viste: [], deposito: h?.kind === "depot" });
  }
  for (const sh of shifts) for (const h of (Array.isArray(sh.handovers) ? sh.handovers : [])) {
    const v = String(h?.vehicleId ?? ""), me = String(sh.driverId), altro = String(h?.otherDriver ?? "");
    const [o, i] = h?.role === "incoming" ? [altro, me] : [me, altro];
    const at = num(h?.atMin) ? h.atMin : 0;
    const x = trovaSalvato(v, o, i, at);
    if (x) x.viste.push({ sh, h });
    else salvati.push({ v, out: o, in: i, at, top: null, viste: [{ sh, h }], deposito: h?.kind === "depot" });
  }

  const usati = new Set<Salvato>();
  const nuovi: Coppia[] = [];
  for (const c of coppie) {
    const cand = salvati.filter(x => !usati.has(x) && x.v === c.v && x.out === c.out && x.in === c.in)
      .sort((x, y) => Math.abs(x.at - c.a) - Math.abs(y.at - c.a))[0];
    if (!cand) { nuovi.push(c); continue; }
    usati.add(cand);
    // il passaggio resta: orari nuovi se la vettura si lascia (o si prende) a un'altra ora
    const aggiorna = (h: any) => {
      const atPrima = num(h.atMin) ? h.atMin : null;
      if (c.dep) { h.atMin = c.dep.departureMin; h.takenMin = c.dep.arrivalMin; }
      else if (atPrima == null || Math.abs(atPrima - c.a) > 1) {
        h.atMin = c.a;
        const presa = num(h.takenMin) ? h.takenMin : c.a;
        h.takenMin = Math.min(Math.max(presa, c.a), c.da);
        if ("unattendedMin" in h || num(h.unattendedMin)) h.unattendedMin = Math.max(0, h.takenMin - h.atMin);
      } else return false;
      if (atPrima === h.atMin) return false;
      if ("atTime" in h) h.atTime = hhmm(h.atMin);
      if ("takenTime" in h) h.takenTime = hhmm(h.takenMin);
      return true;
    };
    let cambiato = false;
    if (cand.top) cambiato = aggiorna(cand.top) || cambiato;
    for (const { sh, h } of cand.viste) {
      if (aggiorna(h)) { cambiato = true; if ("label" in h || "description" in h) Object.assign(h, testiDelCambio(h)); toccati.add(String(sh.driverId)); }
    }
    if (cambiato) out.cambi.push(`vettura ${c.v}: il passaggio dal turno ${c.out} al turno ${c.in} ora è alle ${hhmm(c.dep ? c.dep.departureMin : c.a)}`);
  }

  // quelli che non valgono più si tolgono (solo sulle vetture toccate)
  const tolti = salvati.filter(x => toccate.has(x.v) && !usati.has(x));
  if (Array.isArray(valore?.handovers)) valore.handovers = globali.filter(h => !tolti.some(x => x.top === h));
  for (const x of tolti) {
    for (const { sh, h } of x.viste) { sh.handovers = sh.handovers.filter((y: any) => y !== h); toccati.add(String(sh.driverId)); }
    out.cambi.push(`vettura ${x.v}: non c'è più il passaggio dal turno ${x.out} al turno ${x.in} delle ${hhmm(x.at)}`);
    if (!x.deposito) out.errori.push(`vettura ${x.v}: il cambio in linea delle ${hhmm(x.at)} fra ${x.out} e ${x.in} non vale più, va rifatto il giro`);
  }

  // quelli nuovi: in deposito si aggiungono, in linea no (va rifatto il giro)
  for (const c of nuovi) {
    if (!c.dep) { out.errori.push(`vettura ${c.v}: fra ${c.out} e ${c.in} servirebbe un cambio in linea nuovo alle ${hhmm(c.a)}, va rifatto il giro`); continue; }
    const at = c.dep.departureMin, taken = c.dep.arrivalMin;
    const base = { vehicleId: c.v, atMin: at, atTime: hhmm(at), takenMin: taken, takenTime: hhmm(taken), unattendedMin: 0,
      atStop: "Deposito", cluster: null, kind: "depot", cutType: "inter", tripId: "", routeName: "" };
    if (Array.isArray(valore?.handovers)) {
      valore.handovers.push({ ...base, clusterName: "", outgoingDriver: c.out, incomingDriver: c.in, carDriverTo: c.in, carDriverFrom: c.out,
        incomingMode: "depot", outgoingMode: "depot",
        description: `Vettura ${c.v}: il turno ${c.out} la riporta in deposito alle ${hhmm(at)}, il turno ${c.in} la riprende in deposito alle ${hhmm(taken)}.` });
      valore.handovers.sort((a: any, b: any) => a.atMin - b.atMin);
    }
    for (const [cod, role, other] of [[c.out, "outgoing", c.in], [c.in, "incoming", c.out]] as const) {
      const sh = shifts.find(s => String(s.driverId) === cod);
      if (!sh) continue;
      const vista: any = { ...base, clusterName: "Deposito", role, otherDriver: other, mode: "depot", otherVehicle: null };
      Object.assign(vista, testiDelCambio(vista));
      sh.handovers = [...(Array.isArray(sh.handovers) ? sh.handovers : []), vista].sort((a: any, b: any) => (a.atMin ?? 0) - (b.atMin ?? 0));
      toccati.add(cod);
    }
    out.cambi.push(`vettura ${c.v}: il turno ${c.out} la riporta in deposito alle ${hhmm(at)}, il turno ${c.in} la riprende alle ${hhmm(taken)}`);
  }

  // le frasi del foglio seguono i passaggi
  for (const sh of shifts) {
    if (!toccati.has(String(sh.driverId)) || !Array.isArray(sh.handovers)) continue;
    if (Array.isArray(sh.vehicleHandoverLabels)) sh.vehicleHandoverLabels = sh.handovers.map((h: any) => h.label).filter(Boolean);
  }

  out.turni = [...toccati].sort();
  return out;
}
