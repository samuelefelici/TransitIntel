/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — l'archivio: tariffe, residenze, conducenti, località, servizi,
 *        viaggi di più giorni, mesi chiusi
 * ───────────────────────────────────────────────────────────────────────────
 * Le tabelle sono delle migrazioni 0069 e 0070. Il costo di un servizio non si
 * salva finché il mese è aperto: si calcola alla lettura con calcolo.ts e le
 * tariffe in vigore quel giorno, così una correzione di tariffe o contratti
 * vale subito. Alla chiusura del mese i costi si congelano in ncc_mesi e da
 * lì si leggono; un mese chiuso non accetta servizi nuovi né modifiche.
 *
 * Un viaggio di più giorni è un gruppo di servizi con lo stesso viaggio_id,
 * uno per giorno dalla partenza al rientro, tutti giornate convenzionali
 * (CCNL art. 26 A). Date, conducente, destinazione e azienda sono del
 * viaggio e si cambiano tutti insieme (modificaViaggio); pasto, spese e nota
 * sono del giorno. Ogni giorno sta nel suo mese.
 *
 * Il consuntivo di un incarico del calendario (migrazione 0073) è un servizio,
 * o un viaggio, con incarico_id: lo scrive Accounting dai dati effettivi. Il
 * conducente è quello dell'incarico e un incarico ha un consuntivo solo;
 * togliendo il servizio (o il viaggio) l'incarico torna da consuntivare.
 *
 * I controlli di chi può fare cosa stanno nelle rotte (routes/ncc.ts); qui
 * le regole sui dati: validazione, mesi chiusi, conducenti in uso.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { calcolaServizi, provinciaDiRiferimento, type CostoServizio, type ServizioNcc } from "./calcolo";
import { chiave, localitaDa, riconosciDestinazione, type Luogo, type Riconoscimento } from "./luoghi";
import { GIORNATA_TEMPO_PIENO, controllaParametri, minutiPartTime, parametriDelGiorno, type ConducenteNcc, type ParametriNcc } from "./regole";

export class RifiutoNcc extends Error {
  constructor(public status: number, messaggio: string) { super(messaggio); }
}

const righe = (r: any): any[] => r?.rows ?? r ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const idValido = (id: unknown): id is string => typeof id === "string" && UUID.test(id);
export const meseValido = (m: unknown): m is string => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const giornoISO = (d: unknown): string => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const codice = (e: any) => String(e?.code ?? e?.cause?.code ?? "");
const vincolo = (e: any) => String(e?.constraint ?? e?.cause?.constraint ?? "");
/** «AAAA-MM-GG» di un giorno che esiste (niente 30 febbraio). */
const dataVera = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "una data AAAA-MM-GG")
  .refine(d => { const t = Date.parse(`${d}T00:00:00Z`); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d; }, "una data che esiste");

const SENZA_CONTROLLO = /^[^\u0000-\u001f\u007f]*$/;
const testo = (max: number, min = 1) => z.string().transform(s => s.replace(/\s+/g, " ").trim()).pipe(
  z.string().min(min, "non può essere vuoto").max(max, `al più ${max} caratteri`).regex(SENZA_CONTROLLO, "senza caratteri di controllo"));
const minuti = z.number().int().min(0).max(1440);
const ora = z.number().int().min(0).max(1439);
const euro = z.number().min(0).max(100_000).transform(x => Math.round(x * 100) / 100);

/** Un messaggio solo, per campo, da un errore di zod. */
export function erroriNcc(e: z.ZodError): string {
  const estranei = e.issues.filter(i => i.code === "unrecognized_keys").flatMap((i: any) => (i.keys as string[]).map(k => String(k).slice(0, 40)));
  if (estranei.length) return `Campo non previsto: ${estranei.slice(0, 5).join(", ")}`;
  const visti = new Set<string>();
  return e.issues.filter(i => { const c = i.path.join("."); if (visti.has(c)) return false; visti.add(c); return true; })
    .slice(0, 6).map(i => `${i.path.join(".") || "richiesta"}: ${i.message}`).join("; ");
}

/* ── Tariffe e regole ─────────────────────────────────────────────────────── */

const Fascia = z.object({ finoOre: z.number().positive().max(48).nullable(), euro: z.number().min(0).max(10_000) }).strict();
export const DatiParametri = z.object({
  validoDal: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "una data AAAA-MM-GG"),
  tariffaOraria: z.number(), maggiorazioneFestivo: z.number(), maggiorazioneNotturno: z.number(),
  maggiorazioneSupplementare: z.number(), inoperosoInProvincia: z.number(), inoperosoFuoriProvincia: z.number(),
  provinciaSede: z.string().max(2), notturnoDalle: z.number().int(), notturnoAlle: z.number().int(),
  patrono: z.array(z.string().max(5)).max(3), trasferta: z.number(), indennitaNoleggio: z.array(Fascia).min(1).max(10),
  pastoMassimo: z.number(), minutiPerPasto: z.number().int(),
  giornataViaggio: z.object({
    minutiConvenzionali: z.number().int(), quoteOrarie: z.number(), maggiorazioneQuote: z.number(), indennitaNoleggio: z.number(),
  }).strict(),
}).strict();

export async function leggiParametri(): Promise<ParametriNcc[]> {
  return righe(await db.execute(sql`SELECT valido_dal, dati FROM ncc_parametri ORDER BY valido_dal`))
    .map(r => ({ ...(r.dati as ParametriNcc), validoDal: giornoISO(r.valido_dal) }));
}

/** Salva un insieme di tariffe e regole (nuovo o sostituito), dopo i controlli del motore. */
export async function salvaParametri(dati: unknown): Promise<ParametriNcc> {
  const p = DatiParametri.safeParse(dati);
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  const problemi = controllaParametri(p.data as ParametriNcc);
  if (problemi.length) throw new RifiutoNcc(400, problemi.slice(0, 6).join("; "));
  const { validoDal, ...resto } = p.data;
  await db.execute(sql`
    INSERT INTO ncc_parametri (valido_dal, dati) VALUES (${validoDal}::date, ${JSON.stringify(resto)}::jsonb)
    ON CONFLICT (valido_dal) DO UPDATE SET dati = EXCLUDED.dati, aggiornato_il = now()`);
  return p.data as ParametriNcc;
}

