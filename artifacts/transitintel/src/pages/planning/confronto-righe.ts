/**
 * Le righe del Confronto Scenari: tipi, formati, il vincitore di ogni riga e
 * le sezioni. Le usano la pagina e il PDF, così i due dicono le stesse cose.
 *
 * I costi arrivano già contati allo stesso modo per tutti i piani (server,
 * lib/confronto-piani.ts): tariffe uniche per vetture e guida, il costo
 * dichiarato dal calcolo a parte. Accanto ai totali i rapporti per persona,
 * per vettura e per km: piani che non coprono le stesse corse si confrontano
 * lì, non sui totali.
 */

/* ─── Tipi ─── */
export interface PlanningMetrics {
  routes: number; trips: number; stops: number; networkKm: number;
  population: number; coveredPopulation: number; coveragePct: number; comuniServed: number;
  trafficStopsMeasured: number; avgCongestion: number; stopsInCongestionPct: number;
  intermodalHubsServed: number; intermodalHubsTotal: number;
  populationIntermodalAccess: number; interchangeStops: number;
}
export interface MetrichePiano {
  corse: number; vetture: number; oreServizio: number; kmLinea: number; kmVuoto: number; costoVetture: number;
  kmVuotoPagati?: number | null;
  turni: number; interi: number; semiunici: number; spezzati: number; supplementi: number;
  oreLavoro: number; oreNastro: number; cambi: number; costoGuida: number; costoTotale: number;
  incasso: number | null; margine: number | null; copertura: number | null;
  costoDichiarato?: number | null; persone?: number;
  kmPerPersona?: number | null; kmPerVettura?: number | null;
  costoPerKm?: number | null; costoGuidaPerKm?: number | null; marginePerKm?: number | null;
  kmStimati?: boolean;
  /** il carico di lavoro dei turni guida (server: lib/carico-turni.ts, la stessa regola della relazione); null senza turni guida */
  caricoMedio?: number | null; caricoMax?: number | null; turniPesanti?: number | null; turniLeggeri?: number | null;
  quotaGuida?: number | null; guidaSenzaScendereMax?: number | null; turniOltre2hSenzaScendere?: number | null;
  senzaPausaMax?: number | null;
}
export interface Piano {
  chiave: string; nome: string;
  progetto: { id: string; name: string };
  turniMacchina: { id: string; name: string }; turniGuida: { id: string; name: string } | null;
  /** c'è la pianificazione (dalle corse dei turni); il nome viene da quando la dava il feed */
  materialized: boolean; pianificazioneDa?: "corse" | null;
  planning: PlanningMetrics; metriche: MetrichePiano;
}
export interface ScenarioDelProgetto {
  id: string; name: string; createdAt?: string | null; operativo?: boolean; udp?: string | null; vetture?: number | null;
  turniGuida: { id: string; name: string; createdAt?: string | null; operativo?: boolean; turni?: number | null }[];
}

export const LETTERE = ["A", "B", "C", "D"];

