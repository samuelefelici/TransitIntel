/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — le regole del costo di un servizio di noleggio con conducente
 * ───────────────────────────────────────────────────────────────────────────
 * Le fonti sono due, e ogni parametro dice da quale viene:
 *   · il CCNL ANAV del noleggio autobus con conducente (26/07/2018): orario,
 *     inoperoso, maggiorazioni, festività, lavoro supplementare del part-time;
 *   · le regole aziendali, che il CCNL ammette quando sono di miglior favore:
 *     indennità di noleggio a fasce, trasferta fissa, rimborso del pasto.
 *
 * I valori in euro li cambia l'amministratore: un insieme di parametri vale
 * da una data (`validoDal`) e i servizi si calcolano con quello in vigore il
 * giorno del servizio. Così un aumento non riscrive i mesi già chiusi.
 *
 * Qui non c'è calcolo: tipi, valori di partenza, controllo dei parametri, la
 * giornata del part-time e il calendario dei giorni festivi. Il calcolo è in
 * calcolo.ts.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { italianHolidays } from "../day-classifier";

/** Una fascia dell'indennità di noleggio: fino a `finoOre` di impegno, `euro`. */
export interface FasciaNoleggio {
  /** null = oltre l'ultima fascia */
  finoOre: number | null;
  euro: number;
}

export interface ParametriNcc {
  /** da quando valgono (YYYY-MM-DD) */
  validoDal: string;
  /** €/h del lavoro ordinario (retribuzione individuale oraria) */
  tariffaOraria: number;
  /** CCNL art. 28 c. 5: lavoro nei giorni festivi */
  maggiorazioneFestivo: number;
  /** CCNL art. 28 c. 5: lavoro notturno (22–6) */
  maggiorazioneNotturno: number;
  /** CCNL art. 20 c. 6: ore supplementari del part-time (oltre la sua quota di 6h40 al giorno) */
  maggiorazioneSupplementare: number;
  /** CCNL art. 26 A c): quota del tempo inoperoso che conta come lavoro, in provincia e fuori */
  inoperosoInProvincia: number;
  inoperosoFuoriProvincia: number;
  /** la provincia della sede (sigla): per l'inoperoso dei conducenti senza residenza di servizio scelta */
  provinciaSede: string;
  /** CCNL art. 28 c. 2: inizio e fine della fascia notturna, in minuti dalla mezzanotte */
  notturnoDalle: number;
  notturnoAlle: number;
  /** CCNL art. 29 b) 12: il patrono della sede, «MM-DD» */
  patrono: string[];
  /** aziendale: per servizio, a chi ha la residenza di servizio fuori dalla sede */
  trasferta: number;
  /** aziendale: per servizio, a fasce di impegno (nastro) */
  indennitaNoleggio: FasciaNoleggio[];
  /** aziendale: il pasto si rimborsa con la ricevuta, fino a questo importo */
  pastoMassimo: number;
  /** CCNL art. 26 A b): un pasto non è orario di lavoro, per questi minuti */
  minutiPerPasto: number;
  /**
   * CCNL art. 26 A, servizi extraurbani di più giorni: ogni giornata vale
   * `minutiConvenzionali` di lavoro (6h40) più `quoteOrarie` quote orarie
   * maggiorate del `maggiorazioneQuote`, a compenso di tutto l'eccedente.
   * L'indennità di noleggio della giornata (aziendale) è `indennitaNoleggio`.
   */
  giornataViaggio: { minutiConvenzionali: number; quoteOrarie: number; maggiorazioneQuote: number; indennitaNoleggio: number };
}

/**
 * I valori di partenza. Le percentuali e le fasce orarie sono quelle del
 * CCNL; gli euro quelli del foglio aziendale in uso nel 2026. Provincia della
 * sede e patrono sono dell'azienda: vuoti finché l'amministratore non li
 * imposta (controllaParametri lo dice), e senza provincia ogni destinazione
 * conta fuori provincia.
 */
export const PARAMETRI_INIZIALI: ParametriNcc = Object.freeze({
  validoDal: "2024-01-01",
  tariffaOraria: 19.21,
  maggiorazioneFestivo: 0.5,
  maggiorazioneNotturno: 0.25,
  maggiorazioneSupplementare: 0.1,
  inoperosoInProvincia: 0.15,
  inoperosoFuoriProvincia: 0.4,
  provinciaSede: "",
  notturnoDalle: 22 * 60,
  notturnoAlle: 6 * 60,
  patrono: [],
  trasferta: 6,
  indennitaNoleggio: [
    { finoOre: 5, euro: 14.5 },
    { finoOre: 8, euro: 29 },
    { finoOre: 12, euro: 43.5 },
    { finoOre: null, euro: 58 },
  ],
  pastoMassimo: 20,
  minutiPerPasto: 60,
  giornataViaggio: { minutiConvenzionali: 400, quoteOrarie: 4, maggiorazioneQuote: 0.2, indennitaNoleggio: 58 },
}) as ParametriNcc;

/**
 * La giornata del tempo pieno, base del part-time: 40 ore la settimana su 6
 * giorni, cioè 6h40. Un part-time al 67,5% ha 4h30 al giorno; oltre, le ore
 * sono supplementari.
 */
export const GIORNATA_TEMPO_PIENO = 400;

/** I minuti al giorno di un part-time alla `percentuale` (di 100) del tempo pieno. */
export function minutiPartTime(percentuale: number): number {
  return Math.round((percentuale * GIORNATA_TEMPO_PIENO) / 100);
}