export async function cancellaParametri(validoDal: string): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(validoDal)) throw new RifiutoNcc(404, "Tariffe non trovate");
  const r = righe(await db.execute(sql`DELETE FROM ncc_parametri WHERE valido_dal = ${validoDal}::date RETURNING valido_dal`));
  if (!r.length) throw new RifiutoNcc(404, "Tariffe non trovate");
}

/* ── Residenze di servizio ────────────────────────────────────────────────── */

export interface ResidenzaArchivio {
  id: string;
  nome: string;
  comune: string;
  /** sigla: decide «in provincia» per l'inoperoso dei suoi conducenti */
  provincia: string;
  /** la sede dell'azienda: chi ha un'altra residenza ha la trasferta */
  sede: boolean;
  /** quanti conducenti l'hanno */
  conducenti: number;
}

const residenzaDa = (r: any): ResidenzaArchivio => ({
  id: String(r.id), nome: String(r.nome), comune: String(r.comune), provincia: String(r.provincia),
  sede: r.sede === true, conducenti: Number(r.conducenti ?? 0),
});

export async function leggiResidenze(): Promise<ResidenzaArchivio[]> {
  return righe(await db.execute(sql`
    SELECT r.*, (SELECT count(*) FROM ncc_conducenti c WHERE c.residenza_id = r.id)::int AS conducenti
      FROM ncc_residenze r ORDER BY r.sede DESC, r.nome`)).map(residenzaDa);
}

export const DatiResidenza = z.object({
  nome: testo(80),
  comune: testo(120),
  provincia: z.string().regex(/^[A-Z]{2}$/, "la sigla di due lettere maiuscole"),
  sede: z.boolean().default(false),
}).strict();
export type DatiResidenza = z.infer<typeof DatiResidenza>;

/**
 * La colonna di prima della 0070 (residenza_fuori_sede, che legge ancora il
 * codice in esercizio durante un rilascio) allineata alla residenza scelta.
 */
async function allineaTrasferta(q: Esegui): Promise<void> {
  await q.execute(sql`
    UPDATE ncc_conducenti c SET residenza_fuori_sede = NOT r.sede, aggiornato_il = now()
      FROM ncc_residenze r WHERE r.id = c.residenza_id AND c.residenza_fuori_sede = r.sede`);
}

/**
 * Una residenza nuova (`id` null) o cambiata. Una sola è la sede: sceglierne
 * una la toglie all'altra, e la trasferta dei conducenti segue.
 */
