/**
 * NCC — noleggio con conducente: i tipi delle risposte di /api/ncc e i conti
 * della pagina (orari, durate, importi, moduli, esportazione). Il costo lo
 * calcola sempre l'API, secondo il CCNL e le tariffe in vigore: qui niente
 * regole di calcolo, solo come si scrive e come si legge.
 */
import { ruoliNccDi, type RuoloNcc } from "@workspace/permessi";

export type { RuoloNcc };

/* ── Le risposte dell'API ─────────────────────────────────────────────────── */

export type VoceEuro = "ordinario" | "maggiorazioni" | "supplementari" | "quoteViaggio" | "indennitaNoleggio" | "trasferta" | "pasto" | "spese" | "totale";

export interface CostoServizio {
  servizioId: string;
  parametriDal: string | null;
  minuti: {
    nastro: number; effettivo: number; pasti: number; inoperoso: number; lavoro: number;
    notturno: number; festivo: number; festivoNotturno: number; supplementari: number;
  };
  euro: Record<VoceEuro, number>;
  avvisi: string[];
}

export interface Luogo { comune: string; provincia: string; nota?: string }
export interface Riconoscimento { luoghi: Luogo[]; ignote: string[]; provincia: string | null; multipla: boolean }

export interface ServizioNcc {
  id: string;
  data: string;
  conducenteId: string;
  conducente: string;
  destinazione: string;
  inizio: number | null;
  fine: number | null;
  preTurno: number;
  guida: number;
  altreMansioni: number;
  postTurno: number;
  pasti: number;
  pastoRicevuta: number | null;
  speseConRicevuta: number;
  speseSenzaRicevuta: number;
  giornataViaggio: boolean;
  aziendaFatturatrice: string | null;
  nota: string;
  origine: "manuale" | "import";
  origineRif: string | null;
  costoFoglio: number | null;
  verificato: boolean;
  /** il viaggio di più giorni di cui è una giornata; null = servizio singolo */
  viaggioId: string | null;
  /** l'incarico del calendario di cui è il consuntivo; null = scritto a mano o importato */
  incaricoId: string | null;
}

/** Un viaggio di più giorni: un servizio per giorno, dalla partenza al rientro compresi. */
export interface ViaggioNcc { id: string; dal: string; al: string; giorni: number }

export interface RigaMese { servizio: ServizioNcc; luogo: Riconoscimento; costo: CostoServizio }

export interface RiepilogoConducente {
  conducenteId: string;
  conducente: string;
  servizi: number;
  minutiLavoro: number;
  minutiNotturno: number;
  minutiFestivo: number;
  euro: Record<VoceEuro, number>;
}

export interface MeseNcc {
  mese: string;
  chiuso: boolean;
  /** i viaggi che hanno giorni nel mese, con le date intere */
  viaggi: ViaggioNcc[];
  parametri: string[];
  righe: RigaMese[];
  riepilogo: RiepilogoConducente[];
  totale: number;
}

export interface MeseInElenco { mese: string; servizi: number; daVerificare: number; chiusoIl: string | null }

export interface ConducenteNcc {
  id: string;
  /** «Cognome Nome» */
  nome: string;
  cognome: string;
  nomeProprio: string;
  chiave: string;
  driverId: string | null;
  /** la percentuale del tempo pieno (6h40 al giorno); null = tempo pieno */
  percentualePartTime: number | null;
  residenzaId: string | null;
  /** il nome della residenza di servizio */
  residenza: string | null;
  provinciaResidenza: string | null;
  /** ha la trasferta (residenza diversa dalla sede) */
  residenzaFuoriSede: boolean;
  attivo: boolean;
  servizi: number;
}

export interface ResidenzaNcc {
  id: string;
  nome: string;
  comune: string;
  provincia: string;
  /** la sede: chi ha un'altra residenza ha la trasferta */
  sede: boolean;
  conducenti: number;
}

export interface LocalitaNcc { chiave: string; testo: string; comune: string; provincia: string; nota: string }

export interface FasciaNoleggio { finoOre: number | null; euro: number }
export interface ParametriNcc {
  validoDal: string;
  tariffaOraria: number;
  maggiorazioneFestivo: number;
  maggiorazioneNotturno: number;
  maggiorazioneSupplementare: number;
  inoperosoInProvincia: number;
  inoperosoFuoriProvincia: number;
  provinciaSede: string;
  notturnoDalle: number;
  notturnoAlle: number;
  patrono: string[];
  trasferta: number;
  indennitaNoleggio: FasciaNoleggio[];
  pastoMassimo: number;
  minutiPerPasto: number;
  giornataViaggio: { minutiConvenzionali: number; quoteOrarie: number; maggiorazioneQuote: number; indennitaNoleggio: number };
  /** i controlli del motore sull'insieme salvato */
  problemi?: string[];
}

export interface MeseRapporto {
  mese: string;
  servizi: number;
  costiMancanti: number;
  costoFoglio: number;
  costoFoglioNetto: number;
  costo: number;
  differenza: number;
}

export interface ProvaImport {
  servizi: number;
  scartate: { foglio: string; riga: number; motivo: string }[];
  saltati: { foglio: string; motivo: string }[];
  conducenti: { chiave: string; varianti: string[]; servizi: number; inArchivio: boolean }[];
  simili: { a: string; b: string }[];
  mesi: MeseRapporto[];
  destinazioniIgnote: { testo: string; volte: number }[];
  avvisi: { testo: string; volte: number }[];
  giaImportati: number;
  mesiChiusi: string[];
  senzaTariffe: boolean;
}

