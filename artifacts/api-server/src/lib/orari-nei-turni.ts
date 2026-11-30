/**
 * ═══════════════════════════════════════════════════════════════════════════
 * GLI ORARI DI OGGI NEI TURNI SALVATI — le regole (funzioni pure)
 * ───────────────────────────────────────────────────────────────────────────
 * Un turni macchina o un turni guida salvato tiene una COPIA delle corse:
 * partenza, arrivo, capolinea. Quando in Planning Studio una corsa cambia la
 * percorrenza (arrivo e passaggi) o il capolinea, i turni salvati restano con i
 * dati di prima, e così la stampa del turno guida e la relazione.
 *
 * Qui si riportano nei turni gli orari e i capolinea di OGGI, SENZA rifarli:
 * stesse vetture, stessi turni, stesse corse. Tutto quello che nel turno è
 * agganciato a una corsa la segue:
 *   - i fuorilinea, le uscite e i rientri in deposito, i rientri a metà giornata;
 *   - i confini di una ripresa (inizio servizio dalla prima corsa, fine dall'ultima);
 *   - i cambi in linea (lasciata all'arrivo di una corsa, presa alla partenza
 *     della successiva sulla stessa vettura) e le loro frasi sul foglio;
 *   - i viaggi in auto aziendale per raggiungere o lasciare la vettura.
 * Le durate dei fuorilinea restano quelle calcolate dal motore.
 *
 * Se con gli orari nuovi una vettura non ce la fa più (arriva dopo la partenza
 * della corsa successiva), il turni macchina NON si aggiorna: lo si dice
 * («conflitti») e va rifatto col giro.
 *
 * Nastro, lavoro, tipologia e verifica normativa dei turni guida NON si
 * calcolano qui: li dà la verifica della Fucina (crew_tools «validate», la
 * fonte unica del motore) e `applicaVerifica` li riporta nel turno.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Una corsa com'è OGGI in Planning Studio. */
export interface CorsaOggi {
  tripId: string;
  /** "HH:MM:SS" come in ps_stop_times */
  departureTime: string;
  arrivalTime: string;
  /** minuti dalla mezzanotte, interi (come il motore: i secondi restano nella stringa) */
  departureMin: number;
  arrivalMin: number;
  firstStopName: string;
  lastStopName: string;
  stopCount: number;
}

/** Un punto di cambio (cluster) per dare il nome del nodo ai cambi in linea. */
export interface PuntoDiCambioNome {
  id: string;
  name: string;
  stopNames: string[];
}

/** Come cambia una corsa: prima e dopo. */
interface Spostamento {
  tripId: string;
  depPrima: number; arrPrima: number; depDopo: number; arrDopo: number;
  primaDa: string; primaA: string; dopoDa: string; dopoA: string;
}

export interface EsitoOrari {
  valore: any;
  /** copie di corse aggiornate (una corsa può comparire più volte) */
  corseAggiornate: number;
  /** corse dei turni che non ci sono più in Planning Studio (restano com'erano) */
  corseSparite: string[];
  /** vetture o turni che con gli orari nuovi non stanno più in piedi */
  conflitti: string[];
  /** turni (vetture o codici dei turni guida) che cambiano */
  turniToccati: string[];
  esempi: string[];
}