export async function salvaResidenza(id: string | null, d: DatiResidenza): Promise<ResidenzaArchivio> {
  try {
    return await db.transaction(async (tx) => {
      /* due «questa è la sede» insieme: uno dopo l'altro, non un errore dell'indice */
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('ncc-residenze'))`);
      if (d.sede) {
        await tx.execute(sql`UPDATE ncc_residenze SET sede = false, aggiornato_il = now() WHERE sede AND id IS DISTINCT FROM ${id}::uuid`);
      }
      const r = righe(id
        ? await tx.execute(sql`
            UPDATE ncc_residenze SET nome = ${d.nome}, comune = ${d.comune}, provincia = ${d.provincia}, sede = ${d.sede}, aggiornato_il = now()
             WHERE id = ${id}::uuid RETURNING id`)
        : await tx.execute(sql`
            INSERT INTO ncc_residenze (nome, comune, provincia, sede) VALUES (${d.nome}, ${d.comune}, ${d.provincia}, ${d.sede}) RETURNING id`));
      if (!r.length) throw new RifiutoNcc(404, "Residenza non trovata");
      await allineaTrasferta(tx);
      return residenzaDa(righe(await tx.execute(sql`
        SELECT r.*, (SELECT count(*) FROM ncc_conducenti c WHERE c.residenza_id = r.id)::int AS conducenti
          FROM ncc_residenze r WHERE r.id = ${r[0].id}::uuid`))[0]);
    });
  } catch (e) {
    if (codice(e) === "23505") throw new RifiutoNcc(409, "C'è già una residenza con questo nome");
    throw e;
  }
}

export async function cancellaResidenza(id: string): Promise<void> {
  try {
    const r = righe(await db.execute(sql`DELETE FROM ncc_residenze WHERE id = ${id}::uuid RETURNING id`));
    if (!r.length) throw new RifiutoNcc(404, "Residenza non trovata");
  } catch (e) {
    if (codice(e) === "23503") throw new RifiutoNcc(409, "Ci sono conducenti con questa residenza: prima scegli per loro un'altra residenza");
    throw e;
  }
}

/* ── Conducenti ───────────────────────────────────────────────────────────── */

export interface ConducenteArchivio extends ConducenteNcc {
  /** «Cognome Nome»: come lo mostrano le pagine; la chiave dell'import viene da qui */
  nome: string;
  cognome: string;
  nomeProprio: string;
  chiave: string;
  driverId: string | null;
  attivo: boolean;
  servizi: number;
  residenzaId: string | null;
  /** il nome della residenza di servizio */
  residenza: string | null;
}

/** Cognome e nome da un nome intero «Cognome Nome»: l'ultima parola è il nome (come la migrazione 0070). */
export function dividiNome(nome: string): { cognome: string; nomeProprio: string } {
  const t = nome.replace(/\s+/g, " ").trim();
  const i = t.lastIndexOf(" ");
  return i > 0 ? { cognome: t.slice(0, i), nomeProprio: t.slice(i + 1) } : { cognome: t, nomeProprio: "" };
}

function nomeIntero(cognome: string, nomeProprio: string): string {
  const nome = `${cognome} ${nomeProprio}`.trim();
  if (nome.length > 120) throw new RifiutoNcc(400, "cognome e nome: al più 120 caratteri insieme");
  return nome;
}

const conducenteDa = (r: any): ConducenteArchivio => {
  const pct = r.percentuale_part_time !== null && r.percentuale_part_time !== undefined
    ? Number(r.percentuale_part_time)
    /* scritto dal codice di prima della 0070, durante un rilascio: dai minuti */
    : r.part_time === true && Number(r.minuti_giornalieri) > 0
      ? Math.min(99.99, Math.max(0.01, Math.round((Number(r.minuti_giornalieri) * 10_000) / GIORNATA_TEMPO_PIENO) / 100))
      : null;
  return {
    id: String(r.id), nome: String(r.nome),
    cognome: r.cognome === null || r.cognome === undefined ? String(r.nome) : String(r.cognome),
    nomeProprio: String(r.nome_proprio ?? ""),
    chiave: String(r.chiave), driverId: r.driver_id ? String(r.driver_id) : null,
    percentualePartTime: pct,
    residenzaId: r.residenza_id ? String(r.residenza_id) : null,
    residenza: r.residenza ? String(r.residenza) : null,
    provinciaResidenza: r.residenza_provincia ? String(r.residenza_provincia) : null,
    /* con la residenza scelta decide lei; senza, quello che diceva il contratto di prima */
    residenzaFuoriSede: r.residenza_id ? r.residenza_sede !== true : r.residenza_fuori_sede === true,
    attivo: r.attivo === true, servizi: Number(r.servizi ?? 0),
  };
};

const SELEZIONE_CONDUCENTI = sql`
  SELECT c.*, r.nome AS residenza, r.provincia AS residenza_provincia, r.sede AS residenza_sede,
         (SELECT count(*) FROM ncc_servizi s WHERE s.conducente_id = c.id)::int AS servizi
    FROM ncc_conducenti c LEFT JOIN ncc_residenze r ON r.id = c.residenza_id`;

export async function leggiConducenti(): Promise<ConducenteArchivio[]> {
  return righe(await db.execute(sql`${SELEZIONE_CONDUCENTI} ORDER BY c.nome`)).map(conducenteDa);
}

async function leggiConducente(id: string, q: Esegui): Promise<ConducenteArchivio> {
  const r = righe(await q.execute(sql`${SELEZIONE_CONDUCENTI} WHERE c.id = ${id}::uuid`))[0];
  if (!r) throw new RifiutoNcc(404, "Conducente non trovato");
  return conducenteDa(r);
}

/** I campi del contratto (part-time, residenza di servizio) li decide l'amministratore. */
export const CAMPI_CONTRATTO = ["percentualePartTime", "residenzaId"] as const;
export const DatiConducente = z.object({
  cognome: testo(120),
  nomeProprio: testo(120, 0),
  /** la percentuale del tempo pieno (6h40 al giorno); null = tempo pieno */
  percentualePartTime: z.number().min(0.01, "almeno 0,01").max(99.99, "meno di 100: il 100% è il tempo pieno")
    .transform(x => Math.round(x * 100) / 100).nullable(),
  residenzaId: z.string().regex(UUID, "un id").nullable(),
  attivo: z.boolean(),
  driverId: z.string().regex(UUID, "un id").nullable(),
}).partial().strict();
export type DatiConducente = z.infer<typeof DatiConducente>;

/** Le colonne di prima della 0070 (part_time, minuti_giornalieri) allineate alla percentuale. */
const partTimeDi = (pct: number | null) => sql`
  percentuale_part_time = ${pct}, part_time = ${pct !== null}, minuti_giornalieri = ${pct === null ? null : Math.max(1, minutiPartTime(pct))}`;
const residenzaDi = (id: string | null) => sql`
  residenza_id = ${id}::uuid,
  residenza_fuori_sede = coalesce((SELECT NOT sede FROM ncc_residenze WHERE id = ${id}::uuid), residenza_fuori_sede)`;

function rifiutoConducente(e: unknown): never {
  if (codice(e) === "23505") throw new RifiutoNcc(409, "C'è già un conducente con questo cognome e nome");
  if (codice(e) === "23503") {
    throw new RifiutoNcc(400, vincolo(e) === "ncc_conducenti_residenza" ? "La residenza di servizio non esiste" : "Il conducente dell'anagrafica non esiste");
  }
  throw e;
}

export async function creaConducente(dati: DatiConducente): Promise<ConducenteArchivio> {
  if (!dati.cognome) throw new RifiutoNcc(400, "cognome: non può essere vuoto");
  const proprio = dati.nomeProprio ?? "";
  const nome = nomeIntero(dati.cognome, proprio);
  try {
    return await db.transaction(async (tx) => {
      const r = righe(await tx.execute(sql`
        INSERT INTO ncc_conducenti (nome, chiave, cognome, nome_proprio, attivo, driver_id)
        VALUES (${nome}, ${chiave(nome)}, ${dati.cognome}, ${proprio}, ${dati.attivo ?? true}, ${dati.driverId ?? null}::uuid)
        RETURNING id`));
      const id = String(r[0].id);
      await tx.execute(sql`UPDATE ncc_conducenti SET ${partTimeDi(dati.percentualePartTime ?? null)}, ${residenzaDi(dati.residenzaId ?? null)}
                            WHERE id = ${id}::uuid`);
      return leggiConducente(id, tx);
    });
  } catch (e) { return rifiutoConducente(e); }
}

export async function modificaConducente(id: string, dati: DatiConducente): Promise<ConducenteArchivio> {
  if (!Object.values(dati).some(v => v !== undefined)) throw new RifiutoNcc(400, "Niente da cambiare");
  try {
    return await db.transaction(async (tx) => {
      const prima = righe(await tx.execute(sql`SELECT nome, cognome, nome_proprio FROM ncc_conducenti WHERE id = ${id}::uuid FOR UPDATE`))[0];
      if (!prima) throw new RifiutoNcc(404, "Conducente non trovato");
      const set = [];
      if (dati.cognome !== undefined || dati.nomeProprio !== undefined) {
        const cognome = dati.cognome ?? String(prima.cognome ?? prima.nome);
        const proprio = dati.nomeProprio ?? String(prima.nome_proprio ?? "");
        const nome = nomeIntero(cognome, proprio);
        set.push(sql`cognome = ${cognome}, nome_proprio = ${proprio}, nome = ${nome}, chiave = ${chiave(nome)}`);
      }
      if (dati.percentualePartTime !== undefined) set.push(partTimeDi(dati.percentualePartTime));
      if (dati.residenzaId !== undefined) set.push(residenzaDi(dati.residenzaId));
      if (dati.attivo !== undefined) set.push(sql`attivo = ${dati.attivo}`);
      if (dati.driverId !== undefined) set.push(sql`driver_id = ${dati.driverId}::uuid`);
      await tx.execute(sql`UPDATE ncc_conducenti SET ${sql.join(set, sql`, `)}, aggiornato_il = now() WHERE id = ${id}::uuid`);
      return leggiConducente(id, tx);
    });
  } catch (e) { return rifiutoConducente(e); }
}

/* ── Località ─────────────────────────────────────────────────────────────── */

export interface LocalitaArchivio { chiave: string; testo: string; comune: string; provincia: string; nota: string }

export async function leggiLocalita(): Promise<LocalitaArchivio[]> {
  return righe(await db.execute(sql`SELECT chiave, testo, comune, provincia, nota FROM ncc_localita ORDER BY testo`))
    .map(r => ({ chiave: String(r.chiave), testo: String(r.testo), comune: String(r.comune), provincia: String(r.provincia), nota: String(r.nota ?? "") }));
}

export const DatiLocalita = z.object({
  testo: testo(200), comune: testo(120), provincia: z.string().regex(/^[A-Z]{2}$/, "la sigla di due lettere maiuscole"), nota: testo(200, 0).default(""),
}).strict();

export async function salvaLocalita(d: z.infer<typeof DatiLocalita>): Promise<LocalitaArchivio> {
  const k = chiave(d.testo);
  if (!k) throw new RifiutoNcc(400, "testo: non può essere vuoto");
  await db.execute(sql`
    INSERT INTO ncc_localita (chiave, testo, comune, provincia, nota) VALUES (${k}, ${d.testo}, ${d.comune}, ${d.provincia}, ${d.nota})
    ON CONFLICT (chiave) DO UPDATE SET testo = EXCLUDED.testo, comune = EXCLUDED.comune, provincia = EXCLUDED.provincia,
      nota = EXCLUDED.nota, aggiornato_il = now()`);
  return { chiave: k, ...d };
}

export async function cancellaLocalita(k: string): Promise<void> {
  const r = righe(await db.execute(sql`DELETE FROM ncc_localita WHERE chiave = ${k} RETURNING chiave`));
  if (!r.length) throw new RifiutoNcc(404, "Località non trovata");
}

const mappaLocalita = (l: LocalitaArchivio[]) =>
  localitaDa(l.map(x => [x.testo, { comune: x.comune, provincia: x.provincia, ...(x.nota ? { nota: x.nota } : {}) } as Luogo] as const));

/* ── Servizi ──────────────────────────────────────────────────────────────── */

export const DatiServizio = z.object({
  data: dataVera,
  conducenteId: z.string().regex(UUID, "un id"),
  destinazione: testo(200, 0).default(""),
  inizio: ora.nullable().default(null),
  fine: ora.nullable().default(null),
  preTurno: minuti.default(0), guida: minuti.default(0), altreMansioni: minuti.default(0), postTurno: minuti.default(0),
  pasti: z.number().int().min(0).max(5).default(0),
  pastoRicevuta: euro.nullable().default(null),
  speseConRicevuta: euro.default(0),
  speseSenzaRicevuta: euro.default(0),
  giornataViaggio: z.boolean().default(false),
  aziendaFatturatrice: testo(120, 0).nullable().default(null),
  nota: testo(500, 0).default(""),
  /** il consuntivo di questo incarico del calendario; vale alla creazione (in una modifica può solo restare quello) */
  incaricoId: z.string().regex(UUID, "un id").nullable().optional(),
}).strict().refine(s => s.giornataViaggio || (s.inizio !== null && s.fine !== null),
  { message: "servono inizio e fine (o «giornata di viaggio»)", path: ["inizio"] });
export type DatiServizio = z.infer<typeof DatiServizio>;

export interface ServizioArchivio extends Omit<DatiServizio, "conducenteId" | "incaricoId"> {
  id: string;
  conducenteId: string;
  conducente: string;
  /** il viaggio di più giorni di cui è una giornata; null = servizio singolo */
  viaggioId: string | null;
  /** l'incarico del calendario di cui è il consuntivo; null = scritto a mano o importato */
  incaricoId: string | null;
  origine: "manuale" | "import";
  origineRif: string | null;
  costoFoglio: number | null;
  verificato: boolean;
}

const servizioDa = (r: any): ServizioArchivio => ({
  id: String(r.id), data: giornoISO(r.data), conducenteId: String(r.conducente_id), conducente: String(r.conducente ?? ""),
  destinazione: String(r.destinazione ?? ""),
  inizio: r.inizio === null ? null : Number(r.inizio), fine: r.fine === null ? null : Number(r.fine),
  preTurno: Number(r.pre_turno), guida: Number(r.guida), altreMansioni: Number(r.altre_mansioni), postTurno: Number(r.post_turno),
  pasti: Number(r.pasti), pastoRicevuta: r.pasto_ricevuta === null ? null : Number(r.pasto_ricevuta),
  speseConRicevuta: Number(r.spese_con_ricevuta), speseSenzaRicevuta: Number(r.spese_senza_ricevuta),
  giornataViaggio: r.giornata_viaggio === true, aziendaFatturatrice: r.azienda_fatturatrice ?? null, nota: String(r.nota ?? ""),
  origine: r.origine === "import" ? "import" : "manuale", origineRif: r.origine_rif ?? null,
  costoFoglio: r.costo_foglio === null ? null : Number(r.costo_foglio), verificato: r.verificato_il !== null,
  viaggioId: r.viaggio_id ? String(r.viaggio_id) : null,
  incaricoId: r.incarico_id ? String(r.incarico_id) : null,
});

type Esegui = { execute: typeof db.execute };

async function meseChiuso(mese: string, q: Esegui = db): Promise<boolean> {
  return righe(await q.execute(sql`SELECT 1 FROM ncc_mesi WHERE mese = ${mese}`)).length > 0;
}

/**
 * Le scritture di un mese e la sua chiusura si mettono in fila con un lock
 * di transazione per mese: senza, un servizio scritto mentre l'amministratore
 * chiude il mese resterebbe fuori dai costi congelati.
 */
export async function conMesiAperti<T>(mesi: string[], fn: (tx: Esegui) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    for (const m of [...new Set(mesi)].sort()) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ncc-mese:${m}`}))`);
      if (await meseChiuso(m, tx)) throw new RifiutoNcc(409, `Il mese ${m} è chiuso: per cambiarlo l'amministratore lo riapre`);
    }
    return fn(tx);
  });
}