/** Il contratto del conducente, per quel che serve al costo. */
export interface ConducenteNcc {
  id: string;
  /** part-time: la percentuale del tempo pieno (67,5 = 4h30 al giorno); null = tempo pieno */
  percentualePartTime: number | null;
  /**
   * la provincia (sigla) della residenza di servizio: decide «in provincia»
   * per l'inoperoso (CCNL art. 26 A c). null = residenza non scelta: vale la
   * provincia della sede, con un avviso
   */
  provinciaResidenza: string | null;
  /** la residenza di servizio non è la sede: ha la trasferta */
  residenzaFuoriSede: boolean;
}

/** Controlla un insieme di parametri; ritorna l'elenco dei problemi (vuoto = va bene). */
export function controllaParametri(p: ParametriNcc): string[] {
  const err: string[] = [];
  const euro = (v: unknown, nome: string) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 10_000) err.push(`${nome}: un importo da 0 a 10.000`);
  };
  const quota = (v: unknown, nome: string) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 3) err.push(`${nome}: una quota da 0 a 3 (0,25 = 25%)`);
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.validoDal ?? "")) err.push("validoDal: una data AAAA-MM-GG");
  euro(p.tariffaOraria, "tariffaOraria");
  if (p.tariffaOraria === 0) err.push("tariffaOraria: non può essere zero");
  quota(p.maggiorazioneFestivo, "maggiorazioneFestivo");
  quota(p.maggiorazioneNotturno, "maggiorazioneNotturno");
  quota(p.maggiorazioneSupplementare, "maggiorazioneSupplementare");
  quota(p.inoperosoInProvincia, "inoperosoInProvincia");
  quota(p.inoperosoFuoriProvincia, "inoperosoFuoriProvincia");
  if (!/^[A-Z]{2}$/.test(p.provinciaSede ?? "")) err.push("provinciaSede: la sigla di due lettere della provincia della sede");
  for (const [n, v] of [["notturnoDalle", p.notturnoDalle], ["notturnoAlle", p.notturnoAlle]] as const) {
    if (!Number.isInteger(v) || v < 0 || v >= 1440) err.push(`${n}: minuti da 0 a 1439`);
  }
  if (!Array.isArray(p.patrono) || p.patrono.some(d => !/^\d{2}-\d{2}$/.test(d))) err.push("patrono: date «MM-GG»");
  euro(p.trasferta, "trasferta");
  euro(p.pastoMassimo, "pastoMassimo");
  if (!Number.isInteger(p.minutiPerPasto) || p.minutiPerPasto < 0 || p.minutiPerPasto > 180) err.push("minutiPerPasto: da 0 a 180");
  const f = p.indennitaNoleggio;
  if (!Array.isArray(f) || f.length === 0) err.push("indennitaNoleggio: almeno una fascia");
  else {
    let prima = 0;
    f.forEach((x, i) => {
      euro(x?.euro, `indennitaNoleggio[${i}].euro`);
      const ultima = i === f.length - 1;
      if (ultima ? x?.finoOre !== null : !(typeof x?.finoOre === "number" && x.finoOre > prima)) {
        err.push(ultima ? "indennitaNoleggio: l'ultima fascia è «oltre» (finoOre vuoto)" : `indennitaNoleggio[${i}]: ore crescenti`);
      }
      if (!ultima && typeof x?.finoOre === "number") prima = x.finoOre;
    });
  }
  const gv = p.giornataViaggio;
  if (!gv) err.push("giornataViaggio: manca");
  else {
    if (!Number.isInteger(gv.minutiConvenzionali) || gv.minutiConvenzionali < 0 || gv.minutiConvenzionali > 1440) err.push("giornataViaggio.minutiConvenzionali: da 0 a 1440");
    if (!(gv.quoteOrarie >= 0 && gv.quoteOrarie <= 24)) err.push("giornataViaggio.quoteOrarie: da 0 a 24");
    quota(gv.maggiorazioneQuote, "giornataViaggio.maggiorazioneQuote");
    euro(gv.indennitaNoleggio, "giornataViaggio.indennitaNoleggio");
  }
  return err;
}

/** I parametri in vigore il giorno `data`: l'ultimo con validoDal ≤ data. */
export function parametriDelGiorno(elenco: ParametriNcc[], data: string): ParametriNcc | null {
  let scelto: ParametriNcc | null = null;
  for (const p of elenco) if (p.validoDal <= data && (!scelto || p.validoDal > scelto.validoDal)) scelto = p;
  return scelto;
}

const festiviDellAnno = new Map<string, Set<string>>();

/**
 * Giorno festivo per il CCNL (artt. 28–29): domenica, festività nazionali
 * infrasettimanali, Pasquetta e il patrono della sede.
 */
export function giornoFestivo(data: string, patrono: readonly string[]): boolean {
  const d = new Date(`${data}T00:00:00Z`);
  if (d.getUTCDay() === 0) return true;
  const anno = data.slice(0, 4);
  let set = festiviDellAnno.get(anno);
  if (!set) {
    set = italianHolidays(Number(anno));
    /* italianHolidays mette anche Pasqua, che è sempre domenica: innocuo */
    festiviDellAnno.set(anno, set);
  }
  return set.has(data) || patrono.includes(data.slice(5));
}

/** Il giorno dopo, «YYYY-MM-DD». */
export function giornoDopo(data: string): string {
  const d = new Date(`${data}T00:00:00Z`);
  return new Date(d.getTime() + 86_400_000).toISOString().slice(0, 10);
}