export interface EsitoImport { conducentiNuovi: number; serviziNuovi: number; giaPresenti: number; neiMesiChiusi: number }

/* ── Orari, durate, importi ───────────────────────────────────────────────── */

const due = (n: number) => String(n).padStart(2, "0");

/** La giornata del tempo pieno: 40 ore su 6 giorni (la stessa di api-server/src/lib/ncc/regole.ts). */
export const GIORNATA_TEMPO_PIENO = 400;

/** «67,5% · 4:30 al giorno», o «tempo pieno». */
export function partTimeLeggibile(percentuale: number | null): string {
  if (percentuale === null) return "tempo pieno";
  return `${String(percentuale).replace(".", ",")}% · ${durata(Math.round((percentuale * GIORNATA_TEMPO_PIENO) / 100))} al giorno`;
}

/** «67,5» o «67.5%» → 67.5; vuoto → null (tempo pieno); illeggibile, 0 o da 100 in su → undefined. */
export function leggiPercentualePartTime(testo: string): number | null | undefined {
  const t = testo.replace(/%/g, "").trim();
  if (!t) return null;
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) && n >= 0.01 && n < 100 ? Math.round(n * 100) / 100 : undefined;
}

/** Minuti dalla mezzanotte → «07:05». */
export function hhmm(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return "";
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${due(Math.floor(m / 60))}:${due(m % 60)}`;
}

/** «07:05», «7:5», «7.30», «7» → minuti dalla mezzanotte (0–1439); altrimenti null. */
export function leggiOra(testo: string): number | null {
  const t = testo.trim();
  const m = /^(\d{1,2})(?:[:.,](\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]), mi = m[2] === undefined ? 0 : Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** Una durata in minuti → «5:20» (le ore possono passare le 24). */
export function durata(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return "";
  const m = Math.round(min);
  return `${Math.floor(m / 60)}:${due(m % 60)}`;
}

/** «1:30» o «90» (minuti) → 90; vuoto → 0; illeggibile o oltre 24 ore → null. */
export function leggiDurata(testo: string): number | null {
  const t = testo.trim();
  if (!t) return 0;
  let m: number;
  const hm = /^(\d{1,2})[:.](\d{1,2})$/.exec(t);
  if (hm) {
    if (Number(hm[2]) > 59) return null;
    m = Number(hm[1]) * 60 + Number(hm[2]);
  } else if (/^\d{1,4}$/.test(t)) m = Number(t);
  else return null;
  return m <= 1440 ? m : null;
}

const formatoEuro = new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" });
export const euro = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? "" : formatoEuro.format(x));

/** «12,50», «12.5», «€ 12,50» → 12.5; vuoto → 0; illeggibile o negativo → null. */
export function leggiEuro(testo: string): number | null {
  const t = testo.replace(/[€\s]/g, "");
  if (!t) return 0;
  /* il punto delle migliaia solo se c'è anche la virgola dei decimali */
  const n = Number(t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t);
  return Number.isFinite(n) && n >= 0 && n <= 100_000 ? Math.round(n * 100) / 100 : null;
}

const MESI = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"];
const GIORNI = ["dom", "lun", "mar", "mer", "gio", "ven", "sab"];

/** «2026-11» → «novembre 2026». */
export function nomeMese(mese: string): string {
  const [a, m] = mese.split("-").map(Number);
  return MESI[m - 1] ? `${MESI[m - 1]} ${a}` : mese;
}

/** «2026-11-02» → «lun 02/11». */
export function giorno(data: string): string {
  const [a, m, g] = data.split("-").map(Number);
  const d = new Date(Date.UTC(a, m - 1, g));
  return `${GIORNI[d.getUTCDay()]} ${due(g)}/${due(m)}`;
}

/** Il mese di una data, «YYYY-MM», nel fuso del browser. */
export const meseDi = (d: Date): string => `${d.getFullYear()}-${due(d.getMonth() + 1)}`;

/** I mesi da offrire: quelli con servizi o chiusi, più quello di oggi, dal più recente. */
export function mesiDaMostrare(elenco: readonly MeseInElenco[], oggi: Date): MeseInElenco[] {
  const corrente = meseDi(oggi);
  const tutti = elenco.some(m => m.mese === corrente) ? [...elenco] : [...elenco, { mese: corrente, servizi: 0, daVerificare: 0, chiusoIl: null }];
  return tutti.sort((a, b) => b.mese.localeCompare(a.mese));
}

/** I giorni da `dal` ad `al`, compresi (0 se al è prima di dal). */
export function giorniTra(dal: string, al: string): number {
  const t = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const n = Math.round((t(al) - t(dal)) / 86_400_000) + 1;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** «Viaggio · giorno 2 di 4», per una giornata di un viaggio. */
export function giornoDelViaggio(data: string, v: ViaggioNcc): string {
  return `Viaggio · giorno ${giorniTra(v.dal, data)} di ${v.giorni}`;
}

/** L'orario di un servizio come si legge: «07:00–13:00», con «+1» se finisce il giorno dopo. */
export function orario(s: Pick<ServizioNcc, "inizio" | "fine" | "giornataViaggio">): string {
  if (s.giornataViaggio || s.inizio === null || s.fine === null) return "giornata di viaggio";
  return `${hhmm(s.inizio)}–${hhmm(s.fine)}${s.fine <= s.inizio ? " +1" : ""}`;
}

/** Il luogo come si legge: il comune (e la provincia), o quello che manca. */
export function luogoLeggibile(l: Riconoscimento): string {
  if (!l.luoghi.length) return "";
  return l.luoghi.map(x => `${x.comune} (${x.provincia})`).join(" + ");
}

/* ── Il modulo del servizio ───────────────────────────────────────────────── */

/** Il servizio come si scrive nel modulo: tutto testo. */
export interface BozzaServizio {
  data: string;
  /** il giorno del rientro, per un viaggio di più giorni; vuoto = un giorno solo */
  fino: string;
  conducenteId: string;
  destinazione: string;
  giornataViaggio: boolean;
  inizio: string;
  fine: string;
  preTurno: string;
  guida: string;
  altreMansioni: string;
  postTurno: string;
  pasti: string;
  pastoRicevuta: string;
  speseConRicevuta: string;
  speseSenzaRicevuta: string;
  aziendaFatturatrice: string;
  nota: string;
}

/** Un servizio nuovo nel mese: il primo giorno, o oggi se è di quel mese. */
export function bozzaNuova(mese: string, oggi: Date, conducenteId = ""): BozzaServizio {
  const d = meseDi(oggi) === mese ? `${mese}-${due(oggi.getDate())}` : `${mese}-01`;
  return {
    data: d, fino: "", conducenteId, destinazione: "", giornataViaggio: false, inizio: "", fine: "",
    preTurno: "0:15", guida: "", altreMansioni: "", postTurno: "0:05", pasti: "0", pastoRicevuta: "",
    speseConRicevuta: "", speseSenzaRicevuta: "", aziendaFatturatrice: "", nota: "",
  };
}

const testoEuro = (x: number | null) => (x === null || x === 0 ? "" : String(x).replace(".", ","));

export function bozzaDi(s: ServizioNcc): BozzaServizio {
  return {
    data: s.data, fino: "", conducenteId: s.conducenteId, destinazione: s.destinazione, giornataViaggio: s.giornataViaggio,
    inizio: s.inizio === null ? "" : hhmm(s.inizio), fine: s.fine === null ? "" : hhmm(s.fine),
    preTurno: durata(s.preTurno), guida: durata(s.guida), altreMansioni: durata(s.altreMansioni), postTurno: durata(s.postTurno),
    pasti: String(s.pasti), pastoRicevuta: testoEuro(s.pastoRicevuta),
    speseConRicevuta: testoEuro(s.speseConRicevuta), speseSenzaRicevuta: testoEuro(s.speseSenzaRicevuta),
    aziendaFatturatrice: s.aziendaFatturatrice ?? "", nota: s.nota,
  };
}

/** Quello che l'API riceve (DatiServizio), o il primo errore da mostrare. */
export type DatiServizio = Omit<ServizioNcc, "id" | "conducente" | "origine" | "origineRif" | "costoFoglio" | "verificato" | "viaggioId" | "incaricoId">;

/** Quello che l'API riceve per un viaggio di più giorni (DatiViaggio). */
export interface DatiViaggio {
  data: string;
  fino: string;
  conducenteId: string;
  destinazione: string;
  aziendaFatturatrice: string | null;
  nota: string;
}

/** Il viaggio di più giorni più lungo che l'API accetta. */
export const GIORNI_MASSIMI_VIAGGIO = 31;

/** Il modulo descrive un viaggio di più giorni: c'è un rientro dopo la partenza. */
export const eViaggio = (b: Pick<BozzaServizio, "data" | "fino">): boolean => !!b.fino && b.fino > b.data;

export function viaggioDaBozza(b: BozzaServizio): { ok: true; viaggio: DatiViaggio } | { ok: false; errore: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.data)) return { ok: false, errore: "Manca la data di partenza" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.fino) || b.fino <= b.data) return { ok: false, errore: "Il rientro è dopo la partenza" };
  if (giorniTra(b.data, b.fino) > GIORNI_MASSIMI_VIAGGIO) return { ok: false, errore: `Un viaggio dura al più ${GIORNI_MASSIMI_VIAGGIO} giorni` };
  if (!b.conducenteId) return { ok: false, errore: "Scegli il conducente" };
  return {
    ok: true,
    viaggio: {
      data: b.data, fino: b.fino, conducenteId: b.conducenteId, destinazione: b.destinazione.trim(),
      aziendaFatturatrice: b.aziendaFatturatrice.trim() || null, nota: b.nota.trim(),
    },
  };
}

export function datiDaBozza(b: BozzaServizio): { ok: true; dati: DatiServizio } | { ok: false; errore: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.data)) return { ok: false, errore: "Manca la data" };
  if (!b.conducenteId) return { ok: false, errore: "Scegli il conducente" };
  let inizio: number | null = null, fine: number | null = null;
  if (!b.giornataViaggio) {
    inizio = leggiOra(b.inizio);
    fine = leggiOra(b.fine);
    if (inizio === null) return { ok: false, errore: "Ora di inizio non valida (per esempio 07:30)" };
    if (fine === null) return { ok: false, errore: "Ora di fine non valida (per esempio 13:00)" };
    if (inizio === fine) return { ok: false, errore: "Inizio e fine coincidono" };
  }
  const tempi = { preTurno: b.preTurno, guida: b.guida, altreMansioni: b.altreMansioni, postTurno: b.postTurno };
  const nomi: Record<keyof typeof tempi, string> = { preTurno: "pre turno", guida: "guida", altreMansioni: "altre mansioni", postTurno: "post turno" };
  const minuti = {} as Record<keyof typeof tempi, number>;
  for (const k of Object.keys(tempi) as (keyof typeof tempi)[]) {
    const v = leggiDurata(tempi[k]);
    if (v === null) return { ok: false, errore: `Tempo di ${nomi[k]} non valido (ore:minuti, per esempio 1:30)` };
    minuti[k] = v;
  }
  const pasti = Number(b.pasti || "0");
  if (!Number.isInteger(pasti) || pasti < 0 || pasti > 5) return { ok: false, errore: "Pasti: da 0 a 5" };
  const soldi = { pastoRicevuta: b.pastoRicevuta, speseConRicevuta: b.speseConRicevuta, speseSenzaRicevuta: b.speseSenzaRicevuta };
  const nomiSoldi: Record<keyof typeof soldi, string> = { pastoRicevuta: "ricevuta del pasto", speseConRicevuta: "spese con ricevuta", speseSenzaRicevuta: "spese senza ricevuta" };
  const importi = {} as Record<keyof typeof soldi, number>;
  for (const k of Object.keys(soldi) as (keyof typeof soldi)[]) {
    const v = leggiEuro(soldi[k]);
    if (v === null) return { ok: false, errore: `Importo di ${nomiSoldi[k]} non valido` };
    importi[k] = v;
  }
  return {
    ok: true,
    dati: {
      data: b.data, conducenteId: b.conducenteId, destinazione: b.destinazione.trim(), giornataViaggio: b.giornataViaggio,
      inizio, fine, ...minuti, pasti,
      pastoRicevuta: importi.pastoRicevuta > 0 ? importi.pastoRicevuta : null,
      speseConRicevuta: importi.speseConRicevuta, speseSenzaRicevuta: importi.speseSenzaRicevuta,
      aziendaFatturatrice: b.aziendaFatturatrice.trim() || null, nota: b.nota.trim(),
    },
  };
}

/* ── Le tariffe nel modulo ────────────────────────────────────────────────── */

/** Le frazioni (0,25) si scrivono in percentuale (25). */
export const inPercentuale = (x: number): string => String(Math.round(x * 10_000) / 100).replace(".", ",");
export function daPercentuale(testo: string): number | null {
  const n = Number(testo.replace(/%/g, "").trim().replace(",", "."));
  return testo.trim() && Number.isFinite(n) && n >= 0 && n <= 500 ? Math.round(n * 100) / 10_000 : null;
}

/** Il patrono si scrive «GG/MM» (l'API vuole «MM-GG»). */
export const patronoLeggibile = (mmgg: string): string => { const [m, g] = mmgg.split("-"); return `${g}/${m}`; };
export function leggiPatrono(testo: string): string[] | null {
  const parti = testo.split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
  const out: string[] = [];
  for (const p of parti) {
    const m = /^(\d{1,2})[/.-](\d{1,2})$/.exec(p);
    if (!m) return null;
    const g = Number(m[1]), me = Number(m[2]);
    if (me < 1 || me > 12 || g < 1 || g > 31) return null;
    out.push(`${due(me)}-${due(g)}`);
  }
  return out.length <= 3 ? out : null;
}

/** I parametri senza i campi che l'API non accetta indietro. */
export function perSalvare(p: ParametriNcc): Omit<ParametriNcc, "validoDal" | "problemi"> {
  const { validoDal: _v, problemi: _p, ...resto } = p;
  return resto;
}

/** Le tariffe come si scrivono nel modulo: tutto testo, percentuali e ore come le legge una persona. */
export interface BozzaTariffe {
  validoDal: string;
  tariffaOraria: string;
  maggiorazioneFestivo: string;
  maggiorazioneNotturno: string;
  maggiorazioneSupplementare: string;
  inoperosoInProvincia: string;
  inoperosoFuoriProvincia: string;
  provinciaSede: string;
  notturnoDalle: string;
  notturnoAlle: string;
  patrono: string;
  trasferta: string;
  fasce: { finoOre: string; euro: string }[];
  pastoMassimo: string;
  minutiPerPasto: string;
  viaggioMinuti: string;
  viaggioQuote: string;
  viaggioMaggiorazione: string;
  viaggioIndennita: string;
}

const numero = (x: number) => String(x).replace(".", ",");

export function bozzaTariffe(p: ParametriNcc): BozzaTariffe {
  return {
    validoDal: p.validoDal, tariffaOraria: numero(p.tariffaOraria),
    maggiorazioneFestivo: inPercentuale(p.maggiorazioneFestivo), maggiorazioneNotturno: inPercentuale(p.maggiorazioneNotturno),
    maggiorazioneSupplementare: inPercentuale(p.maggiorazioneSupplementare),
    inoperosoInProvincia: inPercentuale(p.inoperosoInProvincia), inoperosoFuoriProvincia: inPercentuale(p.inoperosoFuoriProvincia),
    provinciaSede: p.provinciaSede, notturnoDalle: hhmm(p.notturnoDalle), notturnoAlle: hhmm(p.notturnoAlle),
    patrono: p.patrono.map(patronoLeggibile).join(", "), trasferta: numero(p.trasferta),
    fasce: p.indennitaNoleggio.map(f => ({ finoOre: f.finoOre === null ? "" : numero(f.finoOre), euro: numero(f.euro) })),
    pastoMassimo: numero(p.pastoMassimo), minutiPerPasto: durata(p.minutiPerPasto),
    viaggioMinuti: durata(p.giornataViaggio.minutiConvenzionali), viaggioQuote: numero(p.giornataViaggio.quoteOrarie),
    viaggioMaggiorazione: inPercentuale(p.giornataViaggio.maggiorazioneQuote), viaggioIndennita: numero(p.giornataViaggio.indennitaNoleggio),
  };
}

/** Dal modulo ai parametri da salvare, o il primo errore con le parole del modulo. */
export function tariffeDaBozza(b: BozzaTariffe): { ok: true; parametri: ParametriNcc } | { ok: false; errore: string } {
  const no = (errore: string) => ({ ok: false as const, errore });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.validoDal)) return no("Manca la data da cui valgono");
  const soldi = (t: string, nome: string) => { const v = t.trim() ? leggiEuro(t) : null; if (v === null) throw no(`${nome}: un importo in euro`); return v; };
  const perc = (t: string, nome: string) => { const v = daPercentuale(t); if (v === null) throw no(`${nome}: una percentuale`); return v; };
  const ora = (t: string, nome: string) => { const v = leggiOra(t); if (v === null) throw no(`${nome}: un orario (22:00)`); return v; };
  const dur = (t: string, nome: string) => { const v = t.trim() ? leggiDurata(t) : null; if (v === null || v === 0) throw no(`${nome}: ore:minuti`); return v; };
  const num = (t: string, nome: string) => { const v = Number(t.trim().replace(",", ".")); if (!t.trim() || !Number.isFinite(v) || v < 0) throw no(`${nome}: un numero`); return v; };
  try {
    const patrono = leggiPatrono(b.patrono);
    if (patrono === null) throw no("Patrono: giorno/mese, per esempio 04/05");
    const provincia = b.provinciaSede.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(provincia)) throw no("Provincia della sede: la sigla di due lettere");
    if (!b.fasce.length) throw no("Indennità di noleggio: serve almeno una fascia");
    const fasce = b.fasce.map((f, i) => {
      const ultima = i === b.fasce.length - 1;
      const fino = f.finoOre.trim() ? num(f.finoOre, `Fascia ${i + 1}, fino a ore`) : null;
      if (fino === null && !ultima) throw no(`Fascia ${i + 1}: solo l'ultima può essere «oltre»`);
      return { finoOre: fino, euro: soldi(f.euro, `Fascia ${i + 1}`) };
    });
    return {
      ok: true,
      parametri: {
        validoDal: b.validoDal,
        tariffaOraria: soldi(b.tariffaOraria, "Tariffa oraria"),
        maggiorazioneFestivo: perc(b.maggiorazioneFestivo, "Maggiorazione festiva"),
        maggiorazioneNotturno: perc(b.maggiorazioneNotturno, "Maggiorazione notturna"),
        maggiorazioneSupplementare: perc(b.maggiorazioneSupplementare, "Maggiorazione supplementari"),
        inoperosoInProvincia: perc(b.inoperosoInProvincia, "Inoperoso in provincia"),
        inoperosoFuoriProvincia: perc(b.inoperosoFuoriProvincia, "Inoperoso fuori provincia"),
        provinciaSede: provincia,
        notturnoDalle: ora(b.notturnoDalle, "Notturno dalle"),
        notturnoAlle: ora(b.notturnoAlle, "Notturno alle"),
        patrono,
        trasferta: soldi(b.trasferta, "Trasferta"),
        indennitaNoleggio: fasce,
        pastoMassimo: soldi(b.pastoMassimo, "Pasto, massimo rimborsato"),
        minutiPerPasto: dur(b.minutiPerPasto, "Durata del pasto"),
        giornataViaggio: {
          minutiConvenzionali: dur(b.viaggioMinuti, "Giornata di viaggio, lavoro convenzionale"),
          quoteOrarie: num(b.viaggioQuote, "Giornata di viaggio, quote orarie"),
          maggiorazioneQuote: perc(b.viaggioMaggiorazione, "Giornata di viaggio, maggiorazione delle quote"),
          indennitaNoleggio: soldi(b.viaggioIndennita, "Giornata di viaggio, indennità di noleggio"),
        },
      },
    };
  } catch (e) {
    if (e && typeof e === "object" && "errore" in e) return e as { ok: false; errore: string };
    throw e;
  }
}