interface Prima {
  data: string; viaggioId: string | null; conducenteId: string; destinazione: string; aziendaFatturatrice: string | null;
  incaricoId: string | null;
}

async function primaDel(id: string): Promise<Prima> {
  const r = righe(await db.execute(sql`
    SELECT data, viaggio_id, conducente_id, destinazione, azienda_fatturatrice, incarico_id FROM ncc_servizi WHERE id = ${id}::uuid`))[0];
  if (!r) throw new RifiutoNcc(404, "Servizio non trovato");
  return {
    data: giornoISO(r.data), viaggioId: r.viaggio_id ? String(r.viaggio_id) : null, conducenteId: String(r.conducente_id),
    destinazione: String(r.destinazione ?? ""), aziendaFatturatrice: r.azienda_fatturatrice ?? null,
    incaricoId: r.incarico_id ? String(r.incarico_id) : null,
  };
}

/* ── Il consuntivo di un incarico del calendario ──────────────────────────── */

const CONDUCENTE_DELL_INCARICO =
  "Il conducente del consuntivo è quello dell'incarico: se è cambiato, togli il consuntivo, fai correggere l'incarico a Operations e rifallo";

/**
 * Prima di scrivere il consuntivo di un incarico: la prenotazione esiste e non
 * è annullata, il conducente è quello dell'incarico, l'incarico non ha già un
 * consuntivo. Mette sotto lucchetto la prenotazione e poi l'incarico, nello
 * stesso ordine delle scritture del calendario (prenotazioni.ts): l'annullo
 * della prenotazione e il cambio di conducente aspettano e poi vedono il
 * consuntivo.
 */
