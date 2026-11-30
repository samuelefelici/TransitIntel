/**
 * IL CARICO DI LAVORO dei turni guida: quanto pesa un turno a chi lo guida.
 *
 * Stessa regola e stessi casi di prova di scripts/carico_turni.py, che lo usa
 * nella relazione: il Confronto Scenari e la relazione dello stesso piano non
 * dicono mai due numeri diversi (scripts/tests/fixtures/carico_turni_casi.json).
 * La spiegazione delle cinque parti dell'indice sta là.
 *
 *   lavoro     30 × lavoro ÷ 7h15, al massimo 30
 *   guida      25 × (quota di guida − 50%) ÷ 40%
 *   staffetta  25 × (guida senza scendere − 1h) ÷ 2h   (soste sotto i 5′)
 *   pause      10 × (tempo senza una pausa di 15′ − 3h) ÷ 2h
 *   orario     5 prima delle 6:00, 5 dopo le 22:00
 * Leggero sotto 40, medio da 40 a 59, pesante da 60.
 */

export const TETTO_LAVORO = 435;
export const SOSTA_SCENDE = 5;
export const PAUSA_VERA = 15;
export const PRESTO = 6 * 60;
export const TARDI = 22 * 60;
export const PESANTE = 60;
export const MEDIO = 40;

export type ClasseCarico = "pesante" | "medio" | "leggero";

export interface CaricoTurno {
  turno: string | null;
  lavoro: number;
  guida: number;
  quotaGuida: number;
  staffetta: number;
  senzaPausa: number;
  pause: number;
  punti: { lavoro: number; guida: number; staffetta: number; pause: number; orario: number };
  indice: number;
  classe: ClasseCarico;
}

export interface CaricoPiano {
  n: number;
  indiceMedio: number;
  indiceMax: number;
  pesanti: number;
  medi: number;
  leggeri: number;
  /** guida ÷ lavoro di tutto il piano (0–1) */
  quotaGuida: number;
  staffettaMax: number;
  senzaPausaMax: number;
  oltre2hSenzaScendere: number;
  oltre4hSenzaPausa: number;
}

/** Un numero, o una stringa che lo è; né i booleani né le stringhe vuote (come in carico_turni.py). */
const numero = (v: unknown): number | null => {
  if (v == null || typeof v === "boolean" || (typeof v === "string" && !v.trim())) return null;
  if (typeof v !== "number" && typeof v !== "string") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const tra01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export const classeDelCarico = (indice: number): ClasseCarico =>
  indice >= PESANTE ? "pesante" : indice >= MEDIO ? "medio" : "leggero";

function corseDelleRiprese(d: any): [number, number][][] {
  const out: [number, number][][] = [];
  for (const r of Array.isArray(d?.riprese) ? d.riprese : []) {
    const cs: [number, number][] = [];
    for (const t of Array.isArray(r?.trips) ? r.trips : []) {
      const a = numero(t?.departureMin), b = numero(t?.arrivalMin);
      if (a != null && b != null && b >= a) cs.push([a, b]);
    }
    cs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    if (cs.length) out.push(cs);
  }
  return out;
}

/** Il tratto più lungo di corse una dietro l'altra con soste sotto la soglia. */
function trattoPiuLungo(cs: [number, number][], soglia: number): number {
  let best = 0, i = 0;
  while (i < cs.length) {
    let j = i;
    while (j + 1 < cs.length && cs[j + 1]![0] - cs[j]![1] < soglia) j++;
    best = Math.max(best, cs[j]![1] - cs[i]![0]);
    i = j + 1;
  }
  return best;
}

/** Il carico di UN turno guida salvato (driverShifts[i]). */
export function caricoDelTurno(d: any): CaricoTurno {
  const rip = corseDelleRiprese(d);
  let guida = 0, pauseDentro = 0;
  for (const cs of rip) {
    for (const [a, b] of cs) guida += b - a;
    for (let k = 0; k + 1 < cs.length; k++) if (cs[k + 1]![0] - cs[k]![1] >= PAUSA_VERA) pauseDentro++;
  }
  let lavoro = numero(d?.workMin) ?? 0;
  if (lavoro <= 0) lavoro = guida;
  const staffetta = Math.max(0, ...rip.map((cs) => trattoPiuLungo(cs, SOSTA_SCENDE)));
  const senzaPausa = Math.max(0, ...rip.map((cs) => trattoPiuLungo(cs, PAUSA_VERA)));
  let inizio = numero(d?.nastroStartMin), fine = numero(d?.nastroEndMin);
  if (inizio == null && rip.length) inizio = Math.min(...rip.map((cs) => cs[0]![0]));
  if (fine == null && rip.length) fine = Math.max(...rip.map((cs) => cs[cs.length - 1]![1]));
  const quota = lavoro > 0 ? guida / lavoro : 0;
  const punti = {
    lavoro: 30 * Math.min(1, lavoro / TETTO_LAVORO),
    guida: 25 * tra01((quota - 0.5) / 0.4),
    staffetta: 25 * tra01((staffetta - 60) / 120),
    pause: 10 * tra01((senzaPausa - 180) / 120),
    orario: (inizio != null && inizio < PRESTO ? 5 : 0) + (fine != null && fine > TARDI ? 5 : 0),
  };
  // la stessa somma, nello stesso ordine, di carico_turni.py
  const indice = Math.round(punti.lavoro + punti.guida + punti.staffetta + punti.pause + punti.orario);
  return {
    turno: d?.driverId != null ? String(d.driverId) : null,
    lavoro, guida, quotaGuida: quota, staffetta, senzaPausa,
    pause: pauseDentro + Math.max(0, rip.length - 1),
    punti, indice, classe: classeDelCarico(indice),
  };
}

/** Il carico di tutti i turni guida di un piano; null se non ce ne sono. */
export function caricoDelPiano(driverShifts: readonly unknown[] | null | undefined): CaricoPiano | null {
  const turni = (Array.isArray(driverShifts) ? driverShifts : [])
    .filter((d) => d && typeof d === "object")
    .map(caricoDelTurno);
  const n = turni.length;
  if (!n) return null;
  const lavoro = turni.reduce((s, k) => s + k.lavoro, 0);
  const guida = turni.reduce((s, k) => s + k.guida, 0);
  return {
    n,
    indiceMedio: turni.reduce((s, k) => s + k.indice, 0) / n,
    indiceMax: Math.max(...turni.map((k) => k.indice)),
    pesanti: turni.filter((k) => k.classe === "pesante").length,
    medi: turni.filter((k) => k.classe === "medio").length,
    leggeri: turni.filter((k) => k.classe === "leggero").length,
    quotaGuida: lavoro > 0 ? guida / lavoro : 0,
    staffettaMax: Math.max(...turni.map((k) => k.staffetta)),
    senzaPausaMax: Math.max(...turni.map((k) => k.senzaPausa)),
    oltre2hSenzaScendere: turni.filter((k) => k.staffetta >= 120).length,
    oltre4hSenzaPausa: turni.filter((k) => k.senzaPausa >= 240).length,
  };
}
