/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — le prenotazioni, gli incarichi, i documenti
 * ───────────────────────────────────────────────────────────────────────────
 * Il percorso di un noleggio (migrazioni 0072 e 0073):
 *   Sales       mette in calendario il servizio venduto (prenotazione): giorni
 *               e orari, cliente, destinazione, descrizione, note, conducenti
 *               consigliati, prezzo di vendita;
 *   Operations  lo assegna ufficialmente: un incarico per conducente, con la
 *               vettura; allega i documenti;
 *   Accounting  scrive il consuntivo di ogni incarico coi dati effettivi: un
 *               servizio, o un viaggio di più giorni (archivio.ts). Il margine
 *               della prenotazione è il prezzo meno il costo dei conducenti
 *               dei consuntivi, calcolato come nel mese (economiaDi).
 * Un incarico col consuntivo non si toglie e non cambia conducente; una
 * prenotazione con un consuntivo non si annulla.
 * I controlli di chi può fare cosa stanno nelle rotte (routes/ncc.ts); qui le
 * regole sui dati. Una prenotazione annullata resta, con i suoi incarichi e
 * documenti: si toglie solo finché non ne ha.
 * Un PDF sta nel database (come i file dei dati aperti, migrazione 0037): al
 * più 10 MB, e se ne riconosce l'intestazione «%PDF-».
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { RifiutoNcc, costiDeiServizi } from "./archivio";

const righe = (r: any): any[] => r?.rows ?? r ?? [];
const giornoISO = (d: unknown): string => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const istante = (d: unknown): string | null => (d === null || d === undefined ? null : d instanceof Date ? d.toISOString() : String(d));
const codice = (e: any) => String(e?.code ?? e?.cause?.code ?? "");
const vincolo = (e: any) => String(e?.constraint ?? e?.cause?.constraint ?? "");
type Esegui = { execute: typeof db.execute };

/* ── Validazione ──────────────────────────────────────────────────────────── */

/** I giorni di una prenotazione: al più 31, partenza e rientro compresi. */
export const GIORNI_MASSIMI_PRENOTAZIONE = 31;
/** L'intervallo che si legge in una volta: un mese di calendario con le settimane intorno. */
export const GIORNI_MASSIMI_LETTURA = 62;
/** I documenti di una prenotazione. */
export const DOCUMENTI_MASSIMI = 30;
export const BYTE_MASSIMI_DOCUMENTO = 10 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENZA_CONTROLLO = /^[^\u0000-\u001f\u007f]*$/;
/** Testo libero su più righe: niente caratteri di controllo tranne a capo e tabulazione. */
const SENZA_CONTROLLO_RIGHE = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;

const dataVera = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "una data AAAA-MM-GG")
  .refine(d => { const t = Date.parse(`${d}T00:00:00Z`); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d; }, "una data che esiste");
const riga = (max: number) => z.string().transform(s => s.replace(/\s+/g, " ").trim()).pipe(
  z.string().min(1, "non può essere vuoto").max(max, `al più ${max} caratteri`).regex(SENZA_CONTROLLO, "senza caratteri di controllo"));
/** Una riga facoltativa: vuota = null. */
const rigaOpz = (max: number) => z.union([z.null(), z.string()]).transform(s => (s ?? "").replace(/\s+/g, " ").trim()).pipe(
  z.string().max(max, `al più ${max} caratteri`).regex(SENZA_CONTROLLO, "senza caratteri di controllo")).transform(s => s || null);
/** Un testo su più righe facoltativo: vuoto = null. */
const testoOpz = (max: number) => z.union([z.null(), z.string()]).transform(s => (s ?? "").replace(/\r\n?/g, "\n").trim()).pipe(
  z.string().max(max, `al più ${max} caratteri`).regex(SENZA_CONTROLLO_RIGHE, "senza caratteri di controllo")).transform(s => s || null);
const ora = z.number().int().min(0).max(1439);
const id = z.string().regex(UUID, "un identificativo");

const giorni = (dal: string, al: string) => Math.round((Date.parse(`${al}T00:00:00Z`) - Date.parse(`${dal}T00:00:00Z`)) / 86_400_000);

