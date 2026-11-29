/**
 * L'ORARIO DA TABELLA: corse con orari esatti, una per riga, sui percorsi del
 * progetto. Serve a ricostruire in Planning Studio un servizio che esiste solo
 * su carta (i fogli turno in PDF, un orario in Excel): ogni riga dice linea,
 * codice del percorso, partenza e arrivo, e la corsa nasce con quegli orari.
 *
 * La generazione a cadenza (trips/generate) non basta: gli orari veri sono
 * irregolari, e una chiamata per corsa sarebbe centinaia di scritture.
 *
 * Funzioni pure: le linee, i percorsi, le fermate e le corse modello le passa
 * chi chiama (la rotta in planning-studio-trips-ext).
 *
 *  - Il percorso si sceglie per CODICE (quello della tabella, «1/3A»; «91»
 *    vale anche «91A» se l'andata è una sola), altrimenti per CAPOLINEA (la
 *    prima e l'ultima fermata somigliano a «da» e «a» della riga).
 *  - Gli orari intermedi vengono da una corsa MODELLO dello stesso percorso,
 *    di qualunque validità (le soste alle fermate restano, i tempi di marcia si
 *    stirano fino all'arrivo della riga); se il percorso non ha corse, dalle
 *    DISTANZE fra le fermate.
 *  - Una riga che arriva a un capolinea diverso da quello del percorso scelto
 *    resta un AVVISO: la corsa farebbe tutto il percorso in meno tempo.
 */

export interface RigaTabella {
  linea: string;
  /** il codice del percorso come lo scrive la tabella («1/3A», «91R») */
  percorso?: string | null;
  /** "HH:MM"; oltre la mezzanotte 24:xx, 25:xx */
  partenza: string;
  arrivo: string;
  da?: string | null;
  a?: string | null;
  /** il codice della corsa da scrivere (ps_trips.codice) */
  codice?: string | null;
}

export interface FermataDelPercorso { stopId: string; nome: string; lat: number | null; lon: number | null }

export interface PercorsoDelProgetto {
  id: string;
  routeId: string;
  codice: string | null;
  direzione: number;
  nome: string;
  headsign: string | null;
  fermate: FermataDelPercorso[];
}

export interface OrarioModello {
  tripId: string;
  variantId: string;
  /** gli orari alle fermate, in secondi dalla mezzanotte, in ordine */
  fermate: { stopId: string; arrivo: number; partenza: number; pickup?: number | null; dropOff?: number | null; timepoint?: number | null }[];
  headsign: string | null;
  serviceLabel: string | null;
}

export interface CorsaDaCreare {
  riga: number;
  routeId: string;
  variantId: string;
  linea: string;
  percorso: string | null;
  partenza: number;
  arrivo: number;
  codice: string | null;
  headsign: string | null;
  direzione: number;
  serviceLabel: string | null;
  /** come è stato scelto il percorso */
  scelta: "codice" | "codice+A" | "capolinea";
  /** da dove vengono gli orari intermedi */
  modello: "corsa" | "distanze";
  fermate: { stopId: string; arrivo: number; partenza: number; pickup: number; dropOff: number; timepoint: number }[];
  avvisi: string[];
}

export interface EsitoTabella {
  corse: CorsaDaCreare[];
  errori: { riga: number; linea: string; percorso: string | null; partenza: string; errore: string }[];
}

const ORA_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** "HH:MM" (o HH:MM:SS) in secondi; oltre la mezzanotte resta oltre (25:22). */
export function secondi(hhmm: string): number | null {
  const m = ORA_RE.exec(String(hhmm ?? "").trim());
  if (!m) return null;
  const s = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
  return Number(m[2]) < 60 ? s : null;
}

