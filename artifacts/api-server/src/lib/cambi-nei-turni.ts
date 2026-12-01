/**
 * ═══════════════════════════════════════════════════════════════════════════
 * IL CAMBIO FRA DUE CONDUCENTI NEI TURNI GUIDA SALVATI — le regole (funzioni pure)
 * ───────────────────────────────────────────────────────────────────────────
 * Su una vettura, un conducente la lascia e il successivo la prende: è il
 * cambio in linea. Qui lo si sposta a un'altra corsa SENZA rifare il turno
 * guida: «sulla U007 A009 prende la vettura dalla corsa delle 14:55 invece che
 * da quella delle 13:55». Le corse fra il cambio vecchio e il nuovo passano da
 * un conducente all'altro; le vetture e gli orari non cambiano.
 *
 * Cambiano solo la FINE della ripresa di chi lascia e l'INIZIO della ripresa
 * di chi prende, con quello che vi è attaccato:
 *   - le corse (una corsa divisa da un cambio a metà corsa torna intera se le
 *     due metà finiscono allo stesso conducente);
 *   - i bordi della ripresa: in linea si arriva e si riparte con l'auto
 *     aziendale (i minuti del punto di cambio dal deposito, 5′ di pre-turno);
 *     se chi prende ora parte dal deposito, esce col bus (12′ di pre-turno) e
 *     l'uscita dal deposito passa a lui;
 *   - i fuorilinea, che seguono le corse a cui sono attaccati;
 *   - i viaggi in auto aziendale (chi arriva porta l'auto, chi lascia la
 *     riporta in deposito);
 *   - il cambio in linea salvato, nell'elenco del piano e nei due turni, con
 *     le frasi del foglio. Se uno dei due non guida più la vettura, il cambio
 *     sparisce.
 * Una ripresa che resta senza corse si toglie.
 *
 * Non si spostano da qui: i cambi in deposito (la vettura passa dal deposito
 * fra i due), i cambi a piedi da un'altra vettura, un cambio che finirebbe in
 * una fermata che non è un punto di cambio o mentre la vettura è in deposito.
 *
 * Nastro, lavoro, tipologia e verifica normativa NON si calcolano qui: li dà
 * la verifica della Fucina (crew_tools «validate», la fonte unica del motore)
 * e `applicaVerifica` li riporta nel turno.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { hhmm, testiDelCambio } from "./orari-nei-turni";

/** Un punto di cambio con i minuti d'auto dal deposito (come i cluster del motore). */
export interface PuntoConAuto {
  id: string;
  name: string;
  stopNames: string[];
  transferFromDepotMin: number;
}

/** Sulla `vettura`, `a` la prende dal turno `da` a partire dalla corsa che parte `alle` (minuti). */
export interface OperazioneCambio {
  vettura: string;
  da: string;
  a: string;
  alle: number;
}

export interface EsitoCambi {
  valore: any;
  /** codici dei turni guida che cambiano */
  turni: string[];
  cambi: string[];
  /** se non è vuoto non si scrive niente */
  errori: string[];
}

/** pre-turno: 12′ col bus dal deposito, 5′ con l'auto (pre_turno_for del motore) */
export const PRE_BUS = 12;
export const PRE_AUTO = 5;

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const dep = (t: any): number => (num(t?.departureMin) ? t.departureMin : 0);
const arr = (t: any): number => (num(t?.arrivalMin) ? t.arrivalMin : 0);
const perPartenza = (a: any, b: any) => dep(a) - dep(b) || arr(a) - arr(b);
const ACCOSTI = new Set(["pullin", "pullout", "depot_in", "depot_out"]);

function punto(nome: unknown, punti: PuntoConAuto[]): PuntoConAuto | null {
  if (typeof nome !== "string" || !nome.trim()) return null;
  const up = nome.trim().toUpperCase();
  return punti.find(p => p.stopNames.some(s => s.trim().toUpperCase() === up)) ?? null;
}

const etichettaAuto = (carId: unknown) => (carId ? `Auto ${carId}` : "l'auto aziendale");