export const DatiPrenotazione = z.object({
  dal: dataVera,
  oraInizio: ora,
  al: dataVera,
  oraFine: ora,
  cliente: rigaOpz(120).optional().default(null),
  destinazione: riga(120),
  descrizione: testoOpz(2000).optional().default(null),
  note: testoOpz(2000).optional().default(null),
  /** il prezzo di vendita; null = da definire */
  prezzo: z.union([z.null(), z.number().min(0).max(9_999_999)]).optional().default(null)
    .transform(x => (x === null ? null : Math.round(x * 100) / 100)),
  conducentiConsigliati: z.array(id).max(10, "al più 10 conducenti consigliati").optional().default([])
    .transform(a => [...new Set(a.map(x => x.toLowerCase()))]),
  /** annullata (vale solo nella modifica) */
  annullata: z.boolean().optional(),
}).strict()
  .refine(p => p.al > p.dal || (p.al === p.dal && p.oraFine > p.oraInizio),
    { message: "la fine viene prima dell'inizio (un servizio che passa la mezzanotte finisce il giorno dopo)", path: ["oraFine"] })
  .refine(p => giorni(p.dal, p.al) < GIORNI_MASSIMI_PRENOTAZIONE,
    { message: `al più ${GIORNI_MASSIMI_PRENOTAZIONE} giorni`, path: ["al"] });
export type DatiPrenotazione = z.infer<typeof DatiPrenotazione>;

export const DatiIncarico = z.object({
  conducenteId: id,
  vettura: riga(40),
  nota: rigaOpz(500).optional().default(null),
}).strict();
export type DatiIncarico = z.infer<typeof DatiIncarico>;

/* ── Lettura ──────────────────────────────────────────────────────────────── */

/** consuntivata: ogni incarico ha il suo consuntivo */
export type StatoPrenotazione = "da_assegnare" | "assegnata" | "consuntivata" | "annullata";

/** Il consuntivo di un incarico: un servizio (un giorno) o un viaggio di più giorni. */
export interface ConsuntivoIncarico {
  dal: string;
  al: string;
  /** le giornate: 1 per un servizio */
  giorni: number;
  viaggio: boolean;
}

/** Prezzo, costo e margine di una prenotazione: solo per Accounting. */
export interface EconomiaPrenotazione {
  /** il costo dei conducenti dei consuntivi scritti, come nel loro mese (congelato se è chiuso) */
  costo: number;
  /** prezzo − costo; null se manca il prezzo, un consuntivo o una tariffa */
  margine: number | null;
  /** gli incarichi col consuntivo, su quanti ce ne sono */
  consuntivati: number;
  incarichi: number;
  /** giornate dei consuntivi senza tariffe in vigore: il loro costo è zero */
  senzaTariffa: number;
}

export interface IncaricoNcc {
  id: string;
  conducenteId: string;
  /** il nome del conducente, «Cognome Nome» */
  conducente: string;
  vettura: string;
  nota: string | null;
  assegnatoIl: string;
  /** gli altri servizi dello stesso conducente nello stesso tempo, già scritti per la pagina */
  sovrapposizioni: string[];
  /** il consuntivo scritto da Accounting; null = da fare */
  consuntivo: ConsuntivoIncarico | null;
}

export interface DocumentoNcc {
  id: string;
  nome: string;
  byte: number;
  incaricoId: string | null;
  caricatoIl: string;
}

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
  /** null anche per chi non vede i prezzi (lo decide la rotta) */
  prezzo: number | null;
  conducentiConsigliati: { id: string; nome: string }[];
  annullataIl: string | null;
  stato: StatoPrenotazione;
  creatoIl: string;
  aggiornatoIl: string;
  incarichi: IncaricoNcc[];
  documenti: DocumentoNcc[];
  /** solo se chiesto (Accounting): prezzo, costo dei conducenti, margine */
  economia?: EconomiaPrenotazione;
}