export function hms(s: number): string {
  const t = Math.max(0, Math.round(s));
  return `${String(Math.floor(t / 3600)).padStart(2, "0")}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

const codiceNorm = (s: unknown) => String(s ?? "").toUpperCase().replace(/[\s.]+/g, "");

/** Il nome di una fermata ridotto alle parole che contano («P.zza Ugo Bassi» → UGO BASSI). */
function parole(s: unknown): Set<string> {
  const t = String(s ?? "").toUpperCase()
    .replace(/P\.?\s*ZZA|PIAZZA|PIAZZALE|P\.?\s*LE/g, " ")
    .replace(/[^A-Z0-9À-Ü]+/g, " ");
  const vuote = new Set(["CAPOLINEA", "CAP", "VIA", "VIALE", "DELLA", "DELLE", "DEL", "DEI", "CENTRO", "DIREZ", "FERMATA"]);
  return new Set(t.split(" ").filter((w) => w.length >= 3 && !vuote.has(w)));
}

/** Due nomi di fermata si somigliano se hanno una parola che conta in comune. */
export function stessoPosto(a: unknown, b: unknown): boolean {
  const pa = parole(a), pb = parole(b);
  for (const w of pa) if (pb.has(w)) return true;
  return false;
}

/**
 * Il percorso della riga fra quelli della linea: per codice, per codice con la
 * «A» dell'andata, per capolinea. null se nessuno o più d'uno.
 */
export function scegliPercorso(riga: RigaTabella, percorsi: PercorsoDelProgetto[]):
  { percorso: PercorsoDelProgetto; scelta: CorsaDaCreare["scelta"] } | { errore: string } {
  const cod = codiceNorm(riga.percorso);
  if (cod) {
    const esatti = percorsi.filter((p) => codiceNorm(p.codice) === cod);
    if (esatti.length === 1) return { percorso: esatti[0]!, scelta: "codice" };
    if (esatti.length > 1) {
      const per = esatti.filter((p) => capolineaCombaciano(riga, p));
      if (per.length === 1) return { percorso: per[0]!, scelta: "codice" };
    }
    const conA = percorsi.filter((p) => codiceNorm(p.codice) === `${cod}A`);
    if (conA.length === 1) return { percorso: conA[0]!, scelta: "codice+A" };
  }
  if (riga.da && riga.a) {
    const per = percorsi.filter((p) => capolineaCombaciano(riga, p));
    if (per.length === 1) return { percorso: per[0]!, scelta: "capolinea" };
    if (per.length > 1) {
      return { errore: `più percorsi della linea vanno da «${riga.da}» a «${riga.a}» (${per.map((p) => p.codice ?? p.nome).join(", ")}): indica il codice` };
    }
  }
  return { errore: cod ? `nessun percorso della linea con codice «${riga.percorso}»` : "riga senza codice del percorso e senza capolinea riconoscibili" };
}

function capolineaCombaciano(riga: RigaTabella, p: PercorsoDelProgetto): boolean {
  const f = p.fermate;
  if (f.length < 2) return false;
  return stessoPosto(riga.da, f[0]!.nome) && stessoPosto(riga.a, f[f.length - 1]!.nome);
}

/**
 * Gli orari alle fermate dalla corsa modello, stirati fino all'arrivo: le
 * soste restano quelle del modello, i tempi di marcia si scalano.
 */
export function orariDaModello(modello: OrarioModello["fermate"], partenza: number, arrivo: number) {
  const n = modello.length;
  const base = modello[0]!.partenza;
  const relArr = modello.map((f) => f.arrivo - base);
  const relDep = modello.map((f) => f.partenza - base);
  let marcia = 0, soste = 0;
  for (let i = 1; i < n; i++) {
    marcia += Math.max(0, relArr[i]! - relDep[i - 1]!);
    if (i < n - 1) soste += Math.max(0, relDep[i]! - relArr[i]!);
  }
  const durata = arrivo - partenza;
  const disponibile = durata - soste;
  // le soste non ci stanno: si tolgono, e la marcia prende tutto il tempo
  const tieniSoste = disponibile > 0;
  const k = marcia > 0 ? (tieniSoste ? disponibile : durata) / marcia : 0;
  const out: { arrivo: number; partenza: number }[] = [];
  let t = partenza;
  out.push({ arrivo: partenza, partenza });
  for (let i = 1; i < n; i++) {
    const arco = Math.max(0, relArr[i]! - relDep[i - 1]!);
    const a = t + arco * k;
    const sosta = i < n - 1 && tieniSoste ? Math.max(0, relDep[i]! - relArr[i]!) : 0;
    out.push({ arrivo: a, partenza: a + sosta });
    t = a + sosta;
  }
  // l'arrivo è quello della riga, al secondo
  out[n - 1] = { arrivo, partenza: arrivo };
  return out.map((x) => ({ arrivo: Math.round(x.arrivo), partenza: Math.round(x.partenza) }));
}

function metri(a: FermataDelPercorso, b: FermataDelPercorso): number {
  if (a.lat == null || a.lon == null || b.lat == null || b.lon == null) return 0;
  const r = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** Gli orari alle fermate in proporzione alle distanze fra le fermate (percorso senza corse). */
export function orariDaDistanze(fermate: FermataDelPercorso[], partenza: number, arrivo: number) {
  const n = fermate.length;
  const tratti = fermate.map((f, i) => (i === 0 ? 0 : metri(fermate[i - 1]!, f)));
  const tot = tratti.reduce((s, x) => s + x, 0);
  let cum = 0;
  return fermate.map((_, i) => {
    cum += tratti[i]!;
    const frac = tot > 0 ? cum / tot : i / Math.max(1, n - 1);
    const t = Math.round(partenza + frac * (arrivo - partenza));
    return { arrivo: i === n - 1 ? arrivo : t, partenza: i === n - 1 ? arrivo : t };
  });
}

/**
 * Dalla tabella alle corse da creare.
 *
 * linee: short_name → routeId; percorsi: per routeId; modelli: per variantId.
 */
export function corseDallaTabella(
  righe: RigaTabella[],
  linee: Map<string, string>,
  percorsi: Map<string, PercorsoDelProgetto[]>,
  modelli: Map<string, OrarioModello>,
): EsitoTabella {
  const esito: EsitoTabella = { corse: [], errori: [] };
  const lineaNorm = (s: unknown) => String(s ?? "").toUpperCase().replace(/\s+/g, "");
  const perNome = new Map([...linee].map(([k, v]) => [lineaNorm(k), v]));
  righe.forEach((r, i) => {
    const err = (errore: string) => esito.errori.push({ riga: i + 1, linea: String(r.linea ?? ""), percorso: r.percorso ?? null, partenza: String(r.partenza ?? ""), errore });
    const dep = secondi(r.partenza), arr = secondi(r.arrivo);
    if (dep == null || arr == null) { err("partenza o arrivo non sono orari HH:MM"); return; }
    if (arr <= dep) { err("l'arrivo non viene dopo la partenza"); return; }
    if (arr - dep > 4 * 3600) { err("corsa di più di quattro ore: orari da controllare"); return; }
    const routeId = perNome.get(lineaNorm(r.linea));
    if (!routeId) { err(`linea «${r.linea}» non trovata nel progetto`); return; }
    const scelto = scegliPercorso(r, percorsi.get(routeId) ?? []);
    if ("errore" in scelto) { err(scelto.errore); return; }
    const p = scelto.percorso;
    const avvisi: string[] = [];
    const ultima = p.fermate[p.fermate.length - 1];
    if (r.a && ultima && !stessoPosto(r.a, ultima.nome)) {
      avvisi.push(`arriva a «${r.a}», il percorso ${p.codice ?? p.nome} finisce a «${ultima.nome}»`);
    }
    const prima = p.fermate[0];
    if (r.da && prima && !stessoPosto(r.da, prima.nome)) {
      avvisi.push(`parte da «${r.da}», il percorso ${p.codice ?? p.nome} parte da «${prima.nome}»`);
    }
    const m = modelli.get(p.id);
    let fermate: CorsaDaCreare["fermate"];
    let modello: CorsaDaCreare["modello"];
    if (m && m.fermate.length >= 2) {
      const t = orariDaModello(m.fermate, dep, arr);
      fermate = m.fermate.map((f, k) => ({
        stopId: f.stopId, arrivo: t[k]!.arrivo, partenza: t[k]!.partenza,
        pickup: f.pickup ?? 0, dropOff: f.dropOff ?? 0, timepoint: f.timepoint ?? 1,
      }));
      modello = "corsa";
    } else if (p.fermate.length >= 2) {
      const t = orariDaDistanze(p.fermate, dep, arr);
      fermate = p.fermate.map((f, k) => ({ stopId: f.stopId, arrivo: t[k]!.arrivo, partenza: t[k]!.partenza, pickup: 0, dropOff: 0, timepoint: 1 }));
      modello = "distanze";
    } else {
      err(`il percorso ${p.codice ?? p.nome} non ha fermate`); return;
    }
    esito.corse.push({
      riga: i + 1, routeId, variantId: p.id, linea: String(r.linea), percorso: p.codice,
      partenza: dep, arrivo: arr, codice: r.codice ? String(r.codice).slice(0, 80) : null,
      headsign: m?.headsign ?? p.headsign ?? p.nome, direzione: p.direzione, serviceLabel: m?.serviceLabel ?? null,
      scelta: scelto.scelta, modello, fermate, avvisi,
    });
  });
  return esito;
}

/** Il riepilogo per linea e percorso, per l'anteprima. */
export function riepilogoTabella(e: EsitoTabella) {
  const per = new Map<string, { linea: string; percorso: string | null; corse: number; modello: string; scelta: string; avvisi: number }>();
  for (const c of e.corse) {
    const k = `${c.linea}|${c.percorso ?? c.variantId}`;
    const v = per.get(k) ?? { linea: c.linea, percorso: c.percorso, corse: 0, modello: c.modello, scelta: c.scelta, avvisi: 0 };
    v.corse += 1; v.avvisi += c.avvisi.length > 0 ? 1 : 0;
    per.set(k, v);
  }
  return [...per.values()].sort((a, b) => a.linea.localeCompare(b.linea, "it", { numeric: true }) || String(a.percorso).localeCompare(String(b.percorso)));
}