/** Le copie di una corsa divisa da un cambio a metà corsa, se finiscono insieme, tornano una. */
function unisciMeta(trips: any[]): any[] {
  const out: any[] = [];
  for (const t of [...trips].sort(perPartenza)) {
    const prec = out[out.length - 1];
    if (prec && t.tripId && prec.tripId === t.tripId) {
      prec.arrivalMin = t.arrivalMin;
      if (t.arrivalTime !== undefined) prec.arrivalTime = t.arrivalTime;
      if (t.lastStopName !== undefined) prec.lastStopName = t.lastStopName;
      continue;
    }
    out.push({ ...t });
  }
  return out;
}

interface Pezzo { sh: any; rip: any; trips: any[] }

/** I pezzi di una vettura nei turni guida: chi la guida, ripresa per ripresa, in ordine. */
function pezziDellaVettura(shifts: any[], v: string): Pezzo[] {
  const out: Pezzo[] = [];
  for (const sh of shifts) for (const rip of (Array.isArray(sh?.riprese) ? sh.riprese : [])) {
    const trips = (Array.isArray(rip?.trips) ? rip.trips : []).filter((t: any) => String(t?.vehicleId ?? "") === v).sort(perPartenza);
    if (trips.length) out.push({ sh, rip, trips });
  }
  return out.sort((x, y) => perPartenza(x.trips[0], y.trips[0]));
}

function rifaiVetture(rip: any): void {
  const ids = [...new Set((rip.trips ?? []).map((t: any) => String(t.vehicleId ?? "")).filter(Boolean))];
  if (ids.length) rip.vehicleIds = ids;
  const primo = (rip.trips ?? [])[0];
  if (primo?.vehicleType) rip.vehicleType = primo.vehicleType;
}

/** La fine della ripresa di chi lascia: in deposito col bus (rientro) o in linea con l'auto. */
function rifaiFine(rip: any, punti: PuntoConAuto[]): string | null {
  const trips: any[] = rip.trips;
  const ultima = trips[trips.length - 1];
  const dhs: any[] = Array.isArray(rip.deadheads) ? rip.deadheads : [];
  const pullin = dhs.find(d => d?.kind === "pullin" && num(d.departureMin) && d.departureMin >= arr(ultima));
  if (pullin) {
    rip.endsAtDepot = true;
    rip.pullinMin = num(pullin.minutes) ? pullin.minutes : Math.max(0, pullin.arrivalMin - pullin.departureMin);
    rip.serviceEndMin = pullin.arrivalMin;
    rip.transferBackMin = 0;
    rip.transferBackType = "bus_to_depot";
    rip.lastStop = ultima.lastStopName ?? rip.lastStop;
    rip.lastCluster = punto(rip.lastStop, punti)?.id ?? null;
    rip.carPoolReturn = null;
  } else {
    const dopo = dhs.filter(d => num(d?.departureMin) && d.departureMin >= arr(ultima) && !ACCOSTI.has(d.kind))
      .sort((a, b) => b.arrivalMin - a.arrivalMin)[0];
    const fine = dopo ? dopo.arrivalMin : arr(ultima);
    const fermata = dopo ? dopo.toStop : ultima.lastStopName;
    const p = punto(fermata, punti);
    if (!p) return `${fermata ?? "?"} non è un punto di cambio`;
    rip.endsAtDepot = false;
    rip.pullinMin = 0;
    rip.serviceEndMin = fine;
    rip.lastStop = fermata;
    rip.lastCluster = p.id;
    rip.transferBackMin = p.transferFromDepotMin;
    rip.transferBackType = "end_to_depot";
  }
  rip.serviceEndTime = hhmm(rip.serviceEndMin);
  rip.endMin = rip.serviceEndMin + (num(rip.transferBackMin) ? rip.transferBackMin : 0);
  rip.endTime = hhmm(rip.endMin);
  return null;
}