/* ─── Formati ─── */
export const nf = (v: number) => (isFinite(v) ? Math.round(v) : 0).toLocaleString("it-IT");
export const nf1 = (v: number) => (isFinite(v) ? v : 0).toLocaleString("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const pct = (v: number) => nf1(v) + "%";
export const eur = (v: number) => (v < 0 ? "−€ " : "€ ") + nf(Math.abs(v));
/** minuti come durata: 179 → «2h59» */
export const durata = (v: number) => {
  const m = Math.round(isFinite(v) ? Math.max(0, v) : 0);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
};
export const eur2 = (v: number) => (v < 0 ? "−€ " : "€ ")
  + (isFinite(v) ? Math.abs(v) : 0).toLocaleString("it-IT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export type Dir = "up" | "down" | "neutral";
export interface Riga {
  label: string;
  valori: (number | null)[];
  fmt: (v: number) => string;
  /** up = più alto meglio, down = più basso meglio, neutral = informativo */
  dir: Dir;
  hint?: string;
  /** un totale del giorno che cresce col servizio fatto (vetture, turni, costi):
   *  fra piani che coprono corse diverse lo vince chi ne fa meno, quindi in
   *  classifica non dà medaglie (classificaDelConfronto) */
  volume?: boolean;
}
export interface Sezione { chiave: string; titolo: string; righe: Riga[] }
export interface Gruppo { chiave: "turni" | "pianificazione"; titolo: string; sezioni: Sezione[] }

/** Le scelte di un progetto: ogni turno guida col suo turno macchina, e il turno macchina da solo. */
export function scelteDelProgetto(scenari: readonly ScenarioDelProgetto[]) {
  return scenari.map((s) => ({
    gruppo: `${s.name}${s.vetture != null ? ` · ${s.vetture} vetture` : ""}${s.operativo ? " · in esercizio" : ""}`,
    voci: [
      ...s.turniGuida.map((t) => ({
        valore: `${s.id}|${t.id}`,
        etichetta: `${t.name}${t.turni != null ? ` · ${t.turni} turni` : ""}${t.operativo ? " · in esercizio" : ""}`,
      })),
      { valore: `${s.id}|`, etichetta: "solo turni macchina" },
    ],
  }));
}

/** I piani migliori della riga (indici): più di uno se sono pari, nessuno sui neutri o con meno di due valori. */
export function vincitori(r: Riga): number[] {
  if (r.dir === "neutral") return [];
  const v = r.valori.map((x) => (x == null || !isFinite(x) ? null : x));
  const validi = v.filter((x): x is number => x != null);
  if (validi.length < 2) return [];
  const best = r.dir === "up" ? Math.max(...validi) : Math.min(...validi);
  return v.flatMap((x, i) => (x === best ? [i] : []));
}

/** Il piano migliore della riga (indice), o null se neutra o pari. */
export function migliore(r: Riga): number | null {
  const w = vincitori(r);
  return w.length === 1 ? w[0]! : null;
}

/** Quanti indicatori vince ogni piano (i pari non contano). */
export function vittorie(righe: Riga[], n: number): number[] {
  const out = new Array(n).fill(0);
  for (const r of righe) { const b = migliore(r); if (b != null) out[b] += 1; }
  return out;
}

/** Il testo della colonna «Vince»: la lettera del piano, «A = B» se sono pari, «—» se la riga non ha un verso. */
export function chiVince(r: Riga): { testo: string; unico: boolean } {
  const w = vincitori(r);
  if (w.length === 0) return { testo: "—", unico: false };
  return { testo: w.map((i) => LETTERE[i]).join(" = "), unico: w.length === 1 };
}

/* ─── Sezioni ─── */
const nullo = (x: number | null | undefined) => (x == null ? null : x);

export function sezioniDelConfronto(piani: Piano[]): Gruppo[] {
  const t = (f: (m: MetrichePiano) => number | null | undefined) => piani.map((p) => nullo(f(p.metriche)));
  // la pianificazione di un piano senza corse trovate non è zero: non c'è
  const p = (f: (m: PlanningMetrics) => number) => piani.map((x) => (x.materialized ? f(x.planning) : null));
  // se la rete paga anche i km a vuoto (impostazione dell'azienda) farne meno non è per forza meglio:
  // sono anche incasso, e chi vince lo dice il margine
  const vuotiPagati = piani.some((x) => (x.metriche.kmVuotoPagati ?? 0) > 0);
  return [
    {
      chiave: "turni", titolo: "Turni macchina e guida",
      sezioni: [
        { chiave: "macchina", titolo: "Turni macchina", righe: [
          { label: "Corse coperte", valori: t((m) => m.corse), fmt: nf, dir: "neutral" },
          { label: "Vetture", volume: true, valori: t((m) => m.vetture), fmt: nf, dir: "down", hint: "meno mezzi = più efficiente" },
          { label: "Ore di servizio", valori: t((m) => m.oreServizio), fmt: nf1, dir: "neutral" },
          { label: "Km in linea", valori: t((m) => m.kmLinea || null), fmt: nf1, dir: "neutral", hint: "dai percorsi delle corse" },
          { label: "Km a vuoto", valori: t((m) => m.kmVuoto), fmt: nf1, dir: vuotiPagati ? "neutral" : "down", volume: true,
            hint: vuotiPagati ? "la rete li paga: sono anche incasso, guarda il margine" : "non pagati: meno è meglio" },
          ...(vuotiPagati ? [{ label: "di cui pagati", valori: t((m) => m.kmVuotoPagati), fmt: nf1, dir: "neutral" as Dir,
            hint: "col corrispettivo della rete (impostazione dell'azienda)" }] : []),
          { label: "Costo vetture", volume: true, valori: t((m) => m.costoVetture), fmt: eur, dir: "down",
            hint: "fisso del mezzo + km in linea e a vuoto + rientri, stesse tariffe per tutti" },
        ] },
        { chiave: "guida", titolo: "Turni guida", righe: [
          { label: "Turni guida", volume: true, valori: t((m) => m.turni), fmt: nf, dir: "down" },
          { label: "di cui interi", valori: t((m) => m.interi), fmt: nf, dir: "neutral" },
          { label: "di cui semiunici", volume: true, valori: t((m) => m.semiunici), fmt: nf, dir: "down" },
          { label: "di cui spezzati", volume: true, valori: t((m) => m.spezzati), fmt: nf, dir: "down" },
          { label: "Supplementi", volume: true, valori: t((m) => m.supplementi), fmt: nf, dir: "down" },
          { label: "Ore di lavoro", valori: t((m) => m.oreLavoro), fmt: nf1, dir: "neutral" },
          { label: "Ore di nastro", valori: t((m) => m.oreNastro), fmt: nf1, dir: "neutral" },
          { label: "Cambi in linea", volume: true, valori: t((m) => m.cambi), fmt: nf, dir: "down", hint: "meno cambi = turni più stabili" },
          { label: "Costo guida", volume: true, valori: t((m) => m.costoGuida), fmt: eur, dir: "down",
            hint: "ore di lavoro × 27 €/h, +30% oltre 7h15, supplementi" },
        ] },
        { chiave: "carico", titolo: "Carico di lavoro dei turni guida", righe: [
          { label: "Indice di carico medio (0–100)", valori: t((m) => m.caricoMedio), fmt: nf1, dir: "down",
            hint: "lavoro, guida, guida senza scendere, pause e orari: la stessa regola della relazione" },
          { label: "Indice del turno più pesante", valori: t((m) => m.caricoMax), fmt: nf, dir: "down" },
          { label: "Turni pesanti (indice ≥ 60)", volume: true, valori: t((m) => m.turniPesanti), fmt: nf, dir: "down" },
          { label: "Turni leggeri (indice < 40)", valori: t((m) => m.turniLeggeri), fmt: nf, dir: "neutral" },
          { label: "Lavoro passato alla guida", valori: t((m) => m.quotaGuida), fmt: pct, dir: "neutral",
            hint: "più è alto, meno soste fra le corse" },
          { label: "Guida senza scendere (max)", valori: t((m) => m.guidaSenzaScendereMax), fmt: durata, dir: "down",
            hint: "corse una dietro l'altra con soste sotto i 5′" },
          { label: "Turni oltre 2h senza scendere", volume: true, valori: t((m) => m.turniOltre2hSenzaScendere), fmt: nf, dir: "down" },
          { label: "Senza una pausa di 15′ (max)", valori: t((m) => m.senzaPausaMax), fmt: durata, dir: "down" },
        ] },
        { chiave: "costi", titolo: "Costi, incasso e margine", righe: [
          { label: "Costo giornaliero", volume: true, valori: t((m) => m.costoTotale), fmt: eur, dir: "down", hint: "vetture + guida, stesse tariffe per tutti" },
          { label: "Incasso giornaliero", valori: t((m) => m.incasso), fmt: eur, dir: "neutral", hint: "corrispettivo chilometrico" },
          { label: "Margine giornaliero", volume: true, valori: t((m) => m.margine), fmt: eur, dir: "up", hint: "incasso − costo" },
          { label: "Copertura del costo", valori: t((m) => m.copertura), fmt: pct, dir: "up", hint: "incasso / costo" },
          { label: "Costo dichiarato dal calcolo", valori: t((m) => m.costoDichiarato), fmt: eur, dir: "neutral",
            hint: "con le penalità di forma dell'ottimizzatore: non confrontabile" },
        ] },
        { chiave: "rapporti", titolo: "Persone, vetture e km", righe: [
          { label: "Persone in servizio", valori: t((m) => m.persone || null), fmt: nf, dir: "neutral", hint: "turni guida + supplementi" },
          { label: "Km in linea per persona", valori: t((m) => m.kmPerPersona), fmt: nf1, dir: "up", hint: "servizio che fa ogni conducente" },
          { label: "Km in linea per vettura", valori: t((m) => m.kmPerVettura), fmt: nf1, dir: "up" },
          { label: "Costo per km in linea", valori: t((m) => m.costoPerKm), fmt: eur2, dir: "down", hint: "vetture + guida" },
          { label: "Costo guida per km in linea", valori: t((m) => m.costoGuidaPerKm), fmt: eur2, dir: "down" },
          { label: "Margine per km in linea", valori: t((m) => m.marginePerKm), fmt: eur2, dir: "up" },
        ] },
      ],
    },
    {
      chiave: "pianificazione", titolo: "Pianificazione · servizio all'utenza",
      sezioni: [
        { chiave: "rete", titolo: "Rete, percorsi e territorio", righe: [
          { label: "Linee", valori: p((m) => m.routes), fmt: nf, dir: "neutral", hint: "quelle delle corse dei turni" },
          { label: "Corse servite", valori: p((m) => m.trips), fmt: nf, dir: "neutral" },
          { label: "Fermate servite", valori: p((m) => m.stops), fmt: nf, dir: "neutral" },
          { label: "Km di rete sviluppati", valori: p((m) => m.networkKm), fmt: nf1, dir: "neutral", hint: "un passaggio per percorso" },
          { label: "Popolazione coperta", valori: p((m) => m.coveredPopulation), fmt: nf, dir: "up", hint: "≤ 400 m da una fermata" },
          { label: "Copertura popolazione", valori: p((m) => m.coveragePct), fmt: pct, dir: "up" },
          { label: "Comuni serviti", valori: p((m) => m.comuniServed), fmt: nf, dir: "up" },
        ] },
        { chiave: "intermodalita", titolo: "Intermodalità e coincidenze", righe: [
          { label: "Nodi intermodali serviti", valori: p((m) => m.intermodalHubsServed), fmt: nf, dir: "up" },
          { label: "Popolazione con accesso intermodale", valori: p((m) => m.populationIntermodalAccess), fmt: nf, dir: "up" },
          { label: "Fermate di interscambio", valori: p((m) => m.interchangeStops), fmt: nf, dir: "up", hint: "servite da ≥ 2 linee" },
        ] },
        { chiave: "traffico", titolo: "Traffico e rete", righe: [
          { label: "Esposizione media al traffico", valori: p((m) => m.avgCongestion), fmt: (x) => nf1(x * 100) + "%", dir: "down" },
          { label: "Fermate in area trafficata", valori: p((m) => m.stopsInCongestionPct), fmt: pct, dir: "down" },
        ] },
      ],
    },
  ];
}

/** Le vittorie per gruppo e in tutto, e il piano che ne ha di più (se uno solo). */
export function verdettoDelConfronto(gruppi: Gruppo[], n: number) {
  const per = Object.fromEntries(gruppi.map((g) => [g.chiave, vittorie(g.sezioni.flatMap((s) => s.righe), n)])) as Record<Gruppo["chiave"], number[]>;
  const tot = new Array(n).fill(0).map((_, i) => gruppi.reduce((s, g) => s + (per[g.chiave]?.[i] ?? 0), 0));
  const max = Math.max(...tot);
  return { per, tot, vincitore: tot.filter((x) => x === max).length === 1 ? tot.indexOf(max) : null };
}

/* ─── Classifica ─── */
export interface Posto {
  /** indice del piano (0 = A) */
  piano: number;
  /** 1 = primo; a pari medaglie la stessa posizione */
  posizione: number;
  ori: number; argenti: number; bronzi: number;
}
export interface Classifica {
  /** dal primo all'ultimo */
  posti: Posto[];
  /** gli indicatori che hanno dato medaglie */
  righeContate: number;
  /** i totali lasciati fuori perché i piani non coprono le stesse corse */
  escluse: string[];
  corseDiverse: boolean;
  /** il primo, se è uno solo */
  vincitore: number | null;
}

/** Le posizioni di una riga: 1 al migliore, i pari merito alla stessa (1, 1, 3), null a chi non ha il valore. */
export function posizioniDellaRiga(r: Riga): (number | null)[] {
  const v = r.valori.map((x) => (x == null || !isFinite(x) ? null : x));
  if (r.dir === "neutral" || v.filter((x) => x != null).length < 2) return v.map(() => null);
  const meglio = (a: number, b: number) => (r.dir === "up" ? a > b : a < b);
  return v.map((x) => (x == null ? null : 1 + v.filter((y) => y != null && meglio(y, x)).length));
}

/**
 * Il medagliere dei piani: per ogni indicatore con un verso, oro al migliore,
 * argento al secondo, bronzo al terzo (i pari merito prendono la stessa
 * medaglia); la classifica va per ori, poi argenti, poi bronzi, come un
 * medagliere. Se i piani non coprono le stesse corse i totali del giorno
 * (righe «volume»: vetture, turni, costi…) restano fuori, perché li vincerebbe
 * chi fa meno servizio: contano i rapporti per km, per persona e per vettura,
 * il carico dei turni e il servizio all'utenza.
 */
export function classificaDelConfronto(gruppi: Gruppo[], piani: Piano[]): Classifica {
  const n = piani.length;
  const corseDiverse = new Set(piani.map((p) => p.metriche.corse)).size > 1;
  const medaglie = Array.from({ length: n }, () => ({ ori: 0, argenti: 0, bronzi: 0 }));
  const escluse: string[] = [];
  let righeContate = 0;
  for (const r of gruppi.flatMap((g) => g.sezioni.flatMap((s) => s.righe))) {
    if (r.dir === "neutral") continue;
    if (corseDiverse && r.volume) { escluse.push(r.label); continue; }
    const pos = posizioniDellaRiga(r);
    if (pos.every((x) => x == null)) continue;
    righeContate += 1;
    pos.forEach((x, i) => {
      if (x === 1) medaglie[i]!.ori += 1;
      else if (x === 2) medaglie[i]!.argenti += 1;
      else if (x === 3) medaglie[i]!.bronzi += 1;
    });
  }
  const chiave = (m: { ori: number; argenti: number; bronzi: number }) => [m.ori, m.argenti, m.bronzi];
  const prima = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
  const ordine = medaglie.map((m, i) => ({ piano: i, ...m }))
    .sort((a, b) => prima(chiave(b), chiave(a)) || a.piano - b.piano);
  const posti: Posto[] = ordine.map((x) => ({
    ...x, posizione: 1 + ordine.filter((y) => prima(chiave(y), chiave(x)) > 0).length,
  }));
  const primi = posti.filter((p) => p.posizione === 1);
  return { posti, righeContate, escluse, corseDiverse, vincitore: primi.length === 1 ? primi[0]!.piano : null };
}

/** Il testo della regola della classifica, per la pagina e per il PDF. */
export function regolaDellaClassifica(c: Classifica): string {
  const base = `Medagliere su ${c.righeContate} indicatori: oro al migliore di ogni riga, argento al secondo, bronzo al terzo; `
    + "a pari valore la stessa medaglia. Si ordina per ori, poi argenti, poi bronzi.";
  return c.corseDiverse && c.escluse.length
    ? `${base} I piani non coprono le stesse corse: i totali del giorno (${c.escluse.join(", ").toLowerCase()}) non danno `
      + "medaglie, perché li vincerebbe chi fa meno servizio; contano i rapporti per km, per persona e per vettura, il carico "
      + "dei turni e il servizio all'utenza. Nelle tabelle la coppa di ogni riga resta, totali compresi."
    : base;
}

/** Gli avvisi da leggere prima dei numeri. */
export function avvisiDelConfronto(piani: Piano[]): string[] {
  const out: string[] = [];
  const corse = piani.map((p) => p.metriche.corse);
  if (new Set(corse).size > 1) {
    out.push(`I piani non coprono le stesse corse (${piani.map((p, i) => `${LETTERE[i]} ${nf(p.metriche.corse)}`).join(" · ")}): `
      + "costi e incassi totali dipendono da quanto servizio fa ciascuno. Per decidere guarda i rapporti per persona e per km.");
  }
  const stimati = piani.flatMap((p, i) => (p.metriche.kmStimati ? [LETTERE[i]] : []));
  if (stimati.length) out.push(`Per ${stimati.join(", ")} mancano i percorsi di qualche corsa: i km sono stimati dalle ore.`);
  const senza = piani.flatMap((p, i) => (p.materialized ? [] : [LETTERE[i]]));
  if (senza.length) {
    out.push(`Per ${senza.join(", ")} non trovo in Planning Studio le corse dei turni (turni di un altro programma, o corse `
      + "cancellate dopo il calcolo): la parte «Pianificazione» di quel piano resta vuota, le altre no.");
  }
  return out;
}

export const NOTA_COSTI = "I costi sono contati allo stesso modo per tutti i piani: le vetture con il fisso giornaliero del mezzo, "
  + "i km in linea e a vuoto al costo del suo tipo e i rientri in deposito; la guida con le ore di lavoro a 27 €/h, "
  + "il 30% in più oltre 7h15 e l'indennità dei supplementi. Il costo che l'ottimizzatore aveva salvato contiene le sue "
  + "penalità di forma e, per i turni importati, una stima che comprendeva già gli autisti: per questo resta a parte.";