async function incaricoDaConsuntivare(tx: Esegui, incaricoId: string, conducenteId: string): Promise<void> {
  const p = righe(await tx.execute(sql`
    SELECT annullata_il FROM ncc_prenotazioni
     WHERE id = (SELECT prenotazione_id FROM ncc_incarichi WHERE id = ${incaricoId}::uuid) FOR UPDATE`));
  if (!p.length) throw new RifiutoNcc(404, "Incarico non trovato: ricarica il calendario");
  if (p[0].annullata_il) throw new RifiutoNcc(409, "Il servizio è annullato: non ha consuntivo");
  const i = righe(await tx.execute(sql`SELECT conducente_id FROM ncc_incarichi WHERE id = ${incaricoId}::uuid FOR UPDATE`));
  if (!i.length) throw new RifiutoNcc(404, "Incarico non trovato: ricarica il calendario");
  if (String(i[0].conducente_id) !== conducenteId) throw new RifiutoNcc(409, CONDUCENTE_DELL_INCARICO);
  const gia = righe(await tx.execute(sql`SELECT 1 FROM ncc_servizi WHERE incarico_id = ${incaricoId}::uuid LIMIT 1`));
  if (gia.length) throw new RifiutoNcc(409, "L'incarico ha già il suo consuntivo: si corregge nel mese");
}
const dataDel = async (id: string) => (await primaDel(id)).data;

export async function creaServizio(d: DatiServizio): Promise<ServizioArchivio> {
  const incarico = d.incaricoId ?? null;
  try {
    return await conMesiAperti([d.data.slice(0, 7)], async (tx) => {
      if (incarico) await incaricoDaConsuntivare(tx, incarico, d.conducenteId);
      return servizioDa(righe(await tx.execute(sql`
        INSERT INTO ncc_servizi (data, conducente_id, destinazione, inizio, fine, pre_turno, guida, altre_mansioni, post_turno,
          pasti, pasto_ricevuta, spese_con_ricevuta, spese_senza_ricevuta, giornata_viaggio, azienda_fatturatrice, nota, incarico_id)
        VALUES (${d.data}::date, ${d.conducenteId}::uuid, ${d.destinazione}, ${d.inizio}, ${d.fine}, ${d.preTurno}, ${d.guida},
          ${d.altreMansioni}, ${d.postTurno}, ${d.pasti}, ${d.pastoRicevuta}, ${d.speseConRicevuta}, ${d.speseSenzaRicevuta},
          ${d.giornataViaggio}, ${d.aziendaFatturatrice}, ${d.nota}, ${incarico}::uuid)
        RETURNING *, (SELECT nome FROM ncc_conducenti WHERE id = ${d.conducenteId}::uuid) AS conducente`))[0]);
    });
  } catch (e: any) {
    if (codice(e) === "23503") throw new RifiutoNcc(400, "Il conducente non esiste");
    throw e;
  }
}

/** Un servizio resta dell'incarico di cui è il consuntivo: niente cambi di incarico né di conducente. */
function restaDellIncarico(p: Prima, incaricoChiesto: string | null | undefined, conducenteId: string): void {
  if (incaricoChiesto !== undefined && (incaricoChiesto ?? null) !== p.incaricoId) {
    throw new RifiutoNcc(409, p.incaricoId
      ? "Il servizio è il consuntivo di un incarico e resta suo: per un altro, toglilo e scrivi quello nuovo"
      : "Un servizio già scritto non diventa il consuntivo di un incarico: toglilo e scrivi il consuntivo dal calendario");
  }
  if (p.incaricoId && conducenteId !== p.conducenteId) throw new RifiutoNcc(409, CONDUCENTE_DELL_INCARICO);
}

export async function modificaServizio(id: string, d: DatiServizio): Promise<ServizioArchivio> {
  const p = await primaDel(id);
  restaDellIncarico(p, d.incaricoId, d.conducenteId);
  if (p.viaggioId) return modificaGiornoDiViaggio(id, p, d);
  const prima = p.data;
  try {
    return await conMesiAperti([prima.slice(0, 7), d.data.slice(0, 7)], async (tx) => {
      const r = righe(await tx.execute(sql`
        UPDATE ncc_servizi SET data = ${d.data}::date, conducente_id = ${d.conducenteId}::uuid, destinazione = ${d.destinazione},
          inizio = ${d.inizio}, fine = ${d.fine}, pre_turno = ${d.preTurno}, guida = ${d.guida}, altre_mansioni = ${d.altreMansioni},
          post_turno = ${d.postTurno}, pasti = ${d.pasti}, pasto_ricevuta = ${d.pastoRicevuta}, spese_con_ricevuta = ${d.speseConRicevuta},
          spese_senza_ricevuta = ${d.speseSenzaRicevuta}, giornata_viaggio = ${d.giornataViaggio},
          azienda_fatturatrice = ${d.aziendaFatturatrice}, nota = ${d.nota}, verificato_il = NULL, aggiornato_il = now()
        WHERE id = ${id}::uuid AND data = ${prima}::date AND incarico_id IS NOT DISTINCT FROM ${p.incaricoId}::uuid
        RETURNING *, (SELECT nome FROM ncc_conducenti WHERE id = ${d.conducenteId}::uuid) AS conducente`));
      /* spostato di mese da qualcun altro nel frattempo: si riprova */
      if (!r.length) throw new RifiutoNcc(409, "Il servizio è cambiato nel frattempo: ricarica e riprova");
      return servizioDa(r[0]);
    });
  } catch (e: any) {
    if (codice(e) === "23503") throw new RifiutoNcc(400, "Il conducente non esiste");
    throw e;
  }
}