/** L'inizio della ripresa di chi prende: dal deposito col bus (uscita) o in linea con l'auto. */
function rifaiInizio(rip: any, punti: PuntoConAuto[]): string | null {
  const prima = rip.trips[0];
  const dhs: any[] = Array.isArray(rip.deadheads) ? rip.deadheads : [];
  const pullout = dhs.find(d => d?.kind === "pullout" && num(d.arrivalMin) && d.arrivalMin <= dep(prima));
  if (pullout) {
    rip.startsAtDepot = true;
    rip.pulloutMin = num(pullout.minutes) ? pullout.minutes : Math.max(0, pullout.arrivalMin - pullout.departureMin);
    rip.serviceStartMin = pullout.departureMin;
    rip.preTurnoMin = PRE_BUS;
    rip.preTurnoKind = "bus";
    rip.transferMin = 0;
    rip.transferType = "bus_from_depot";
    rip.transferToStop = prima.firstStopName ?? rip.transferToStop;
    rip.transferToCluster = punto(rip.transferToStop, punti)?.id ?? null;
    rip.carPoolOut = null;
  } else {
    const p = punto(prima.firstStopName, punti);
    if (!p) return `${prima.firstStopName ?? "?"} non è un punto di cambio`;
    rip.startsAtDepot = false;
    rip.pulloutMin = 0;
    rip.serviceStartMin = dep(prima);
    rip.preTurnoMin = PRE_AUTO;
    rip.preTurnoKind = "auto";
    rip.transferMin = p.transferFromDepotMin;
    rip.transferType = "depot_to_start";
    rip.transferToStop = prima.firstStopName;
    rip.transferToCluster = p.id;
  }
  rip.serviceStartTime = hhmm(rip.serviceStartMin);
  rip.startMin = rip.serviceStartMin - rip.preTurnoMin - rip.transferMin;
  rip.startTime = hhmm(Math.max(0, rip.startMin));
  return null;
}

const lavoroRipresa = (rip: any) => {
  if (num(rip.serviceStartMin) && num(rip.serviceEndMin)) rip.workMin = rip.serviceEndMin - rip.serviceStartMin;
};

/** I cambi salvati fra `da` e `a` sulla vettura: nell'elenco del piano e nei due turni. */
function cambiSalvati(valore: any, shDa: any, shA: any, v: string, da: string, a: string) {
  const top = (Array.isArray(valore?.handovers) ? valore.handovers : [])
    .filter((h: any) => String(h?.vehicleId ?? "") === v && String(h?.outgoingDriver ?? "") === da && String(h?.incomingDriver ?? "") === a);
  const viste = [
    ...(Array.isArray(shDa?.handovers) ? shDa.handovers : []).filter((h: any) => h?.role !== "incoming" && String(h?.otherDriver ?? "") === a && String(h?.vehicleId ?? "") === v).map((h: any) => ({ sh: shDa, h })),
    ...(Array.isArray(shA?.handovers) ? shA.handovers : []).filter((h: any) => h?.role === "incoming" && String(h?.otherDriver ?? "") === da && String(h?.vehicleId ?? "") === v).map((h: any) => ({ sh: shA, h })),
  ];
  return { top, viste };
}