/* ── L'import: le unioni scelte ───────────────────────────────────────────── */

/**
 * Le coppie di nomi simili scelte per l'unione → «chiave da unire → chiave che
 * resta». Resta il nome con più servizi (a parità, il primo della coppia).
 */
export function unioniScelte(prova: Pick<ProvaImport, "conducenti" | "simili">, scelte: ReadonlySet<number>): Record<string, string> {
  const chiaveDi = (nome: string) => prova.conducenti.find(c => c.varianti.includes(nome));
  const out: Record<string, string> = {};
  prova.simili.forEach((s, i) => {
    if (!scelte.has(i)) return;
    const a = chiaveDi(s.a), b = chiaveDi(s.b);
    if (!a || !b || a.chiave === b.chiave) return;
    const [resta, va] = b.servizi > a.servizi ? [b, a] : [a, b];
    if (out[resta.chiave]) return; // niente catene: chi è già unito a un altro resta com'è
    out[va.chiave] = resta.chiave;
  });
  return out;
}

/* ── Esportazione (CSV per il foglio di calcolo, separato da «;») ─────────── */

/** Una cella: i numeri con la virgola; il testo (destinazioni, note, nomi: li scrive chi usa l'app) con un
 *  apostrofo davanti se comincia come una formula, perché il foglio di calcolo non la esegua (OWASP, «CSV injection»). */