export async function cancellaServizio(id: string): Promise<void> {
  const p = await primaDel(id);
  if (p.viaggioId) throw new RifiutoNcc(409, "È un giorno di un viaggio: cancella il viaggio intero, o cambia le sue date");
  const prima = p.data;
  await conMesiAperti([prima.slice(0, 7)], async (tx) => {
    const r = righe(await tx.execute(sql`DELETE FROM ncc_servizi WHERE id = ${id}::uuid AND data = ${prima}::date RETURNING id`));
    if (!r.length) throw new RifiutoNcc(409, "Il servizio è cambiato nel frattempo: ricarica e riprova");
  });
}

/** Verificato (la colonna di controllo del foglio): una modifica successiva lo toglie. */
export async function verificaServizio(id: string, verificato: boolean): Promise<void> {
  const prima = await dataDel(id);
  await conMesiAperti([prima.slice(0, 7)], async (tx) => {
    const r = righe(await tx.execute(sql`
      UPDATE ncc_servizi SET verificato_il = ${verificato ? sql`now()` : sql`NULL`}, aggiornato_il = now()
       WHERE id = ${id}::uuid AND data = ${prima}::date RETURNING id`));
    if (!r.length) throw new RifiutoNcc(409, "Il servizio è cambiato nel frattempo: ricarica e riprova");
  });
}

/* ── Viaggi di più giorni ─────────────────────────────────────────────────── */

/** Al più un mese e qualche giorno: oltre è un errore di data, non un viaggio. */
export const GIORNI_MASSIMI_VIAGGIO = 31;

export const DatiViaggio = z.object({
  /** il giorno della partenza e quello del rientro: tutti e due giornate del viaggio */
  data: dataVera,
  fino: dataVera,
  conducenteId: z.string().regex(UUID, "un id"),
  destinazione: testo(200, 0).default(""),
  aziendaFatturatrice: testo(120, 0).nullable().default(null),
  /** la nota dei giorni nuovi; quella di ogni giorno si cambia nel giorno */
  nota: testo(500, 0).default(""),
  /** il consuntivo di questo incarico del calendario; vale alla creazione (in una modifica può solo restare quello) */
  incaricoId: z.string().regex(UUID, "un id").nullable().optional(),
}).strict().refine(v => v.fino > v.data, { message: "il rientro è dopo la partenza (un giorno solo è un servizio)", path: ["fino"] });
export type DatiViaggio = z.infer<typeof DatiViaggio>;

export interface ViaggioArchivio { id: string; dal: string; al: string; giorni: number }