function applicaUna(valore: any, op: OperazioneCambio, punti: PuntoConAuto[], out: EsitoCambi, toccati: Set<string>): void {
  const shifts: any[] = Array.isArray(valore?.driverShifts) ? valore.driverShifts : [];
  const { vettura: v, da, a } = op;
  const dove = `vettura ${v}, cambio ${da} → ${a}`;
  const pezzi = pezziDellaVettura(shifts, v);
  const i = pezzi.findIndex((p, k) => String(p.sh.driverId) === da && String(pezzi[k + 1]?.sh?.driverId) === a);
  if (i < 0) { out.errori.push(`${dove}: sulla vettura ${v} il turno ${da} non la lascia al turno ${a}`); return; }
  const pDa = pezzi[i], pA = pezzi[i + 1];
  const shDa = pDa.sh, shA = pA.sh;

  // le corse della vettura devono stare in fondo alla ripresa di chi lascia e in testa a quella di chi prende
  const tuttiDa = [...(pDa.rip.trips ?? [])].sort(perPartenza), tuttiA = [...(pA.rip.trips ?? [])].sort(perPartenza);
  if (tuttiDa.slice(-pDa.trips.length).some((t: any) => String(t.vehicleId) !== v)) { out.errori.push(`${dove}: dopo la vettura ${v} il turno ${da} guida un'altra vettura nella stessa ripresa`); return; }
  if (tuttiA.slice(0, pA.trips.length).some((t: any) => String(t.vehicleId) !== v)) { out.errori.push(`${dove}: prima della vettura ${v} il turno ${a} guida un'altra vettura nella stessa ripresa`); return; }

  // il cambio di adesso: in linea, in auto (non in deposito, non a piedi)
  const salvati = cambiSalvati(valore, shDa, shA, v, da, a);
  const tutti = [...salvati.top, ...salvati.viste.map(x => x.h)];
  if (tutti.some((h: any) => h?.kind === "depot") || (pDa.rip.endsAtDepot && pA.rip.startsAtDepot)) {
    out.errori.push(`${dove}: fra i due turni la vettura passa dal deposito, questo cambio non si sposta da qui`); return;
  }
  if (salvati.viste.some(({ h }) => h?.mode === "walk") || pDa.rip.transferBackType === "none" || pA.rip.transferType === "none") {
    out.errori.push(`${dove}: è un cambio a piedi da o verso un'altra vettura, non si sposta da qui`); return;
  }

  const L = [...pDa.trips, ...pA.trips].sort(perPartenza);
  const k = L.findIndex((t: any) => Math.floor(dep(t)) === op.alle);
  if (k < 0) {
    out.errori.push(`${dove}: nessuna corsa della vettura parte alle ${hhmm(op.alle)} (partenze: ${[...new Set(L.map((t: any) => hhmm(dep(t))))].join(", ")})`);
    return;
  }
  const nuoveDa = L.slice(0, k), nuoveA = L.slice(k);
  if (nuoveDa.length === pDa.trips.length) { out.errori.push(`${dove}: il cambio è già alle ${hhmm(op.alle)}`); return; }
  if (!nuoveDa.length && (i > 0 || tuttiDa.length !== pDa.trips.length)) {
    out.errori.push(`${dove}: il turno ${da} non guiderebbe più la vettura, ma ${i > 0 ? `prima di lui la guida il turno ${pezzi[i - 1].sh.driverId}` : "nella stessa ripresa guida anche altre vetture"}`); return;
  }
  if (!nuoveA.length) { out.errori.push(`${dove}: il turno ${a} non guiderebbe più la vettura`); return; }
  if (!nuoveDa.length && (shDa.riprese ?? []).length <= 1) { out.errori.push(`${dove}: il turno ${da} resterebbe senza corse`); return; }

  // il cambio nuovo non cade mentre la vettura è in deposito
  const dhTutti: any[] = [...(pDa.rip.deadheads ?? []), ...(pA.rip.deadheads ?? [])];
  const confine = dep(nuoveA[0]);
  if (nuoveDa.length) {
    const lascia = arr(nuoveDa[nuoveDa.length - 1]);
    if (dhTutti.some(d => ACCOSTI.has(d?.kind) && num(d.departureMin) && d.departureMin >= lascia && d.arrivalMin <= confine)) {
      out.errori.push(`${dove}: alle ${hhmm(op.alle)} la vettura arriva dal deposito, scegli un'altra corsa`); return;
    }
  }

  const prima = { at: arr(pDa.trips[pDa.trips.length - 1]), taken: dep(pA.trips[0]) };
  const autoA = pA.rip.carPoolOut && typeof pA.rip.carPoolOut === "object" ? { ...pA.rip.carPoolOut } : null;
  const autoDa = pDa.rip.carPoolReturn && typeof pDa.rip.carPoolReturn === "object" ? { ...pDa.rip.carPoolReturn } : null;

  // le corse: le altre vetture della ripresa restano, quelle di questa vettura si ridividono
  const altreDa = tuttiDa.filter((t: any) => String(t.vehicleId) !== v), altreA = tuttiA.filter((t: any) => String(t.vehicleId) !== v);
  pDa.rip.trips = unisciMeta([...altreDa, ...nuoveDa]);
  pA.rip.trips = unisciMeta([...nuoveA, ...altreA]);

  // i fuorilinea seguono le corse: prima del cambio a chi lascia, dopo a chi prende
  const dhDa: any[] = Array.isArray(pDa.rip.deadheads) ? pDa.rip.deadheads : [];
  const dhA: any[] = Array.isArray(pA.rip.deadheads) ? pA.rip.deadheads : [];
  const aChiLascia = (d: any) => nuoveDa.length > 0 && num(d?.departureMin) && d.departureMin < confine;
  const perOrario = (x: any, y: any) => (x.departureMin ?? 0) - (y.departureMin ?? 0);
  pDa.rip.deadheads = dhDa.filter(aChiLascia).concat(dhA.filter(aChiLascia)).sort(perOrario);
  pA.rip.deadheads = dhDa.filter(d => !aChiLascia(d)).concat(dhA.filter(d => !aChiLascia(d))).sort(perOrario);

  // i bordi delle due riprese
  if (nuoveDa.length) {
    const e = rifaiFine(pDa.rip, punti);
    if (e) { out.errori.push(`${dove}: il turno ${da} lascerebbe la vettura alle ${hhmm(arr(nuoveDa[nuoveDa.length - 1]))}, ma ${e}`); return; }
    lavoroRipresa(pDa.rip); rifaiVetture(pDa.rip);
  } else {
    shDa.riprese = shDa.riprese.filter((r: any) => r !== pDa.rip);
  }
  const e = rifaiInizio(pA.rip, punti);
  if (e) { out.errori.push(`${dove}: il turno ${a} prenderebbe la vettura alle ${hhmm(confine)}, ma ${e}`); return; }
  lavoroRipresa(pA.rip); rifaiVetture(pA.rip);

  // l'auto aziendale: chi prende in linea la porta, chi lascia in linea la riporta in deposito
  if (!pA.rip.startsAtDepot) {
    const nodo = punto(pA.rip.transferToStop, punti)?.name ?? pA.rip.transferToStop;
    const arriva = pA.rip.serviceStartMin, parte = arriva - pA.rip.transferMin;
    pA.rip.carPoolOut = { ...(autoA ?? { carId: null }), departMin: parte, departTime: hhmm(parte), arriveMin: arriva, arriveTime: hhmm(arriva),
      description: `Guidi ${etichettaAuto(autoA?.carId)} dal deposito a ${nodo}` };
  }
  if (nuoveDa.length && !pDa.rip.endsAtDepot) {
    const nodo = punto(pDa.rip.lastStop, punti)?.name ?? pDa.rip.lastStop;
    const stessa = autoDa?.carId && autoA?.carId === autoDa.carId && pA.rip.carPoolOut;
    const parte = stessa ? Math.max(pDa.rip.serviceEndMin, pA.rip.carPoolOut.arriveMin) : pDa.rip.serviceEndMin;
    const attesa = parte - pDa.rip.serviceEndMin;
    pDa.rip.carPoolReturn = { ...(autoDa ?? { carId: null }), departMin: parte, departTime: hhmm(parte),
      arriveMin: parte + pDa.rip.transferBackMin, arriveTime: hhmm(parte + pDa.rip.transferBackMin), waitMin: attesa,
      description: `Prendi ${etichettaAuto(autoDa?.carId)} da ${nodo} al deposito${attesa > 0 ? ` (attendi ${attesa}′ l'auto in arrivo)` : ""}` };
  }

  // il cambio in linea salvato
  toccati.add(da); toccati.add(a);
  if (!nuoveDa.length) {
    if (Array.isArray(valore?.handovers)) valore.handovers = valore.handovers.filter((h: any) => !salvati.top.includes(h));
    for (const { sh, h } of salvati.viste) sh.handovers = sh.handovers.filter((x: any) => x !== h);
    for (const sh of [shDa, shA]) if (num(sh.cambiCount) && sh.cambiCount > 0) sh.cambiCount -= 1;
    const s = valore?.summary;
    if (s && !Array.isArray(valore?.handovers) && salvati.viste.length > 0) {
      // senza l'elenco del piano non si possono ricontare: si toglie questo
      const intra = salvati.viste.some(({ h }) => h?.cutType === "intra");
      if (num(s.totalCambi) && s.totalCambi > 0) s.totalCambi -= 1;
      if (intra && num(s.totalIntraCambi) && s.totalIntraCambi > 0) s.totalIntraCambi -= 1;
      if (!intra && num(s.totalInterCambi) && s.totalInterCambi > 0) s.totalInterCambi -= 1;
    }
    out.cambi.push(`vettura ${v}: la prende il turno ${a} dal deposito alle ${hhmm(pA.rip.serviceStartMin)}, il turno ${da} non la guida più (prima il cambio era alle ${hhmm(prima.at)})`);
  } else {
    const ultima = pDa.rip.trips.filter((t: any) => String(t.vehicleId) === v).sort(perPartenza).pop();
    const at = arr(ultima), taken = confine;
    const p = punto(ultima.lastStopName, punti);
    const meta = ultima.tripId && ultima.tripId === nuoveA[0].tripId;
    const nuovo = {
      atMin: at, atTime: hhmm(at), takenMin: taken, takenTime: hhmm(taken), unattendedMin: Math.max(0, taken - at),
      atStop: ultima.lastStopName, cluster: p?.id ?? null, kind: "inline",
      cutType: meta ? "intra" : "inter", tripId: meta ? ultima.tripId : "", routeName: meta ? (ultima.routeName ?? "") : "",
    };
    const nodo = p?.name ?? ultima.lastStopName;
    for (const h of salvati.top) {
      Object.assign(h, nuovo, { clusterName: nodo, outgoingMode: "car", incomingMode: "car" });
      h.description = `Vettura ${v} in ${nodo}: il turno ${da} la lascia alle ${hhmm(at)} (rientra in deposito con auto aziendale); ` +
        `il turno ${a} la prende alle ${hhmm(taken)} (arriva con auto aziendale).` +
        (taken > at ? ` La vettura resta ferma senza conducente ${taken - at}′ (${hhmm(at)}→${hhmm(taken)}).` : "");
    }
    for (const { h } of salvati.viste) {
      Object.assign(h, nuovo, { clusterName: nodo, mode: "car" });
      Object.assign(h, testiDelCambio(h));
    }
    out.cambi.push(`vettura ${v}: il turno ${da} la lascia al turno ${a} alle ${hhmm(at)} in ${nodo} (prima alle ${hhmm(prima.at)}), ` +
      `il turno ${a} la prende alle ${hhmm(taken)} (prima alle ${hhmm(prima.taken)})`);
  }
}

/** Applica le operazioni, in ordine, a una copia del turni guida. Con `errori` non va scritto. */
export function spostaCambi(result: unknown, ops: OperazioneCambio[], punti: PuntoConAuto[]): EsitoCambi {
  const valore: any = result && typeof result === "object" ? structuredClone(result) : result;
  const out: EsitoCambi = { valore, turni: [], cambi: [], errori: [] };
  const toccati = new Set<string>();
  for (const op of ops) applicaUna(valore, op, punti, out, toccati);
  // i cambi in linea del riepilogo, ricontati dall'elenco del piano: uno che
  // sparisce si toglie, uno a metà corsa portato fra due corse cambia colonna
  const s = valore?.summary, hs = valore?.handovers;
  if (toccati.size && s && typeof s === "object" && Array.isArray(hs)) {
    const inLinea = hs.filter((h: any) => h?.kind !== "depot");
    const intra = inLinea.filter((h: any) => h?.cutType === "intra").length;
    if (num(s.totalCambi)) s.totalCambi = inLinea.length;
    if (num(s.totalIntraCambi)) s.totalIntraCambi = intra;
    if (num(s.totalInterCambi)) s.totalInterCambi = inLinea.length - intra;
  }
  // le frasi del foglio seguono i cambi
  for (const sh of (Array.isArray(valore?.driverShifts) ? valore.driverShifts : [])) {
    if (!toccati.has(String(sh.driverId)) || !Array.isArray(sh.handovers)) continue;
    if (Array.isArray(sh.vehicleHandoverLabels)) sh.vehicleHandoverLabels = sh.handovers.map((h: any) => h.label).filter(Boolean);
  }
  out.turni = [...toccati].sort();
  return out;
}