export const cellaCsv = (v: string | number): string => {
  const t = typeof v === "number" ? String(Math.round(v * 100) / 100).replace(".", ",") : /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[;"\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const csv = (righe: (string | number)[][]) => "﻿" + righe.map(r => r.map(cellaCsv).join(";")).join("\r\n") + "\r\n";

export const VOCI: { voce: VoceEuro; nome: string }[] = [
  { voce: "ordinario", nome: "Ordinario" },
  { voce: "maggiorazioni", nome: "Maggiorazioni" },
  { voce: "supplementari", nome: "Supplementari" },
  { voce: "quoteViaggio", nome: "Quote di viaggio" },
  { voce: "indennitaNoleggio", nome: "Indennità di noleggio" },
  { voce: "trasferta", nome: "Trasferta" },
  { voce: "pasto", nome: "Pasto" },
  { voce: "spese", nome: "Spese" },
  { voce: "totale", nome: "Totale" },
];

/** Il riepilogo per conducente del mese, una riga per conducente e il totale. */
export function csvRiepilogo(m: MeseNcc): string {
  const testata = ["Conducente", "Servizi", "Ore di lavoro", "Ore notturne", "Ore festive", ...VOCI.map(v => v.nome)];
  const righe = m.riepilogo.map(r => [r.conducente, r.servizi, durata(r.minutiLavoro), durata(r.minutiNotturno), durata(r.minutiFestivo), ...VOCI.map(v => r.euro[v.voce])]);
  const somma = (v: VoceEuro) => Math.round(m.riepilogo.reduce((t, r) => t + r.euro[v], 0) * 100) / 100;
  return csv([testata, ...righe, ["Totale", m.riepilogo.reduce((t, r) => t + r.servizi, 0), "", "", "", ...VOCI.map(v => somma(v.voce))]]);
}

/** I servizi del mese, uno per riga, col costo voce per voce. */
export function csvServizi(m: MeseNcc): string {
  const testata = ["Data", "Conducente", "Destinazione", "Comune", "Orario", "Lavoro", "Notturno", "Festivo", ...VOCI.map(v => v.nome), "Verificato", "Avvisi"];
  return csv([testata, ...m.righe.map(({ servizio: s, luogo, costo: c }) => [
    s.data, s.conducente, s.destinazione, luogoLeggibile(luogo), orario(s), durata(c.minuti.lavoro),
    durata(c.minuti.notturno + c.minuti.festivoNotturno), durata(c.minuti.festivo + c.minuti.festivoNotturno),
    ...VOCI.map(v => c.euro[v.voce]), s.verificato ? "sì" : "no", c.avvisi.join(" · "),
  ])]);
}

/* ── Il calendario: prenotazioni, incarichi, documenti (NCC 5/6) ──────────── */

/** I ruoli NCC di chi guarda: l'amministratore li ha tutti. Chi può davvero fare una cosa lo decide l'API. */
export function ruoliNccUtente(u: { role?: string; ncc?: readonly string[] } | null | undefined): RuoloNcc[] {
  return ruoliNccDi({ admin: u?.role === "admin", ncc: u?.ncc ?? [] });
}

/** consuntivata: ogni incarico ha il suo consuntivo */
export type StatoPrenotazione = "da_assegnare" | "assegnata" | "consuntivata" | "annullata";
export const NOMI_STATI: Record<StatoPrenotazione, string> = {
  da_assegnare: "Da assegnare", assegnata: "Assegnata", consuntivata: "Consuntivata", annullata: "Annullata",
};

/** Il consuntivo di un incarico: un servizio (un giorno) o un viaggio di più giorni. */
export interface ConsuntivoIncarico { dal: string; al: string; giorni: number; viaggio: boolean }

/** Prezzo, costo dei conducenti e margine di una prenotazione: l'API li manda solo ad Accounting. */
export interface EconomiaPrenotazione {
  costo: number;
  /** null se manca il prezzo, un consuntivo o una tariffa */
  margine: number | null;
  consuntivati: number;
  incarichi: number;
  senzaTariffa: number;
}

export interface IncaricoNcc {
  id: string;
  conducenteId: string;
  conducente: string;
  vettura: string;
  nota: string | null;
  assegnatoIl: string;
  /** gli altri servizi dello stesso conducente nello stesso tempo, già scritti dall'API */
  sovrapposizioni: string[];
  /** il consuntivo scritto da Accounting; null = da fare */
  consuntivo: ConsuntivoIncarico | null;
}

export interface DocumentoNcc { id: string; nome: string; byte: number; incaricoId: string | null; caricatoIl: string }

export interface PrenotazioneNcc {
  id: string;
  dal: string;
  oraInizio: number;
  al: string;
  oraFine: number;
  cliente: string | null;
  destinazione: string;
  descrizione: string | null;
  note: string | null;
  /** null: da definire, o chi guarda non vede i prezzi */
  prezzo: number | null;
  conducentiConsigliati: { id: string; nome: string }[];
  annullataIl: string | null;
  stato: StatoPrenotazione;
  creatoIl: string;
  aggiornatoIl: string;
  incarichi: IncaricoNcc[];
  documenti: DocumentoNcc[];
  /** solo per Accounting */
  economia?: EconomiaPrenotazione;
}

export interface CalendarioNcc { prenotazioni: PrenotazioneNcc[]; vedePrezzi: boolean; vedeCosti?: boolean }
export interface NomeConducente { id: string; nome: string; attivo: boolean }
export interface VetturaNcc { numero: string; targa: string | null; modello: string | null; stato: string }

/** «2026-11» spostato di `delta` mesi. */
export function meseVicino(mese: string, delta: number): string {
  const [a, m] = mese.split("-").map(Number);
  const d = new Date(Date.UTC(a, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${due(d.getUTCMonth() + 1)}`;
}

const isoUTC = (d: Date) => d.toISOString().slice(0, 10);

/** Le settimane del mese come le mostra il calendario: da lunedì a domenica, con i giorni dei mesi accanto. */
export function settimaneDelMese(mese: string): string[][] {
  const [a, m] = mese.split("-").map(Number);
  const prima = (new Date(Date.UTC(a, m - 1, 1)).getUTCDay() + 6) % 7;
  const giorniNelMese = new Date(Date.UTC(a, m, 0)).getUTCDate();
  const celle = Math.ceil((prima + giorniNelMese) / 7) * 7;
  const out: string[][] = [];
  for (let i = 0; i < celle; i++) {
    if (i % 7 === 0) out.push([]);
    out[out.length - 1].push(isoUTC(new Date(Date.UTC(a, m - 1, 1 - prima + i))));
  }
  return out;
}

/** Il giorno di oggi, «AAAA-MM-GG», nel fuso del browser. */
export const oggiISO = (d: Date): string => `${d.getFullYear()}-${due(d.getMonth() + 1)}-${due(d.getDate())}`;

/** Le prenotazioni che toccano un giorno: prima le attive, per ora di inizio. */
export function prenotazioniDelGiorno(elenco: readonly PrenotazioneNcc[], g: string): PrenotazioneNcc[] {
  return elenco.filter(p => p.dal <= g && p.al >= g)
    .sort((x, y) => Number(x.stato === "annullata") - Number(y.stato === "annullata")
      || (x.dal === g ? x.oraInizio : 0) - (y.dal === g ? y.oraInizio : 0) || x.destinazione.localeCompare(y.destinazione, "it"));
}

/** «08:00–18:00», o «10/03 22:00 → 11/03 02:00» per un servizio che finisce un altro giorno. */
export function orarioPrenotazione(p: Pick<PrenotazioneNcc, "dal" | "oraInizio" | "al" | "oraFine">): string {
  if (p.dal === p.al) return `${hhmm(p.oraInizio)}–${hhmm(p.oraFine)}`;
  const gm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
  return `${gm(p.dal)} ${hhmm(p.oraInizio)} → ${gm(p.al)} ${hhmm(p.oraFine)}`;
}

/** L'orario dentro un giorno del calendario: «08:00», «→ 18:00» l'ultimo giorno, «tutto il giorno» in mezzo. */
export function orarioNelGiorno(p: Pick<PrenotazioneNcc, "dal" | "oraInizio" | "al" | "oraFine">, g: string): string {
  if (p.dal === p.al) return `${hhmm(p.oraInizio)}–${hhmm(p.oraFine)}`;
  if (g === p.dal) return `${hhmm(p.oraInizio)} →`;
  if (g === p.al) return `→ ${hhmm(p.oraFine)}`;
  return "tutto il giorno";
}

/** «1,2 MB», «350 kB». */
export function byteLeggibili(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} byte`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} kB`;
  return `${String(Math.round((n / (1024 * 1024)) * 10) / 10).replace(".", ",")} MB`;
}

/** I giorni massimi di una prenotazione, la partenza e il rientro compresi (come l'API). */
export const GIORNI_MASSIMI_PRENOTAZIONE = 31;
export const CONSIGLIATI_MASSIMI = 10;
export const BYTE_MASSIMI_DOCUMENTO = 10 * 1024 * 1024;

/** La prenotazione come si scrive nel modulo: tutto testo. */
export interface BozzaPrenotazione {
  dal: string;
  oraInizio: string;
  /** vuoto = lo stesso giorno */
  al: string;
  oraFine: string;
  cliente: string;
  destinazione: string;
  descrizione: string;
  note: string;
  /** vuoto = da definire */
  prezzo: string;
  consigliati: string[];
}

export function bozzaPrenotazioneNuova(g: string): BozzaPrenotazione {
  return { dal: g, oraInizio: "", al: "", oraFine: "", cliente: "", destinazione: "", descrizione: "", note: "", prezzo: "", consigliati: [] };
}

export function bozzaDiPrenotazione(p: PrenotazioneNcc): BozzaPrenotazione {
  return {
    dal: p.dal, oraInizio: hhmm(p.oraInizio), al: p.al === p.dal ? "" : p.al, oraFine: hhmm(p.oraFine),
    cliente: p.cliente ?? "", destinazione: p.destinazione, descrizione: p.descrizione ?? "", note: p.note ?? "",
    prezzo: p.prezzo === null ? "" : String(p.prezzo).replace(".", ","), consigliati: p.conducentiConsigliati.map(c => c.id),
  };
}

export interface DatiPrenotazione {
  dal: string; oraInizio: number; al: string; oraFine: number;
  cliente: string | null; destinazione: string; descrizione: string | null; note: string | null;
  prezzo: number | null; conducentiConsigliati: string[];
}

const DATA = /^\d{4}-\d{2}-\d{2}$/;

/** Il modulo controllato come lo controlla l'API, con il messaggio da mostrare. */
export function datiDaBozzaPrenotazione(b: BozzaPrenotazione): { ok: true; dati: DatiPrenotazione } | { ok: false; errore: string } {
  if (!DATA.test(b.dal)) return { ok: false, errore: "Manca il giorno di inizio" };
  const al = b.al.trim() || b.dal;
  if (!DATA.test(al)) return { ok: false, errore: "Il giorno di fine non è una data" };
  const oraInizio = leggiOra(b.oraInizio), oraFine = leggiOra(b.oraFine);
  if (oraInizio === null) return { ok: false, errore: "Manca l'ora di inizio (ore:minuti)" };
  if (oraFine === null) return { ok: false, errore: "Manca l'ora di fine (ore:minuti)" };
  if (al < b.dal || (al === b.dal && oraFine <= oraInizio)) {
    return { ok: false, errore: "La fine viene prima dell'inizio: un servizio che passa la mezzanotte finisce il giorno dopo" };
  }
  if (giorniTra(b.dal, al) > GIORNI_MASSIMI_PRENOTAZIONE) return { ok: false, errore: `Al più ${GIORNI_MASSIMI_PRENOTAZIONE} giorni` };
  const destinazione = b.destinazione.replace(/\s+/g, " ").trim();
  if (!destinazione) return { ok: false, errore: "Manca la destinazione" };
  let prezzo: number | null = null;
  if (b.prezzo.trim()) {
    prezzo = leggiEuro(b.prezzo);
    if (prezzo === null) return { ok: false, errore: "Il prezzo non si legge: un importo in euro, come 480,00" };
  }
  if (b.consigliati.length > CONSIGLIATI_MASSIMI) return { ok: false, errore: `Al più ${CONSIGLIATI_MASSIMI} conducenti consigliati` };
  const opz = (t: string) => t.trim() || null;
  return {
    ok: true,
    dati: {
      dal: b.dal, oraInizio, al, oraFine, cliente: opz(b.cliente.replace(/\s+/g, " ")), destinazione,
      descrizione: opz(b.descrizione), note: opz(b.note), prezzo, conducentiConsigliati: [...new Set(b.consigliati)],
    },
  };
}

/** Una vettura dell'Officina come si sceglie: «512 · modello · targa». */
export function vetturaLeggibile(v: VetturaNcc): string {
  return [v.numero, v.modello, v.targa].filter(Boolean).join(" · ");
}

/* ── Il consuntivo dagli incarichi e il margine (NCC 6/6) ─────────────────── */

const giornoDopo = (d: string): string => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const giornoMese = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

/**
 * Il servizio venduto sta in un giorno? Anche oltre la mezzanotte, se finisce
 * il giorno dopo prima dell'ora di inizio (meno di 24 ore): allora il
 * consuntivo è un servizio. Più lungo, è un viaggio di più giorni.
 */
export function inUnGiorno(p: Pick<PrenotazioneNcc, "dal" | "oraInizio" | "al" | "oraFine">): boolean {
  return p.dal === p.al || (p.al === giornoDopo(p.dal) && p.oraFine < p.oraInizio);
}

/**
 * Il consuntivo di un incarico come parte nel modulo: giorni, orari e
 * destinazione venduti, il conducente dell'incarico. Un servizio di più giorni
 * diventa un viaggio di giornate convenzionali (senza orari). I tempi di
 * guida e le spese li scrive Accounting coi dati effettivi.
 */
export function bozzaDaIncarico(p: Pick<PrenotazioneNcc, "dal" | "oraInizio" | "al" | "oraFine" | "destinazione">,
  i: Pick<IncaricoNcc, "conducenteId">): BozzaServizio {
  const unGiorno = inUnGiorno(p);
  return {
    ...bozzaNuova(p.dal.slice(0, 7), new Date(0), i.conducenteId),
    data: p.dal, fino: unGiorno ? "" : p.al, destinazione: p.destinazione,
    inizio: unGiorno ? hhmm(p.oraInizio) : "", fine: unGiorno ? hhmm(p.oraFine) : "",
  };
}

/** «il 12/05», o «dal 30/05 al 02/06 · 4 giornate». */
export function consuntivoLeggibile(c: ConsuntivoIncarico): string {
  if (c.dal === c.al && !c.viaggio) return `il ${giornoMese(c.dal)}`;
  return `dal ${giornoMese(c.dal)} al ${giornoMese(c.al)} · ${c.giorni} giornate`;
}

/** Finito prima di oggi e con un incarico ancora senza consuntivo. */
export function daConsuntivare(p: Pick<PrenotazioneNcc, "stato" | "al">, oggi: string): boolean {
  return p.stato === "assegnata" && p.al < oggi;
}

/** Perché una prenotazione non ha (ancora) il margine. null = ce l'ha. */
export function senzaMargine(p: Pick<PrenotazioneNcc, "prezzo" | "economia" | "stato">): string | null {
  const e = p.economia;
  if (!e || e.margine !== null) return null;
  if (p.stato === "annullata") return "annullato";
  if (!e.incarichi) return "nessun incarico";
  if (e.consuntivati < e.incarichi) return e.incarichi - e.consuntivati === 1 ? "manca un consuntivo" : `mancano ${e.incarichi - e.consuntivati} consuntivi`;
  if (e.senzaTariffa) return "tariffe mancanti";
  if (p.prezzo === null) return "prezzo da definire";
  return "";
}

/** I totali dei servizi che hanno il margine (consuntivo completo, prezzo, tariffe). */
export function totaliEconomia(elenco: readonly Pick<PrenotazioneNcc, "prezzo" | "economia">[]):
  { servizi: number; prezzo: number; costo: number; margine: number } {
  const t = { servizi: 0, prezzo: 0, costo: 0, margine: 0 };
  for (const p of elenco) {
    if (!p.economia || p.economia.margine === null || p.prezzo === null) continue;
    t.servizi++;
    t.prezzo += p.prezzo;
    t.costo += p.economia.costo;
    t.margine += p.economia.margine;
  }
  const r = (x: number) => Math.round(x * 100) / 100;
  return { servizi: t.servizi, prezzo: r(t.prezzo), costo: r(t.costo), margine: r(t.margine) };
}