/** I giorni da `dal` ad `al` compresi. */
export function giorniDelViaggio(dal: string, al: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${dal}T00:00:00Z`), fine = Date.parse(`${al}T00:00:00Z`); t <= fine && out.length <= GIORNI_MASSIMI_VIAGGIO; t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  if (out.length > GIORNI_MASSIMI_VIAGGIO) throw new RifiutoNcc(400, `fino: un viaggio dura al più ${GIORNI_MASSIMI_VIAGGIO} giorni`);
  return out;
}

/** I giorni del viaggio che mancano; tutti dello stesso incarico, se il viaggio è un consuntivo. */
const inserisciGiorni = (id: string, v: DatiViaggio, incaricoId: string | null) => sql`
  INSERT INTO ncc_servizi (data, conducente_id, destinazione, giornata_viaggio, azienda_fatturatrice, nota, viaggio_id, incarico_id)
  SELECT g::date, ${v.conducenteId}::uuid, ${v.destinazione}, true, ${v.aziendaFatturatrice}, ${v.nota}, ${id}::uuid, ${incaricoId}::uuid
    FROM generate_series(${v.data}::date, ${v.fino}::date, interval '1 day') g
   WHERE NOT EXISTS (SELECT 1 FROM ncc_servizi s WHERE s.viaggio_id = ${id}::uuid AND s.data = g::date)`;

/** Un viaggio nuovo: una giornata convenzionale per ogni giorno, la partenza e il rientro compresi. */
export async function creaViaggio(v: DatiViaggio): Promise<ViaggioArchivio> {
  const giorni = giorniDelViaggio(v.data, v.fino);
  const id = randomUUID();
  const incarico = v.incaricoId ?? null;
  try {
    await conMesiAperti(giorni.map(g => g.slice(0, 7)), async (tx) => {
      if (incarico) await incaricoDaConsuntivare(tx, incarico, v.conducenteId);
      await tx.execute(inserisciGiorni(id, v, incarico));
    });
  } catch (e) {
    if (codice(e) === "23503") throw new RifiutoNcc(400, "Il conducente non esiste");
    throw e;
  }
  return { id, dal: v.data, al: v.fino, giorni: giorni.length };
}

async function giorniInArchivio(id: string, q: Esegui = db): Promise<string[]> {
  return righe(await q.execute(sql`SELECT data FROM ncc_servizi WHERE viaggio_id = ${id}::uuid ORDER BY data`)).map(r => giornoISO(r.data));
}

/** Il conducente e l'incarico di un viaggio (sono di tutte le sue giornate). */
async function viaggioInArchivio(id: string, q: Esegui = db): Promise<{ conducenteId: string; incaricoId: string | null } | null> {
  const r = righe(await q.execute(sql`SELECT conducente_id, incarico_id FROM ncc_servizi WHERE viaggio_id = ${id}::uuid ORDER BY data LIMIT 1`))[0];
  return r ? { conducenteId: String(r.conducente_id), incaricoId: r.incarico_id ? String(r.incarico_id) : null } : null;
}

/**
 * Cambia date, conducente, destinazione o azienda del viaggio: i giorni che
 * restano tengono pasto, spese e nota; quelli fuori dalle date nuove si
 * cancellano; quelli che mancano si aggiungono. La verifica si toglie solo
 * dove cambia qualcosa. Tutti i mesi, di prima e di dopo, devono essere aperti.
 */
export async function modificaViaggio(id: string, v: DatiViaggio): Promise<ViaggioArchivio> {
  const prima = await giorniInArchivio(id);
  const com = await viaggioInArchivio(id);
  if (!prima.length || !com) throw new RifiutoNcc(404, "Viaggio non trovato");
  restaDellIncarico({ data: prima[0], viaggioId: id, conducenteId: com.conducenteId, destinazione: "", aziendaFatturatrice: null, incaricoId: com.incaricoId },
    v.incaricoId, v.conducenteId);
  const dopo = giorniDelViaggio(v.data, v.fino);
  try {
    await conMesiAperti([...prima, ...dopo].map(g => g.slice(0, 7)), async (tx) => {
      if ((await giorniInArchivio(id, tx)).join() !== prima.join()) {
        throw new RifiutoNcc(409, "Il viaggio è cambiato nel frattempo: ricarica e riprova");
      }
      await tx.execute(sql`DELETE FROM ncc_servizi WHERE viaggio_id = ${id}::uuid AND (data < ${v.data}::date OR data > ${v.fino}::date)`);
      await tx.execute(sql`
        UPDATE ncc_servizi SET conducente_id = ${v.conducenteId}::uuid, destinazione = ${v.destinazione},
               azienda_fatturatrice = ${v.aziendaFatturatrice}, aggiornato_il = now(),
               verificato_il = CASE WHEN (conducente_id, destinazione, azienda_fatturatrice)
                                         IS DISTINCT FROM (${v.conducenteId}::uuid, ${v.destinazione}::text, ${v.aziendaFatturatrice}::text)
                                    THEN NULL ELSE verificato_il END
         WHERE viaggio_id = ${id}::uuid`);
      await tx.execute(inserisciGiorni(id, v, com.incaricoId));
    });
  } catch (e) {
    if (codice(e) === "23503") throw new RifiutoNcc(400, "Il conducente non esiste");
    throw e;
  }
  return { id, dal: v.data, al: v.fino, giorni: dopo.length };
}

export async function cancellaViaggio(id: string): Promise<void> {
  const prima = await giorniInArchivio(id);
  if (!prima.length) throw new RifiutoNcc(404, "Viaggio non trovato");
  await conMesiAperti(prima.map(g => g.slice(0, 7)), async (tx) => {
    const r = righe(await tx.execute(sql`DELETE FROM ncc_servizi WHERE viaggio_id = ${id}::uuid RETURNING data`));
    if (r.length !== prima.length) throw new RifiutoNcc(409, "Il viaggio è cambiato nel frattempo: ricarica e riprova");
  });
}

/**
 * Un giorno di un viaggio: si cambiano pasto, spese e nota. Date, conducente,
 * destinazione e azienda sono del viaggio intero (modificaViaggio).
 */
async function modificaGiornoDiViaggio(id: string, p: Prima, d: DatiServizio): Promise<ServizioArchivio> {
  if (d.data !== p.data || d.conducenteId !== p.conducenteId || d.destinazione !== p.destinazione
      || (d.aziendaFatturatrice ?? null) !== p.aziendaFatturatrice || !d.giornataViaggio) {
    throw new RifiutoNcc(409, "È un giorno di un viaggio: date, conducente, destinazione e azienda si cambiano nel viaggio intero");
  }
  return conMesiAperti([p.data.slice(0, 7)], async (tx) => {
    const r = righe(await tx.execute(sql`
      UPDATE ncc_servizi SET pasti = ${d.pasti}, pasto_ricevuta = ${d.pastoRicevuta}, spese_con_ricevuta = ${d.speseConRicevuta},
             spese_senza_ricevuta = ${d.speseSenzaRicevuta}, nota = ${d.nota}, verificato_il = NULL, aggiornato_il = now()
       WHERE id = ${id}::uuid AND viaggio_id = ${p.viaggioId}::uuid AND data = ${p.data}::date
      RETURNING *, (SELECT nome FROM ncc_conducenti c WHERE c.id = ncc_servizi.conducente_id) AS conducente`));
    if (!r.length) throw new RifiutoNcc(409, "Il servizio è cambiato nel frattempo: ricarica e riprova");
    return servizioDa(r[0]);
  });
}

/* ── Il mese: servizi, costi, riepilogo per conducente ───────────────────── */

export interface RigaMese { servizio: ServizioArchivio; luogo: Riconoscimento; costo: CostoServizio }
export interface RiepilogoConducente {
  conducenteId: string;
  conducente: string;
  servizi: number;
  minutiLavoro: number;
  minutiNotturno: number;
  minutiFestivo: number;
  euro: Record<keyof CostoServizio["euro"], number>;
}
export interface Mese {
  mese: string;
  chiuso: boolean;
  /** i viaggi di più giorni che hanno giorni nel mese, con le loro date intere */
  viaggi: ViaggioArchivio[];
  /** insiemi di tariffe che il mese usa; vuoto = nessuna tariffa, costi a zero */
  parametri: string[];
  righe: RigaMese[];
  riepilogo: RiepilogoConducente[];
  totale: number;
}

/** I costi dei servizi dati, con tariffe, contratti e località in archivio. */
export async function costiDi(servizi: ServizioArchivio[]): Promise<RigaMese[]> {
  const [parametri, conducenti, localita] = await Promise.all([leggiParametri(), leggiConducenti(), leggiLocalita()]);
  const loc = mappaLocalita(localita);
  const contratti = new Map<string, ConducenteNcc>(conducenti.map(c => [c.id, c]));
  /* una destinazione multipla si riconosce rispetto alla provincia del conducente, come il calcolo */
  const luoghi = servizi.map(s => {
    const p = parametriDelGiorno(parametri, s.data);
    return riconosciDestinazione(s.destinazione, p ? provinciaDiRiferimento(contratti.get(s.conducenteId), p) : "", loc);
  });
  const perCalcolo: ServizioNcc[] = servizi.map((s, i) => ({
    id: s.id, data: s.data, conducenteId: s.conducenteId, provinciaDestinazione: luoghi[i].provincia,
    inizio: s.inizio ?? 0, fine: s.fine ?? 0, preTurno: s.preTurno, guida: s.guida, altreMansioni: s.altreMansioni, postTurno: s.postTurno,
    pasti: s.pasti, pastoRicevuta: s.pastoRicevuta, speseConRicevuta: s.speseConRicevuta, giornataViaggio: s.giornataViaggio,
  }));
  const costi = calcolaServizi(perCalcolo, contratti, parametri);
  return servizi.map((s, i) => ({ servizio: s, luogo: luoghi[i], costo: costi[i] }));
}

/**
 * I servizi del mese coi loro costi: congelati alla chiusura se il mese è
 * chiuso, altrimenti calcolati ora su tutto il mese (le ore supplementari di
 * un part-time dipendono da tutti i servizi della sua giornata).
 */
async function righeDelMese(mese: string): Promise<{ servizi: ServizioArchivio[]; righe: RigaMese[]; chiuso: boolean }> {
  const servizi = righe(await db.execute(sql`
    SELECT s.*, c.nome AS conducente FROM ncc_servizi s JOIN ncc_conducenti c ON c.id = s.conducente_id
     WHERE s.data >= ${`${mese}-01`}::date AND s.data < (${`${mese}-01`}::date + interval '1 month')
     ORDER BY s.data, s.inizio NULLS LAST, c.nome`)).map(servizioDa);
  const chiusura = righe(await db.execute(sql`SELECT costi FROM ncc_mesi WHERE mese = ${mese}`))[0];
  if (!chiusura) return { servizi, righe: await costiDi(servizi), chiuso: false };
  /* mese chiuso: i costi congelati alla chiusura, non quelli di oggi */
  const congelati = new Map<string, { costo: CostoServizio; luogo: Riconoscimento }>(
    (chiusura.costi as any[]).map(x => [String(x.costo.servizioId), x]));
  return {
    servizi, chiuso: true,
    righe: servizi.map(s => {
      const c = congelati.get(s.id);
      return c ? { servizio: s, luogo: c.luogo, costo: c.costo } : null;
    }).filter((x): x is RigaMese => x !== null),
  };
}

/**
 * Il costo dei servizi dati (per id), come lo mostra il loro mese: lo stesso
 * numero del consuntivo, congelato se il mese è chiuso. Un id che non c'è
 * più manca dalla mappa.
 */
export async function costiDeiServizi(perMese: ReadonlyMap<string, readonly string[]>): Promise<Map<string, CostoServizio>> {
  const out = new Map<string, CostoServizio>();
  for (const [mese, ids] of perMese) {
    if (!meseValido(mese)) continue;
    const voluti = new Set(ids);
    for (const r of (await righeDelMese(mese)).righe) if (voluti.has(r.servizio.id)) out.set(r.servizio.id, r.costo);
  }
  return out;
}

export async function leggiMese(mese: string): Promise<Mese> {
  const { servizi, righe: righeMese, chiuso } = await righeDelMese(mese);
  const perConducente = new Map<string, RiepilogoConducente>();
  for (const r of righeMese) {
    const k = r.servizio.conducenteId;
    const x = perConducente.get(k) ?? {
      conducenteId: k, conducente: r.servizio.conducente, servizi: 0, minutiLavoro: 0, minutiNotturno: 0, minutiFestivo: 0,
      euro: { ordinario: 0, maggiorazioni: 0, supplementari: 0, quoteViaggio: 0, indennitaNoleggio: 0, trasferta: 0, pasto: 0, spese: 0, totale: 0 },
    };
    x.servizi++;
    x.minutiLavoro += r.costo.minuti.lavoro;
    x.minutiNotturno += r.costo.minuti.notturno + r.costo.minuti.festivoNotturno;
    x.minutiFestivo += r.costo.minuti.festivo + r.costo.minuti.festivoNotturno;
    for (const v of Object.keys(x.euro) as (keyof RiepilogoConducente["euro"])[]) x.euro[v] = Math.round((x.euro[v] + r.costo.euro[v]) * 100) / 100;
    perConducente.set(k, x);
  }
  const riepilogo = [...perConducente.values()].sort((a, b) => a.conducente.localeCompare(b.conducente, "it"));
  const idViaggi = [...new Set(servizi.map(s => s.viaggioId).filter((x): x is string => !!x))];
  const viaggi = idViaggi.length ? righe(await db.execute(sql`
    SELECT viaggio_id, min(data) AS dal, max(data) AS al, count(*)::int AS giorni FROM ncc_servizi
     WHERE viaggio_id = ANY (${`{${idViaggi.join(",")}}`}::uuid[]) GROUP BY viaggio_id`))
    .map(r => ({ id: String(r.viaggio_id), dal: giornoISO(r.dal), al: giornoISO(r.al), giorni: Number(r.giorni) })) : [];
  return {
    mese, chiuso, viaggi,
    parametri: [...new Set(righeMese.map(r => r.costo.parametriDal).filter((x): x is string => !!x))].sort(),
    righe: righeMese, riepilogo,
    totale: Math.round(riepilogo.reduce((t, r) => t + r.euro.totale, 0) * 100) / 100,
  };
}

/** Chiude il mese: i costi di oggi si congelano. */
export async function chiudiMese(mese: string): Promise<{ servizi: number; totale: number }> {
  /* conMesiAperti rifiuta un mese già chiuso e, col lock, tiene fuori le
   * scritture dello stesso mese fino alla fine */
  return conMesiAperti([mese], async (tx) => {
    const m = await leggiMese(mese);
    const senzaTariffa = m.righe.filter(r => r.costo.parametriDal === null).length;
    if (senzaTariffa) throw new RifiutoNcc(409, `${senzaTariffa} servizi del mese non hanno tariffe in vigore: il mese non si chiude`);
    const costi = m.righe.map(r => ({ costo: r.costo, luogo: r.luogo }));
    await tx.execute(sql`INSERT INTO ncc_mesi (mese, costi) VALUES (${mese}, ${JSON.stringify(costi)}::jsonb)`);
    return { servizi: m.righe.length, totale: m.totale };
  });
}

export async function riapriMese(mese: string): Promise<void> {
  const r = righe(await db.execute(sql`DELETE FROM ncc_mesi WHERE mese = ${mese} RETURNING mese`));
  if (!r.length) throw new RifiutoNcc(404, `Il mese ${mese} non è chiuso`);
}

export async function mesiChiusi(): Promise<string[]> {
  return righe(await db.execute(sql`SELECT mese FROM ncc_mesi ORDER BY mese`)).map(r => String(r.mese));
}