/** Che cosa si legge oltre al calendario. */
export interface OpzioniLettura {
  /** il costo dei consuntivi e il margine: solo per Accounting (lo decide la rotta) */
  economia?: boolean;
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const giornoBreve = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

/** Le prenotazioni che toccano i giorni [dal, al], con incarichi e documenti. */
export async function leggiPrenotazioni(dal: string, al: string, ex: Esegui = db, opz: OpzioniLettura = {}): Promise<PrenotazioneNcc[]> {
  const g = giorni(dal, al);
  if (!(g >= 0)) throw new RifiutoNcc(400, "Intervallo non valido: «al» viene prima di «dal»");
  if (g >= GIORNI_MASSIMI_LETTURA) throw new RifiutoNcc(400, `Al più ${GIORNI_MASSIMI_LETTURA} giorni per volta`);
  const p = righe(await ex.execute(sql`
    SELECT p.*, coalesce((
             SELECT jsonb_agg(jsonb_build_object('id', c.id, 'nome', c.nome) ORDER BY c.nome)
               FROM public.ncc_conducenti c WHERE c.id = ANY (p.conducenti_consigliati)), '[]'::jsonb) AS consigliati
      FROM public.ncc_prenotazioni p
     WHERE p.dal <= ${al}::date AND p.al >= ${dal}::date
     ORDER BY p.dal, p.ora_inizio, p.destinazione, p.id`));
  return completa(p, ex, opz);
}

/** Una prenotazione sola. */
export async function leggiPrenotazione(idP: string, ex: Esegui = db, opz: OpzioniLettura = {}): Promise<PrenotazioneNcc | null> {
  const p = righe(await ex.execute(sql`
    SELECT p.*, coalesce((
             SELECT jsonb_agg(jsonb_build_object('id', c.id, 'nome', c.nome) ORDER BY c.nome)
               FROM public.ncc_conducenti c WHERE c.id = ANY (p.conducenti_consigliati)), '[]'::jsonb) AS consigliati
      FROM public.ncc_prenotazioni p WHERE p.id = ${idP}::uuid`));
  return (await completa(p, ex, opz))[0] ?? null;
}

async function completa(p: any[], ex: Esegui, opz: OpzioniLettura = {}): Promise<PrenotazioneNcc[]> {
  if (!p.length) return [];
  const ids = sql`ARRAY[${sql.join(p.map(x => sql`${x.id}::uuid`), sql`, `)}]`;
  const inc = righe(await ex.execute(sql`
    SELECT i.id, i.prenotazione_id, i.conducente_id, c.nome AS conducente, i.vettura, i.nota, i.assegnato_il
      FROM public.ncc_incarichi i JOIN public.ncc_conducenti c ON c.id = i.conducente_id
     WHERE i.prenotazione_id = ANY (${ids})
     ORDER BY c.nome, i.id`));
  /* lo stesso conducente in un altro servizio non annullato che si accavalla: un avviso, non un blocco */
  const sov = righe(await ex.execute(sql`
    SELECT i.id AS incarico, p2.dal, p2.ora_inizio, p2.destinazione
      FROM public.ncc_incarichi i
      JOIN public.ncc_prenotazioni p ON p.id = i.prenotazione_id
      JOIN public.ncc_incarichi i2 ON i2.conducente_id = i.conducente_id AND i2.prenotazione_id <> i.prenotazione_id
      JOIN public.ncc_prenotazioni p2 ON p2.id = i2.prenotazione_id AND p2.annullata_il IS NULL
     WHERE i.prenotazione_id = ANY (${ids})
       AND p.dal + make_interval(mins => p.ora_inizio) < p2.al + make_interval(mins => p2.ora_fine)
       AND p2.dal + make_interval(mins => p2.ora_inizio) < p.al + make_interval(mins => p.ora_fine)
     ORDER BY p2.dal, p2.ora_inizio`));
  const doc = righe(await ex.execute(sql`
    SELECT id, prenotazione_id, nome, byte, incarico_id, caricato_il
      FROM public.ncc_documenti WHERE prenotazione_id = ANY (${ids})
     ORDER BY caricato_il, id`));
  /* i consuntivi: per incarico le giornate scritte; gli id servono solo al costo */
  const cons = righe(await ex.execute(sql`
    SELECT s.incarico_id, min(s.data) AS dal, max(s.data) AS al, count(*)::int AS giorni, bool_or(s.viaggio_id IS NOT NULL) AS viaggio,
           array_agg(s.id::text ORDER BY s.data) AS servizi, array_agg(to_char(s.data, 'YYYY-MM') ORDER BY s.data) AS mesi
      FROM public.ncc_servizi s JOIN public.ncc_incarichi i ON i.id = s.incarico_id
     WHERE i.prenotazione_id = ANY (${ids})
     GROUP BY s.incarico_id`));
  const consPer = new Map<string, any>(cons.map(c => [String(c.incarico_id), c]));
  const sovPer = new Map<string, string[]>();
  for (const s of sov) {
    const l = sovPer.get(s.incarico) ?? [];
    l.push(`anche il ${giornoBreve(giornoISO(s.dal))} alle ${hhmm(Number(s.ora_inizio))} (${s.destinazione})`);
    sovPer.set(s.incarico, l);
  }
  const out: PrenotazioneNcc[] = p.map(x => {
    const incarichi: IncaricoNcc[] = inc.filter(i => i.prenotazione_id === x.id).map(i => ({
      id: i.id, conducenteId: i.conducente_id, conducente: i.conducente, vettura: i.vettura, nota: i.nota ?? null,
      assegnatoIl: istante(i.assegnato_il)!, sovrapposizioni: sovPer.get(i.id) ?? [],
      consuntivo: consPer.has(String(i.id)) ? {
        dal: giornoISO(consPer.get(String(i.id)).dal), al: giornoISO(consPer.get(String(i.id)).al),
        giorni: Number(consPer.get(String(i.id)).giorni), viaggio: consPer.get(String(i.id)).viaggio === true,
      } : null,
    }));
    const annullataIl = istante(x.annullata_il);
    return {
      id: x.id, dal: giornoISO(x.dal), oraInizio: Number(x.ora_inizio), al: giornoISO(x.al), oraFine: Number(x.ora_fine),
      cliente: x.cliente ?? null, destinazione: x.destinazione, descrizione: x.descrizione ?? null, note: x.note ?? null,
      prezzo: x.prezzo === null || x.prezzo === undefined ? null : Number(x.prezzo),
      conducentiConsigliati: Array.isArray(x.consigliati) ? x.consigliati : [],
      annullataIl,
      stato: statoDi(annullataIl, incarichi),
      creatoIl: istante(x.creato_il)!, aggiornatoIl: istante(x.aggiornato_il)!,
      incarichi,
      documenti: doc.filter(d => d.prenotazione_id === x.id).map(d => ({
        id: d.id, nome: d.nome, byte: Number(d.byte), incaricoId: d.incarico_id ?? null, caricatoIl: istante(d.caricato_il)!,
      })),
    };
  });
  if (opz.economia) await aggiungiEconomia(out, cons);
  return out;
}

export function statoDi(annullataIl: string | null, incarichi: readonly Pick<IncaricoNcc, "consuntivo">[]): StatoPrenotazione {
  if (annullataIl) return "annullata";
  if (!incarichi.length) return "da_assegnare";
  return incarichi.every(i => i.consuntivo) ? "consuntivata" : "assegnata";
}

/** Il margine: prezzo meno costo; null se manca il prezzo, un consuntivo o una tariffa. */
export function margineDi(prezzo: number | null, e: Omit<EconomiaPrenotazione, "margine">): number | null {
  if (prezzo === null || !e.incarichi || e.consuntivati < e.incarichi || e.senzaTariffa > 0) return null;
  return Math.round((prezzo - e.costo) * 100) / 100;
}

/**
 * Prezzo, costo e margine (Accounting). Il costo di ogni giornata è quello del
 * suo mese (archivio.ts, costiDeiServizi): lo stesso numero del consuntivo,
 * congelato se il mese è chiuso.
 */
async function aggiungiEconomia(prenotazioni: PrenotazioneNcc[], cons: any[]): Promise<void> {
  const perMese = new Map<string, string[]>();
  for (const c of cons) {
    (c.servizi as string[]).forEach((idS, k) => {
      const m = String((c.mesi as string[])[k]);
      perMese.set(m, [...(perMese.get(m) ?? []), String(idS)]);
    });
  }
  const costi = perMese.size ? await costiDeiServizi(perMese) : new Map();
  const servizi = new Map<string, string[]>(cons.map(c => [String(c.incarico_id), (c.servizi as string[]).map(String)]));
  for (const p of prenotazioni) {
    let costo = 0, senzaTariffa = 0;
    for (const i of p.incarichi) {
      for (const idS of servizi.get(i.id) ?? []) {
        const c = costi.get(idS);
        if (!c || c.parametriDal === null) senzaTariffa++;
        costo += c?.euro.totale ?? 0;
      }
    }
    const base = {
      costo: Math.round(costo * 100) / 100, consuntivati: p.incarichi.filter(i => i.consuntivo).length,
      incarichi: p.incarichi.length, senzaTariffa,
    };
    p.economia = { ...base, margine: margineDi(p.prezzo, base) };
  }
}

/** I conducenti per i menu di Sales e Operations: solo nome e se è attivo. */
export async function nomiConducenti(): Promise<{ id: string; nome: string; attivo: boolean }[]> {
  return righe(await db.execute(sql`SELECT id, nome, attivo FROM public.ncc_conducenti ORDER BY nome, id`))
    .map(c => ({ id: c.id, nome: c.nome, attivo: c.attivo !== false }));
}

/* ── Prenotazioni ─────────────────────────────────────────────────────────── */

async function controllaConsigliati(ex: Esegui, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const noti = new Set(righe(await ex.execute(sql`
    SELECT id FROM public.ncc_conducenti WHERE id = ANY (ARRAY[${sql.join(ids.map(x => sql`${x}::uuid`), sql`, `)}])`)).map(r => String(r.id)));
  if (ids.some(x => !noti.has(x))) throw new RifiutoNcc(400, "Fra i conducenti consigliati ce n'è uno che non esiste più: ricarica la pagina");
}

const arrayUuid = (v: readonly string[]) =>
  v.length ? sql`ARRAY[${sql.join(v.map(x => sql`${x}::uuid`), sql`, `)}]` : sql`'{}'::uuid[]`;

export async function creaPrenotazione(d: DatiPrenotazione, utente: string | null): Promise<PrenotazioneNcc> {
  return db.transaction(async tx => {
    await controllaConsigliati(tx, d.conducentiConsigliati);
    const r = righe(await tx.execute(sql`
      INSERT INTO public.ncc_prenotazioni (dal, ora_inizio, al, ora_fine, cliente, destinazione, descrizione, note, prezzo,
                                           conducenti_consigliati, annullata_il, creata_da)
      VALUES (${d.dal}::date, ${d.oraInizio}, ${d.al}::date, ${d.oraFine}, ${d.cliente}, ${d.destinazione}, ${d.descrizione},
              ${d.note}, ${d.prezzo}, ${arrayUuid(d.conducentiConsigliati)}, ${d.annullata ? sql`now()` : sql`NULL`},
              ${utente}::uuid)
      RETURNING id`));
    return (await leggiPrenotazione(r[0].id, tx))!;
  });
}

/** Ha già un consuntivo? (una prenotazione o un incarico) */
async function conConsuntivo(tx: Esegui, cosa: { prenotazione: string } | { incarico: string }): Promise<boolean> {
  const r = righe(await tx.execute("prenotazione" in cosa
    ? sql`SELECT 1 FROM public.ncc_servizi s JOIN public.ncc_incarichi i ON i.id = s.incarico_id
           WHERE i.prenotazione_id = ${cosa.prenotazione}::uuid LIMIT 1`
    : sql`SELECT 1 FROM public.ncc_servizi WHERE incarico_id = ${cosa.incarico}::uuid LIMIT 1`));
  return r.length > 0;
}

export async function modificaPrenotazione(idP: string, d: DatiPrenotazione): Promise<PrenotazioneNcc> {
  return db.transaction(async tx => {
    /* sotto lucchetto, come il consuntivo (archivio.ts): l'annullo vede un consuntivo appena scritto */
    const ora = righe(await tx.execute(sql`SELECT annullata_il FROM public.ncc_prenotazioni WHERE id = ${idP}::uuid FOR UPDATE`));
    if (!ora.length) throw new RifiutoNcc(404, "Prenotazione non trovata");
    if (d.annullata === true && !ora[0].annullata_il && await conConsuntivo(tx, { prenotazione: idP })) {
      throw new RifiutoNcc(409, "Il servizio ha già il consuntivo: non si annulla. Se non si è fatto, Accounting toglie prima il consuntivo");
    }
    await controllaConsigliati(tx, d.conducentiConsigliati);
    const annullata = d.annullata === undefined
      ? sql`annullata_il`
      : d.annullata ? sql`coalesce(annullata_il, now())` : sql`NULL`;
    const r = righe(await tx.execute(sql`
      UPDATE public.ncc_prenotazioni SET
        dal = ${d.dal}::date, ora_inizio = ${d.oraInizio}, al = ${d.al}::date, ora_fine = ${d.oraFine},
        cliente = ${d.cliente}, destinazione = ${d.destinazione}, descrizione = ${d.descrizione}, note = ${d.note},
        prezzo = ${d.prezzo}, conducenti_consigliati = ${arrayUuid(d.conducentiConsigliati)},
        annullata_il = ${annullata}, aggiornato_il = now()
       WHERE id = ${idP}::uuid
       RETURNING id`));
    if (!r.length) throw new RifiutoNcc(404, "Prenotazione non trovata");
    return (await leggiPrenotazione(idP, tx))!;
  });
}

export async function cancellaPrenotazione(idP: string): Promise<void> {
  try {
    const r = righe(await db.execute(sql`DELETE FROM public.ncc_prenotazioni WHERE id = ${idP}::uuid RETURNING id`));
    if (!r.length) throw new RifiutoNcc(404, "Prenotazione non trovata");
  } catch (e) {
    if (codice(e) === "23503") throw new RifiutoNcc(409, "Ha già incarichi o documenti: si può annullare, non togliere");
    throw e;
  }
}

/* ── Incarichi ────────────────────────────────────────────────────────────── */

/** La prenotazione sotto lucchetto, se esiste e non è annullata. */
async function prenotazioneAperta(tx: Esegui, idP: string): Promise<void> {
  const r = righe(await tx.execute(sql`SELECT annullata_il FROM public.ncc_prenotazioni WHERE id = ${idP}::uuid FOR UPDATE`));
  if (!r.length) throw new RifiutoNcc(404, "Prenotazione non trovata");
  if (r[0].annullata_il) throw new RifiutoNcc(409, "La prenotazione è annullata: riattivala prima di assegnarla");
}

async function conducenteAttivo(tx: Esegui, idC: string): Promise<void> {
  const r = righe(await tx.execute(sql`SELECT attivo FROM public.ncc_conducenti WHERE id = ${idC}::uuid`));
  if (!r.length) throw new RifiutoNcc(400, "Conducente sconosciuto: ricarica la pagina");
  if (r[0].attivo === false) throw new RifiutoNcc(409, "Il conducente non è attivo");
}

const rifiutoIncarico = (e: unknown): never => {
  if (codice(e) === "23505" && vincolo(e) === "ncc_incarichi_uno_per_conducente") {
    throw new RifiutoNcc(409, "Il conducente ha già un incarico in questo servizio");
  }
  throw e;
};

export async function creaIncarico(idP: string, d: DatiIncarico, utente: string | null): Promise<PrenotazioneNcc> {
  return db.transaction(async tx => {
    await prenotazioneAperta(tx, idP);
    await conducenteAttivo(tx, d.conducenteId);
    try {
      await tx.execute(sql`
        INSERT INTO public.ncc_incarichi (prenotazione_id, conducente_id, vettura, nota, assegnato_da)
        VALUES (${idP}::uuid, ${d.conducenteId}::uuid, ${d.vettura}, ${d.nota}, ${utente}::uuid)`);
    } catch (e) { rifiutoIncarico(e); }
    return (await leggiPrenotazione(idP, tx))!;
  });
}

export async function modificaIncarico(idI: string, d: DatiIncarico): Promise<PrenotazioneNcc> {
  return db.transaction(async tx => {
    const r = righe(await tx.execute(sql`SELECT prenotazione_id, conducente_id FROM public.ncc_incarichi WHERE id = ${idI}::uuid`));
    if (!r.length) throw new RifiutoNcc(404, "Incarico non trovato");
    await prenotazioneAperta(tx, r[0].prenotazione_id);
    if (r[0].conducente_id !== d.conducenteId) {
      if (await conConsuntivo(tx, { incarico: idI })) {
        throw new RifiutoNcc(409, "L'incarico ha già il consuntivo: il conducente non si cambia. Se è sbagliato, Accounting toglie prima il consuntivo");
      }
      await conducenteAttivo(tx, d.conducenteId);
    }
    try {
      await tx.execute(sql`
        UPDATE public.ncc_incarichi SET conducente_id = ${d.conducenteId}::uuid, vettura = ${d.vettura}, nota = ${d.nota},
               aggiornato_il = now()
         WHERE id = ${idI}::uuid`);
    } catch (e) { rifiutoIncarico(e); }
    return (await leggiPrenotazione(r[0].prenotazione_id, tx))!;
  });
}

export async function cancellaIncarico(idI: string): Promise<PrenotazioneNcc> {
  try {
    return await db.transaction(async tx => {
      const r = righe(await tx.execute(sql`DELETE FROM public.ncc_incarichi WHERE id = ${idI}::uuid RETURNING prenotazione_id`));
      if (!r.length) throw new RifiutoNcc(404, "Incarico non trovato");
      return (await leggiPrenotazione(r[0].prenotazione_id, tx))!;
    });
  } catch (e) {
    /* ncc_servizi.incarico_id, ON DELETE RESTRICT (0073); i documenti invece restano alla prenotazione */
    if (codice(e) === "23503") throw new RifiutoNcc(409, "L'incarico ha già il consuntivo: non si toglie. Se è sbagliato, Accounting toglie prima il consuntivo");
    throw e;
  }
}

/* ── Documenti ────────────────────────────────────────────────────────────── */

/** Il nome di un file come si mostra: senza cartelle, senza caratteri di controllo, al più 200 caratteri. */
export function nomeDocumento(originale: string): string {
  const base = originale.split(/[\\/]/).pop() ?? "";
  const pulito = base.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const nome = pulito || "documento.pdf";
  if (nome.length <= 200) return nome;
  const est = /\.pdf$/i.test(nome) ? nome.slice(-4) : "";
  return nome.slice(0, 200 - est.length) + est;
}

/** È un PDF? L'intestazione «%PDF-» nei primi byte (alcuni programmi mettono qualcosa prima, entro 1024). */
export function ePdf(buf: Buffer): boolean {
  const i = buf.subarray(0, 1024).indexOf("%PDF-");
  return i >= 0;
}

export async function aggiungiDocumento(
  idP: string, file: { nome: string; buf: Buffer }, incaricoId: string | null, utente: string | null,
): Promise<PrenotazioneNcc> {
  if (!file.buf.length) throw new RifiutoNcc(400, "Il file è vuoto");
  if (file.buf.length > BYTE_MASSIMI_DOCUMENTO) throw new RifiutoNcc(413, "File troppo grande: al massimo 10 MB");
  if (!ePdf(file.buf)) throw new RifiutoNcc(400, "Serve un PDF");
  const impronta = createHash("sha256").update(file.buf).digest("hex");
  return db.transaction(async tx => {
    const p = righe(await tx.execute(sql`SELECT 1 FROM public.ncc_prenotazioni WHERE id = ${idP}::uuid FOR UPDATE`));
    if (!p.length) throw new RifiutoNcc(404, "Prenotazione non trovata");
    if (incaricoId) {
      const i = righe(await tx.execute(sql`
        SELECT 1 FROM public.ncc_incarichi WHERE id = ${incaricoId}::uuid AND prenotazione_id = ${idP}::uuid`));
      if (!i.length) throw new RifiutoNcc(400, "L'incarico non è di questa prenotazione");
    }
    const n = righe(await tx.execute(sql`SELECT count(*)::int AS n FROM public.ncc_documenti WHERE prenotazione_id = ${idP}::uuid`));
    if (Number(n[0]?.n ?? 0) >= DOCUMENTI_MASSIMI) throw new RifiutoNcc(409, `Al più ${DOCUMENTI_MASSIMI} documenti per prenotazione`);
    await tx.execute(sql`
      INSERT INTO public.ncc_documenti (prenotazione_id, incarico_id, nome, byte, impronta, contenuto, caricato_da)
      VALUES (${idP}::uuid, ${incaricoId}::uuid, ${nomeDocumento(file.nome)}, ${file.buf.length}, ${impronta}, ${file.buf},
              ${utente}::uuid)`);
    return (await leggiPrenotazione(idP, tx))!;
  });
}

export async function leggiDocumento(idD: string): Promise<{ nome: string; contenuto: Buffer; impronta: string } | null> {
  const r = righe(await db.execute(sql`SELECT nome, contenuto, impronta FROM public.ncc_documenti WHERE id = ${idD}::uuid`));
  if (!r.length) return null;
  const c = r[0].contenuto;
  return { nome: r[0].nome, impronta: r[0].impronta, contenuto: Buffer.isBuffer(c) ? c : Buffer.from(c) };
}

export async function cancellaDocumento(idD: string): Promise<PrenotazioneNcc> {
  return db.transaction(async tx => {
    const r = righe(await tx.execute(sql`DELETE FROM public.ncc_documenti WHERE id = ${idD}::uuid RETURNING prenotazione_id`));
    if (!r.length) throw new RifiutoNcc(404, "Documento non trovato");
    return (await leggiPrenotazione(r[0].prenotazione_id, tx))!;
  });
}