/* ─────────────────────────────── utilità ─────────────────────────────── */

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Minuti → "HH:MM" come min_to_time del motore (le ore oltre le 24 restano: 25:10). */
export function hhmm(m: number): string {
  const h = Math.floor(m / 60);
  const mm = Math.round(m - h * 60);
  return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/** Minuti → "6h40" come fmt_dur del motore. */
export function durata(m: number): string {
  return `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, "0")}`;
}

/** "HH:MM:SS" → minuti interi (i secondi si ignorano, come il motore). */
export function minutiDa(t: string): number {
  const p = String(t || "").split(":").map(Number);
  return (p[0] || 0) * 60 + (p[1] || 0);
}

/** La stringa d'ora nello stesso formato di quella di prima (con o senza secondi). */
function oraCome(prima: unknown, min: number): string {
  return typeof prima === "string" && prima.length >= 8 ? `${hhmm(min)}:00` : hhmm(min);
}

function spostaCampo(o: any, campoMin: string, campoOra: string | null, delta: number): void {
  if (!delta || !o || !num(o[campoMin])) return;
  o[campoMin] = o[campoMin] + delta;
  if (campoOra && typeof o[campoOra] === "string") o[campoOra] = oraCome(o[campoOra], o[campoMin]);
}

/** Il punto di cambio di una fermata, per nome (come match_cluster del motore). */
export function puntoDellaFermata(nome: string | null | undefined, punti: PuntoDiCambioNome[]): PuntoDiCambioNome | null {
  if (!nome) return null;
  const up = nome.toUpperCase();
  return punti.find(p => p.stopNames.some(s => s.toUpperCase() === up)) ?? null;
}

/**
 * Aggiorna UNA copia di corsa (oggetto con tripId) dagli orari di oggi.
 * Ritorna lo spostamento (anche nullo se la corsa è uguale) o null se la corsa
 * non è fra quelle di oggi.
 */
/**
 * Quale parte della corsa è la copia: tutta, oppure una metà di una corsa
 * spezzata da un cambio a metà corsa (stesso tripId in due riprese): la prima
 * metà prende solo la partenza di oggi, la seconda solo l'arrivo; l'orario del
 * taglio resta quello calcolato dal motore.
 */
type Parte = "tutta" | "inizio" | "fine" | "mezzo";

function aggiornaCopia(t: any, corse: Map<string, CorsaOggi>, parte: Parte = "tutta"): Spostamento | null {
  const id = typeof t?.tripId === "string" ? t.tripId : null;
  if (!id) return null;
  const c = corse.get(id);
  if (!c) return null;
  const depPrima = num(t.departureMin) ? t.departureMin : c.departureMin;
  const arrPrima = num(t.arrivalMin) ? t.arrivalMin : c.arrivalMin;
  const primaDa = String(t.firstStopName ?? ""), primaA = String(t.lastStopName ?? "");
  const inizio = parte === "tutta" || parte === "inizio";
  const fine = parte === "tutta" || parte === "fine";
  const s: Spostamento = {
    tripId: id, depPrima, arrPrima,
    depDopo: inizio ? c.departureMin : depPrima, arrDopo: fine ? c.arrivalMin : arrPrima,
    primaDa, primaA,
    dopoDa: inizio ? c.firstStopName : primaDa, dopoA: fine ? c.lastStopName : primaA,
  };
  if (inizio) {
    t.departureTime = c.departureTime;
    t.departureMin = c.departureMin;
    if ("firstStopName" in t || c.firstStopName) t.firstStopName = c.firstStopName;
  }
  if (fine) {
    t.arrivalTime = c.arrivalTime;
    t.arrivalMin = c.arrivalMin;
    if ("lastStopName" in t || c.lastStopName) t.lastStopName = c.lastStopName;
  }
  if ("stopCount" in t && parte === "tutta") t.stopCount = c.stopCount;
  if ("durationMin" in t && num(t.arrivalMin) && num(t.departureMin)) t.durationMin = Math.max(0, t.arrivalMin - t.departureMin);
  return s;
}

const cambiata = (s: Spostamento | null | undefined): boolean => !!s && (
  s.depPrima !== s.depDopo || s.arrPrima !== s.arrDopo || s.primaDa !== s.dopoDa || s.primaA !== s.dopoA);

/** Era uguale alla copia di prima? Allora prende il nome di oggi. */
const nomeNuovo = (attuale: unknown, prima: string, dopo: string): unknown =>
  (typeof attuale === "string" && attuale === prima && prima !== dopo) ? dopo : attuale;

/**
 * Fra due corse un fuorilinea segue quella a cui è attaccato: il rientro parte
 * all'arrivo della corsa prima, l'uscita arriva alla partenza della corsa
 * dopo. Conta la distanza di prima; a pari distanza segue la corsa prima.
 */
function seguiLaDopo(partenza: number, arrivo: number, arrPrec: number | null, depSucc: number | null): boolean {
  if (depSucc == null) return false;
  if (arrPrec == null) return true;
  return depSucc - arrivo < partenza - arrPrec;
}

/* ──────────────────────────── turni macchina ──────────────────────────── */

const eCorsa = (e: any) => e && (e.type === "trip" || (!e.type && e.tripId));

/**
 * Le corse di oggi in un turni macchina salvato (`result.shifts[].trips[]`),
 * con i fuorilinea, le uscite e i rientri agganciati, i totali del turno e
 * le ore di servizio del riepilogo. Le copie dei turni guida dentro il giro
 * (`result.vcsp.crew`) si aggiornano con le stesse regole dei turni guida.
 */
export function aggiornaTurniMacchina(result: unknown, corse: Map<string, CorsaOggi>): EsitoOrari {
  const valore: any = result && typeof result === "object" ? structuredClone(result) : result;
  const out: EsitoOrari = { valore, corseAggiornate: 0, corseSparite: [], conflitti: [], turniToccati: [], esempi: [] };
  const shifts: any[] = Array.isArray(valore?.shifts) ? valore.shifts : [];
  const sparite = new Set<string>();

  for (const sh of shifts) {
    const voci: any[] = Array.isArray(sh?.trips) ? sh.trips : [];
    const sp = new Map<number, Spostamento>();
    voci.forEach((e, i) => {
      if (!eCorsa(e)) return;
      const s = aggiornaCopia(e, corse);
      if (s) sp.set(i, s);
      else if (typeof e.tripId === "string" && e.tripId) sparite.add(e.tripId);
    });
    const toccato = [...sp.values()].some(cambiata);
    if (!toccato) continue;
    const vid = String(sh.vehicleId ?? "?");
    out.turniToccati.push(vid);
    const inizioPrima = num(sh.startMin) ? sh.startMin : null;
    const finePrima = num(sh.endMin) ? sh.endMin : null;

    // le voci non di servizio seguono la corsa a cui sono attaccate: la prima
    // (quel che viene dopo l'arrivo) o la dopo (quel che porta alla partenza)
    voci.forEach((e, i) => {
      if (eCorsa(e)) return;
      let iPrima = -1, iDopo = -1;
      for (let j = i - 1; j >= 0; j--) if (eCorsa(voci[j])) { iPrima = j; break; }
      for (let j = i + 1; j < voci.length; j++) if (eCorsa(voci[j])) { iDopo = j; break; }
      const prima = sp.get(iPrima), dopo = sp.get(iDopo);
      const dPrima = prima ? prima.arrDopo - prima.arrPrima : 0;
      const dDopo = dopo ? dopo.depDopo - dopo.depPrima : 0;
      if (e.type === "depot") {
        // rientro a metà giornata: esce all'arrivo, riparte per la partenza dopo
        spostaCampo(e, "departureMin", "departureTime", dPrima);
        spostaCampo(e, "arrivalMin", "arrivalTime", dDopo);
      } else if (iPrima < 0) {
        spostaCampo(e, "departureMin", "departureTime", dDopo);
        spostaCampo(e, "arrivalMin", "arrivalTime", dDopo);
      } else {
        const prec = voci[iPrima];
        const succ = iDopo >= 0 ? voci[iDopo] : null;
        const arrPrec = prima ? prima.arrPrima : (num(prec?.arrivalMin) ? prec.arrivalMin : null);
        const depSucc = dopo ? dopo.depPrima : (num(succ?.departureMin) ? succ.departureMin : null);
        const d = num(e.departureMin) && num(e.arrivalMin) && seguiLaDopo(e.departureMin, e.arrivalMin, arrPrec, depSucc) ? dDopo : dPrima;
        spostaCampo(e, "departureMin", "departureTime", d);
        spostaCampo(e, "arrivalMin", "arrivalTime", d);
        // fra due corse: il vuoto non parte prima dell'arrivo della corsa prima
        if (num(e.departureMin) && num(prec?.arrivalMin) && e.departureMin < prec.arrivalMin && num(e.arrivalMin) && e.arrivalMin >= prec.arrivalMin) {
          e.departureMin = prec.arrivalMin;
          if (typeof e.departureTime === "string") e.departureTime = oraCome(e.departureTime, e.departureMin);
        }
        // e non arriva dopo la partenza della corsa dopo
        if (succ && num(e.arrivalMin) && num(succ.departureMin) && e.arrivalMin > succ.departureMin && num(e.departureMin) && e.departureMin <= succ.departureMin) {
          e.arrivalMin = succ.departureMin;
          if (typeof e.arrivalTime === "string") e.arrivalTime = oraCome(e.arrivalTime, e.arrivalMin);
        }
      }
      if (prima) e.firstStopName = nomeNuovo(e.firstStopName, prima.primaA, prima.dopoA);
      if (dopo) e.lastStopName = nomeNuovo(e.lastStopName, dopo.primaDa, dopo.dopoDa);
    });

    // la vettura ce la fa ancora? ogni voce finisce prima che cominci la dopo
    for (let i = 0; i + 1 < voci.length; i++) {
      const a = voci[i], b = voci[i + 1];
      if (num(a?.arrivalMin) && num(b?.departureMin) && a.arrivalMin > b.departureMin) {
        const cosa = (x: any) => eCorsa(x) ? `${x.routeName ?? "corsa"} ${hhmm(x.departureMin)}` : String(x.routeName ?? x.type ?? "vuoto");
        out.conflitti.push(`vettura ${vid}: ${cosa(a)} arriva alle ${hhmm(a.arrivalMin)}, dopo la partenza di ${cosa(b)} (${hhmm(b.departureMin)})`);
      }
    }

    // i totali del turno
    const conOrari = voci.filter(e => num(e?.departureMin) && num(e?.arrivalMin));
    if (conOrari.length) {
      const inizio = Math.min(...conOrari.map(e => e.departureMin));
      const fine = Math.max(...conOrari.map(e => e.arrivalMin));
      if (num(sh.startMin)) sh.startMin = inizio;
      if (num(sh.endMin)) sh.endMin = fine;
      if (num(sh.firstOut) && inizioPrima != null) sh.firstOut += inizio - inizioPrima;
      if (num(sh.lastIn) && finePrima != null) sh.lastIn += fine - finePrima;
      if (num(sh.shiftDuration)) sh.shiftDuration = fine - inizio;
    }
    if (num(sh.totalServiceMin)) {
      let d = 0;
      for (const s of sp.values()) d += (s.arrDopo - s.depDopo) - (s.arrPrima - s.depPrima);
      sh.totalServiceMin += d;
    }
    for (const s of sp.values()) {
      if (!cambiata(s)) continue;
      out.corseAggiornate++;
      if (out.esempi.length < 6) out.esempi.push(`vettura ${vid}: corsa delle ${hhmm(s.depDopo)}, arrivo ${hhmm(s.arrPrima)} → ${hhmm(s.arrDopo)}${s.primaA !== s.dopoA ? ` (${s.primaA} → ${s.dopoA})` : ""}`);
    }
  }

  // le corse scoperte del giro: solo la copia
  for (const u of (Array.isArray(valore?.unassigned) ? valore.unassigned : [])) {
    const s = aggiornaCopia(u, corse);
    if (cambiata(s)) out.corseAggiornate++;
  }

  // il riepilogo: le ore di servizio e l'efficienza seguono le percorrenze
  if (out.turniToccati.length && valore?.summary && typeof valore.summary === "object") {
    const servizio = shifts.reduce((a, s) => a + (num(s?.totalServiceMin) ? s.totalServiceMin : 0), 0);
    const vuoto = shifts.reduce((a, s) => a + (num(s?.totalDeadheadMin) ? s.totalDeadheadMin : 0), 0);
    if (num(valore.summary.totalServiceHours)) valore.summary.totalServiceHours = +(servizio / 60).toFixed(1);
    if (num(valore.summary.efficiency) && servizio > 0) valore.summary.efficiency = +((servizio / (servizio + vuoto)) * 100).toFixed(1);
  }

  // i turni guida dentro il giro (relazione e stampa li usano se non c'è un turni guida salvato)
  if (valore?.vcsp?.crew && typeof valore.vcsp.crew === "object") {
    const g = aggiornaTurniGuida(valore.vcsp.crew, corse, []);
    valore.vcsp.crew = g.valore;
  }

  out.corseSparite = [...sparite];
  return out;
}

/* ───────────────────────────── turni guida ───────────────────────────── */

interface CorsaSuVettura extends Spostamento { vettura: string }

/**
 * Chi prende la vettura non la prende prima che arrivi. Quando la presa era
 * all'arrivo (stesso minuto del rilascio) e l'arrivo slitta in avanti, la
 * presa va con lui: 13:54 → 13:55 per tutti e due, non «lascia alle 13:55,
 * prende alle 13:54».
 */
function presaDopoIlRilascio(h: any): boolean {
  if (!num(h?.atMin) || !num(h?.takenMin) || h.takenMin >= h.atMin) return false;
  h.takenMin = h.atMin;
  if (typeof h.takenTime === "string") h.takenTime = oraCome(h.takenTime, h.takenMin);
  return true;
}

/**
 * I passaggi di vettura già salvati con la presa prima del rilascio (nati
 * da un aggiornamento precedente): li rimette in ordine, con le frasi, anche
 * se oggi nessuna corsa cambia. Ritorna i turni toccati.
 */
export function sistemaCambi(result: unknown): string[] {
  const valore: any = result;
  const toccati = new Set<string>();
  for (const sh of (Array.isArray(valore?.driverShifts) ? valore.driverShifts : [])) {
    const hs: any[] = Array.isArray(sh?.handovers) ? sh.handovers : [];
    let cambio = false;
    for (const h of hs) {
      if (!h || typeof h !== "object" || !presaDopoIlRilascio(h)) continue;
      if (num(h.unattendedMin)) h.unattendedMin = Math.max(0, h.takenMin - h.atMin);
      if ("label" in h || "description" in h) Object.assign(h, testiDelCambio(h));
      cambio = true;
    }
    if (cambio) {
      toccati.add(String(sh?.driverId ?? "?"));
      if (Array.isArray(sh.vehicleHandoverLabels) && sh.vehicleHandoverLabels.length === hs.length) {
        sh.vehicleHandoverLabels = hs.map(h => h.label);
      }
    }
  }
  for (const h of (Array.isArray(valore?.handovers) ? valore.handovers : [])) {
    if (h && typeof h === "object" && presaDopoIlRilascio(h) && num(h.unattendedMin)) h.unattendedMin = Math.max(0, h.takenMin - h.atMin);
  }
  return [...toccati].sort();
}

/** Le frasi di un cambio in linea viste dal turno (handover_texts del motore). */
export function testiDelCambio(h: any): { description: string; detail: string; label: string } {
  const isOut = h.role !== "incoming";
  const node = h.kind === "depot" ? "deposito" : (h.clusterName || h.atStop || "?");
  const other = String(h.otherDriver ?? "");
  const left = hhmm(num(h.atMin) ? h.atMin : 0);
  const taken = hhmm(num(h.takenMin) ? h.takenMin : (num(h.atMin) ? h.atMin : 0));
  const unattended = num(h.unattendedMin) ? Math.trunc(h.unattendedMin) : 0;
  const parts: string[] = [];
  let desc: string, label: string;
  if (isOut) {
    desc = `In ${node} lascia la vettura ${h.vehicleId} al turno ${other}`;
    if (h.kind === "depot") parts.push(`la riprende il turno ${other} alle ${taken}`);
    else if (unattended > 0) parts.push(`vettura ferma senza conducente ${unattended}′ (${left}→${taken})`);
    else parts.push(`la prende subito alle ${taken}`);
    if (h.mode === "walk") parts.push(`prosegue a piedi sulla vettura ${h.otherVehicle ?? ""}`.trimEnd());
    else if (h.mode === "car") parts.push("rientra in deposito con auto aziendale");
    label = `${left} · ${desc}`;
  } else {
    desc = `In ${node} prende la vettura ${h.vehicleId} dal turno ${other}`;
    if (h.kind === "depot") parts.push(`rientrata in deposito alle ${left}`);
    else if (unattended > 0) parts.push(`lasciata alle ${left}, ferma senza conducente ${unattended}′`);
    else parts.push(`lasciata alle ${left}`);
    if (h.mode === "walk") parts.push(`arriva a piedi dalla vettura ${h.otherVehicle ?? ""}`.trimEnd());
    else if (h.mode === "car") parts.push("arriva con auto aziendale");
    label = `${taken} · ${desc}`;
  }
  if (h.cutType === "intra" && h.routeName) parts.push(`cambio a metà corsa della linea ${h.routeName}`);
  return { description: desc, detail: parts.filter(Boolean).join(" · "), label };
}

/**
 * Le corse di oggi in un turni guida salvato (`driverShifts[].riprese[]`),
 * con i confini delle riprese, i fuorilinea, i viaggi in auto aziendale e i
 * cambi in linea agganciati. `punti` dà il nome del nodo ai cambi che
 * cambiano capolinea (vuoto: resta il nome di prima).
 */
export function aggiornaTurniGuida(result: unknown, corse: Map<string, CorsaOggi>, punti: PuntoDiCambioNome[]): EsitoOrari {
  const valore: any = result && typeof result === "object" ? structuredClone(result) : result;
  const out: EsitoOrari = { valore, corseAggiornate: 0, corseSparite: [], conflitti: [], turniToccati: [], esempi: [] };
  const shifts: any[] = Array.isArray(valore?.driverShifts) ? valore.driverShifts : [];
  const sparite = new Set<string>();
  const perVettura = new Map<string, CorsaSuVettura[]>();
  const toccati = new Set<string>();

  // le corse spezzate da un cambio a metà corsa compaiono in due riprese:
  // la copia che parte prima è la prima metà, l'altra la seconda
  const copie = new Map<string, any[]>();
  for (const sh of shifts) for (const rip of (Array.isArray(sh?.riprese) ? sh.riprese : [])) {
    for (const t of (Array.isArray(rip?.trips) ? rip.trips : [])) {
      if (typeof t?.tripId !== "string" || !t.tripId) continue;
      const l = copie.get(t.tripId) ?? [];
      l.push(t);
      copie.set(t.tripId, l);
    }
  }
  const parteDi = (t: any): Parte => {
    const l = copie.get(t.tripId) ?? [];
    if (l.length < 2) return "tutta";
    const ord = [...l].sort((a, b) => (num(a.departureMin) ? a.departureMin : 0) - (num(b.departureMin) ? b.departureMin : 0));
    return ord[0] === t ? "inizio" : ord[ord.length - 1] === t ? "fine" : "mezzo";
  };
  const parti = new Map<any, Parte>();
  for (const l of copie.values()) for (const t of l) parti.set(t, parteDi(t));

  for (const sh of shifts) {
    const cod = String(sh?.driverId ?? "?");
    for (const rip of (Array.isArray(sh?.riprese) ? sh.riprese : [])) {
      const trips: any[] = Array.isArray(rip?.trips) ? rip.trips : [];
      const sp: Spostamento[] = [];
      for (const t of trips) {
        const s = aggiornaCopia(t, corse, parti.get(t) ?? "tutta");
        if (!s) { if (typeof t?.tripId === "string" && t.tripId) sparite.add(t.tripId); continue; }
        sp.push(s);
        const v = String(t.vehicleId ?? (rip.vehicleIds?.[0] ?? ""));
        if (v) {
          const l = perVettura.get(v) ?? [];
          l.push({ ...s, vettura: v });
          perVettura.set(v, l);
        }
        if (cambiata(s)) {
          out.corseAggiornate++;
          if (out.esempi.length < 6) out.esempi.push(`turno ${cod}: corsa delle ${hhmm(s.depDopo)}, arrivo ${hhmm(s.arrPrima)} → ${hhmm(s.arrDopo)}${s.primaA !== s.dopoA ? ` (${s.primaA} → ${s.dopoA})` : ""}`);
        }
      }
      if (!sp.some(cambiata)) continue;
      toccati.add(cod);
      trips.sort((a, b) => (num(a.departureMin) ? a.departureMin : 0) - (num(b.departureMin) ? b.departureMin : 0));

      const perDep = [...sp].sort((a, b) => a.depPrima - b.depPrima);
      const prima = perDep[0];
      const ultima = [...sp].sort((a, b) => b.arrPrima - a.arrPrima)[0];
      const dInizio = prima.depDopo - prima.depPrima;
      const dFine = ultima.arrDopo - ultima.arrPrima;

      spostaCampo(rip, "serviceStartMin", "serviceStartTime", dInizio);
      spostaCampo(rip, "startMin", "startTime", dInizio);
      spostaCampo(rip, "serviceEndMin", "serviceEndTime", dFine);
      spostaCampo(rip, "endMin", "endTime", dFine);
      if (num(rip.workMin)) rip.workMin += dFine - dInizio;
      if (num(rip.pulloutMin) && rip.startsAtDepot) { /* durata dell'uscita: resta */ }

      const daPrima = rip.transferToStop;
      rip.transferToStop = nomeNuovo(rip.transferToStop, prima.primaDa, prima.dopoDa);
      if (rip.transferToStop !== daPrima && punti.length) rip.transferToCluster = puntoDellaFermata(rip.transferToStop, punti)?.id ?? rip.transferToCluster ?? null;
      const aPrima = rip.lastStop;
      rip.lastStop = nomeNuovo(rip.lastStop, ultima.primaA, ultima.dopoA);
      if (rip.lastStop !== aPrima && punti.length) rip.lastCluster = puntoDellaFermata(rip.lastStop, punti)?.id ?? rip.lastCluster ?? null;

      // i fuorilinea della ripresa: seguono la corsa a cui sono attaccati
      // (il rientro la prima, l'uscita la dopo; prima di tutte: la dopo)
      for (const dh of (Array.isArray(rip.deadheads) ? rip.deadheads : [])) {
        if (!num(dh?.departureMin) || !num(dh?.arrivalMin)) continue;
        const pr = [...sp].filter(s => s.arrPrima <= dh.departureMin).sort((a, b) => b.arrPrima - a.arrPrima)[0];
        const ds = [...sp].filter(s => s.depPrima >= dh.arrivalMin).sort((a, b) => a.depPrima - b.depPrima)[0];
        const d = seguiLaDopo(dh.departureMin, dh.arrivalMin, pr ? pr.arrPrima : null, ds ? ds.depPrima : null)
          ? ds!.depDopo - ds!.depPrima
          : (pr ? pr.arrDopo - pr.arrPrima : 0);
        spostaCampo(dh, "departureMin", "departureTime", d);
        spostaCampo(dh, "arrivalMin", "arrivalTime", d);
        if (pr && ds && dh.departureMin < pr.arrDopo && dh.arrivalMin >= pr.arrDopo) {
          dh.departureMin = pr.arrDopo;
          if (typeof dh.departureTime === "string") dh.departureTime = oraCome(dh.departureTime, dh.departureMin);
        }
        if (pr && ds && dh.arrivalMin > ds.depDopo) {
          dh.arrivalMin = ds.depDopo;
          if (typeof dh.arrivalTime === "string") dh.arrivalTime = oraCome(dh.arrivalTime, dh.arrivalMin);
        }
        if (pr) dh.fromStop = nomeNuovo(dh.fromStop, pr.primaA, pr.dopoA);
        if (ds) dh.toStop = nomeNuovo(dh.toStop, ds.primaDa, ds.dopoDa);
      }

      // l'auto aziendale: porta all'inizio della ripresa, riprende alla fine
      const auto = (o: any, d: number, nomePrima: unknown, nomeDopo: unknown) => {
        if (!o || typeof o !== "object") return;
        spostaCampo(o, "departMin", "departTime", d);
        spostaCampo(o, "arriveMin", "arriveTime", d);
        if (typeof o.description === "string" && typeof nomePrima === "string" && typeof nomeDopo === "string" && nomePrima !== nomeDopo) {
          const np = puntoDellaFermata(nomePrima, punti)?.name, nd = puntoDellaFermata(nomeDopo, punti)?.name;
          if (np && nd && np !== nd) o.description = o.description.split(np).join(nd);
        }
      };
      auto(rip.carPoolOut, dInizio, daPrima, rip.transferToStop);
      auto(rip.carPoolReturn, dFine, aPrima, rip.lastStop);
    }
  }

  // i cambi in linea: lasciata all'arrivo dell'ultima corsa sulla vettura,
  // presa alla partenza della prima corsa dopo
  const ancore = (h: any) => {
    const l = perVettura.get(String(h?.vehicleId ?? "")) ?? [];
    const at = num(h?.atMin) ? h.atMin : null;
    const taken = num(h?.takenMin) ? h.takenMin : at;
    const lasciata = at == null ? undefined : l.filter(s => s.arrPrima <= at).sort((a, b) => b.arrPrima - a.arrPrima)[0];
    const presa = taken == null ? undefined : l.filter(s => s.depPrima >= taken).sort((a, b) => a.depPrima - b.depPrima)[0];
    return { lasciata, presa };
  };
  const aggiornaCambio = (h: any, conTesti: boolean): boolean => {
    if (!h || typeof h !== "object") return false;
    const { lasciata, presa } = ancore(h);
    const dL = lasciata ? lasciata.arrDopo - lasciata.arrPrima : 0;
    const dP = presa ? presa.depDopo - presa.depPrima : 0;
    const stopPrima = h.atStop;
    if (lasciata) h.atStop = nomeNuovo(h.atStop, lasciata.primaA, lasciata.dopoA);
    const nodoCambiato = h.atStop !== stopPrima && h.kind !== "depot";
    if (!dL && !dP && !nodoCambiato) return false;
    spostaCampo(h, "atMin", "atTime", dL);
    spostaCampo(h, "takenMin", "takenTime", dP);
    presaDopoIlRilascio(h);
    if (num(h.unattendedMin) && num(h.atMin) && num(h.takenMin)) h.unattendedMin = Math.max(0, h.takenMin - h.atMin);
    if (nodoCambiato && punti.length) {
      const p = puntoDellaFermata(h.atStop, punti);
      if (p) { h.cluster = p.id; h.clusterName = p.name; }
      else { h.cluster = null; h.clusterName = h.atStop; }
    }
    if (conTesti && ("label" in h || "description" in h)) Object.assign(h, testiDelCambio(h));
    return true;
  };
  for (const sh of shifts) {
    const hs: any[] = Array.isArray(sh?.handovers) ? sh.handovers : [];
    let cambio = false;
    for (const h of hs) cambio = aggiornaCambio(h, true) || cambio;
    if (cambio) {
      toccati.add(String(sh?.driverId ?? "?"));
      if (Array.isArray(sh.vehicleHandoverLabels) && sh.vehicleHandoverLabels.length === hs.length) {
        sh.vehicleHandoverLabels = hs.map(h => h.label);
      }
    }
  }
  for (const h of (Array.isArray(valore?.handovers) ? valore.handovers : [])) aggiornaCambio(h, false);

  // le corse scoperte: solo la copia
  for (const u of (Array.isArray(valore?.unassignedTrips) ? valore.unassignedTrips : [])) {
    const s = aggiornaCopia(u, corse);
    if (cambiata(s)) out.corseAggiornate++;
  }

  // due corse dello stesso turno sulla stessa vettura che ora si accavallano
  for (const sh of shifts) {
    for (const rip of (Array.isArray(sh?.riprese) ? sh.riprese : [])) {
      const ts: any[] = (Array.isArray(rip?.trips) ? rip.trips : []).filter((t: any) => num(t?.departureMin) && num(t?.arrivalMin));
      for (let i = 0; i + 1 < ts.length; i++) {
        if (ts[i].arrivalMin > ts[i + 1].departureMin) {
          out.conflitti.push(`turno ${sh.driverId}: la corsa delle ${hhmm(ts[i].departureMin)} arriva alle ${hhmm(ts[i].arrivalMin)}, dopo la partenza delle ${hhmm(ts[i + 1].departureMin)}`);
        }
      }
    }
  }

  out.turniToccati = [...toccati];
  out.corseSparite = [...sparite];
  return out;
}

/**
 * Riporta in un turno guida l'esito della verifica della Fucina (crew_tools
 * «validate»): tipologia, verifica normativa, nastro, lavoro, interruzione,
 * pre-turno e trasferimenti. Come fa la Fucina dopo un ritocco a mano.
 */
export function applicaVerifica(sh: any, rr: any): void {
  if (!sh || !rr || typeof rr !== "object" || rr.error) return;
  if (typeof rr.type === "string") sh.type = rr.type;
  if (rr.bdsValidation) sh.bdsValidation = rr.bdsValidation;
  if (rr.workCalculation) sh.workCalculation = rr.workCalculation;
  if (num(rr.workMin)) { sh.workMin = rr.workMin; sh.work = durata(rr.workMin); }
  if (num(rr.nastroMin)) { sh.nastroMin = rr.nastroMin; sh.nastro = durata(rr.nastroMin); }
  if (num(rr.interruptionMin)) {
    sh.interruptionMin = rr.interruptionMin;
    sh.interruption = rr.interruptionMin > 0 ? durata(rr.interruptionMin) : null;
  }
  if (num(rr.nastroStartMin)) { sh.nastroStartMin = rr.nastroStartMin; sh.nastroStart = hhmm(Math.max(0, rr.nastroStartMin)); }
  if (num(rr.nastroEndMin)) { sh.nastroEndMin = rr.nastroEndMin; sh.nastroEnd = hhmm(rr.nastroEndMin); }
  if (num(rr.preTurnoMin)) sh.preTurnoMin = rr.preTurnoMin;
  if (num(rr.transferMin)) sh.transferMin = rr.transferMin;
  if (num(rr.transferBackMin)) sh.transferBackMin = rr.transferBackMin;
}

/** Il riepilogo dei turni guida dopo l'aggiornamento (i campi che dipendono dagli orari). */
export function ricalcolaRiepilogo(result: any): void {
  const shifts: any[] = Array.isArray(result?.driverShifts) ? result.driverShifts : [];
  const s = result?.summary;
  if (!s || typeof s !== "object" || !shifts.length) return;
  const n = shifts.length;
  const work = shifts.reduce((a, x) => a + (num(x?.workMin) ? x.workMin : 0), 0);
  const nastro = shifts.reduce((a, x) => a + (num(x?.nastroMin) ? x.nastroMin : 0), 0);
  const perTipo: Record<string, number> = { intero: 0, semiunico: 0, spezzato: 0, supplemento: 0 };
  for (const x of shifts) if (typeof x?.type === "string") perTipo[x.type] = (perTipo[x.type] ?? 0) + 1;
  const suppl = perTipo.supplemento ?? 0;
  const princ = Math.max(n - suppl, 1);
  if (num(s.totalWorkHours)) s.totalWorkHours = Math.round((work / 60) * 10) / 10;
  if (num(s.avgWorkMin)) s.avgWorkMin = Math.round(work / n);
  if (num(s.totalNastroHours)) s.totalNastroHours = Math.round((nastro / 60) * 10) / 10;
  if (num(s.avgNastroMin)) s.avgNastroMin = Math.round(nastro / n);
  if (s.byType && typeof s.byType === "object") s.byType = { ...s.byType, ...perTipo };
  if (num(s.semiunicoPct)) s.semiunicoPct = Math.round(((perTipo.semiunico ?? 0) / princ) * 1000) / 10;
  if (num(s.spezzatoPct)) s.spezzatoPct = Math.round(((perTipo.spezzato ?? 0) / princ) * 1000) / 10;
  if (num(s.totalSupplementi)) s.totalSupplementi = suppl;
  if (num(s.totalDriverShifts)) s.totalDriverShifts = n - suppl;
}
