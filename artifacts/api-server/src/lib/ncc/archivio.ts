/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — l'archivio: tariffe, conducenti, località, servizi, mesi chiusi
 * ───────────────────────────────────────────────────────────────────────────
 * Le tabelle sono della migrazione 0069. Il costo di un servizio non si
 * salva finché il mese è aperto: si calcola alla lettura con calcolo.ts e le
 * tariffe in vigore quel giorno, così una correzione di tariffe o contratti
 * vale subito. Alla chiusura del mese i costi si congelano in ncc_mesi e da
 * lì si leggono; un mese chiuso non accetta servizi nuovi né modifiche.
 *
 * I controlli di chi può fare cosa stanno nelle rotte (routes/ncc.ts); qui
 * le regole sui dati: validazione, mesi chiusi, conducenti in uso.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { z } from "zod";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { calcolaServizi, type CostoServizio, type ServizioNcc } from "./calcolo";
import { chiave, localitaDa, riconosciDestinazione, type Luogo, type Riconoscimento } from "./luoghi";
import { controllaParametri, parametriDelGiorno, type ConducenteNcc, type ParametriNcc } from "./regole";

export class RifiutoNcc extends Error {
  constructor(public status: number, messaggio: string) { super(messaggio); }
}

const righe = (r: any): any[] => r?.rows ?? r ?? [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const idValido = (id: unknown): id is string => typeof id === "string" && UUID.test(id);
export const meseValido = (m: unknown): m is string => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const giornoISO = (d: unknown): string => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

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

/* ── Conducenti ───────────────────────────────────────────────────────────── */

export interface ConducenteArchivio extends ConducenteNcc {
  nome: string;
  chiave: string;
  driverId: string | null;
  attivo: boolean;
  servizi: number;
}

const conducenteDa = (r: any): ConducenteArchivio => ({
  id: String(r.id), nome: String(r.nome), chiave: String(r.chiave), driverId: r.driver_id ? String(r.driver_id) : null,
  partTime: r.part_time === true, minutiGiornalieri: r.minuti_giornalieri === null ? null : Number(r.minuti_giornalieri),
  residenzaFuoriSede: r.residenza_fuori_sede === true, attivo: r.attivo === true, servizi: Number(r.servizi ?? 0),
});

export async function leggiConducenti(): Promise<ConducenteArchivio[]> {
  return righe(await db.execute(sql`
    SELECT c.*, (SELECT count(*) FROM ncc_servizi s WHERE s.conducente_id = c.id)::int AS servizi
      FROM ncc_conducenti c ORDER BY c.nome`)).map(conducenteDa);
}

/** I campi del contratto (part-time, ore, residenza) li decide l'amministratore. */
export const CAMPI_CONTRATTO = ["partTime", "minutiGiornalieri", "residenzaFuoriSede"] as const;
export const DatiConducente = z.object({
  nome: testo(120),
  partTime: z.boolean(),
  minutiGiornalieri: z.number().int().min(1).max(1440).nullable(),
  residenzaFuoriSede: z.boolean(),
  attivo: z.boolean(),
  driverId: z.string().regex(UUID, "un id").nullable(),
}).partial().strict();
export type DatiConducente = z.infer<typeof DatiConducente>;

export async function creaConducente(dati: DatiConducente): Promise<ConducenteArchivio> {
  if (!dati.nome) throw new RifiutoNcc(400, "nome: non può essere vuoto");
  const k = chiave(dati.nome);
  try {
    const r = righe(await db.execute(sql`
      INSERT INTO ncc_conducenti (nome, chiave, part_time, minuti_giornalieri, residenza_fuori_sede, attivo, driver_id)
      VALUES (${dati.nome}, ${k}, ${dati.partTime ?? false}, ${dati.minutiGiornalieri ?? null}, ${dati.residenzaFuoriSede ?? true},
              ${dati.attivo ?? true}, ${dati.driverId ?? null}::uuid)
      RETURNING *, 0 AS servizi`));
    return conducenteDa(r[0]);
  } catch (e: any) {
    if (String(e?.code ?? e?.cause?.code) === "23505") throw new RifiutoNcc(409, "C'è già un conducente con questo nome");
    if (String(e?.code ?? e?.cause?.code) === "23503") throw new RifiutoNcc(400, "Il conducente dell'anagrafica non esiste");
    throw e;
  }
}

export async function modificaConducente(id: string, dati: DatiConducente): Promise<ConducenteArchivio> {
  const set = [];
  if (dati.nome !== undefined) set.push(sql`nome = ${dati.nome}, chiave = ${chiave(dati.nome)}`);
  if (dati.partTime !== undefined) set.push(sql`part_time = ${dati.partTime}`);
  if (dati.minutiGiornalieri !== undefined) set.push(sql`minuti_giornalieri = ${dati.minutiGiornalieri}`);
  if (dati.residenzaFuoriSede !== undefined) set.push(sql`residenza_fuori_sede = ${dati.residenzaFuoriSede}`);
  if (dati.attivo !== undefined) set.push(sql`attivo = ${dati.attivo}`);
  if (dati.driverId !== undefined) set.push(sql`driver_id = ${dati.driverId}::uuid`);
  if (!set.length) throw new RifiutoNcc(400, "Niente da cambiare");
  try {
    const r = righe(await db.execute(sql`
      UPDATE ncc_conducenti SET ${sql.join(set, sql`, `)}, aggiornato_il = now() WHERE id = ${id}::uuid
      RETURNING *, (SELECT count(*) FROM ncc_servizi s WHERE s.conducente_id = ${id}::uuid)::int AS servizi`));
    if (!r.length) throw new RifiutoNcc(404, "Conducente non trovato");
    return conducenteDa(r[0]);
  } catch (e: any) {
    if (String(e?.code ?? e?.cause?.code) === "23505") throw new RifiutoNcc(409, "C'è già un conducente con questo nome");
    if (String(e?.code ?? e?.cause?.code) === "23503") throw new RifiutoNcc(400, "Il conducente dell'anagrafica non esiste");
    throw e;
  }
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
  data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "una data AAAA-MM-GG"),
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
}).strict().refine(s => s.giornataViaggio || (s.inizio !== null && s.fine !== null),
  { message: "servono inizio e fine (o «giornata di viaggio»)", path: ["inizio"] });
export type DatiServizio = z.infer<typeof DatiServizio>;

export interface ServizioArchivio extends Omit<DatiServizio, "conducenteId"> {
  id: string;
  conducenteId: string;
  conducente: string;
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

async function dataDel(id: string): Promise<string> {
  const prima = righe(await db.execute(sql`SELECT data FROM ncc_servizi WHERE id = ${id}::uuid`))[0];
  if (!prima) throw new RifiutoNcc(404, "Servizio non trovato");
  return giornoISO(prima.data);
}

const codice = (e: any) => String(e?.code ?? e?.cause?.code ?? "");

export async function creaServizio(d: DatiServizio): Promise<ServizioArchivio> {
  try {
    return await conMesiAperti([d.data.slice(0, 7)], async (tx) => servizioDa(righe(await tx.execute(sql`
      INSERT INTO ncc_servizi (data, conducente_id, destinazione, inizio, fine, pre_turno, guida, altre_mansioni, post_turno,
        pasti, pasto_ricevuta, spese_con_ricevuta, spese_senza_ricevuta, giornata_viaggio, azienda_fatturatrice, nota)
      VALUES (${d.data}::date, ${d.conducenteId}::uuid, ${d.destinazione}, ${d.inizio}, ${d.fine}, ${d.preTurno}, ${d.guida},
        ${d.altreMansioni}, ${d.postTurno}, ${d.pasti}, ${d.pastoRicevuta}, ${d.speseConRicevuta}, ${d.speseSenzaRicevuta},
        ${d.giornataViaggio}, ${d.aziendaFatturatrice}, ${d.nota})
      RETURNING *, (SELECT nome FROM ncc_conducenti WHERE id = ${d.conducenteId}::uuid) AS conducente`))[0]));
  } catch (e: any) {
    if (codice(e) === "23503") throw new RifiutoNcc(400, "Il conducente non esiste");
    throw e;
  }
}

export async function modificaServizio(id: string, d: DatiServizio): Promise<ServizioArchivio> {
  const prima = await dataDel(id);
  try {
    return await conMesiAperti([prima.slice(0, 7), d.data.slice(0, 7)], async (tx) => {
      const r = righe(await tx.execute(sql`
        UPDATE ncc_servizi SET data = ${d.data}::date, conducente_id = ${d.conducenteId}::uuid, destinazione = ${d.destinazione},
          inizio = ${d.inizio}, fine = ${d.fine}, pre_turno = ${d.preTurno}, guida = ${d.guida}, altre_mansioni = ${d.altreMansioni},
          post_turno = ${d.postTurno}, pasti = ${d.pasti}, pasto_ricevuta = ${d.pastoRicevuta}, spese_con_ricevuta = ${d.speseConRicevuta},
          spese_senza_ricevuta = ${d.speseSenzaRicevuta}, giornata_viaggio = ${d.giornataViaggio},
          azienda_fatturatrice = ${d.aziendaFatturatrice}, nota = ${d.nota}, verificato_il = NULL, aggiornato_il = now()
        WHERE id = ${id}::uuid AND data = ${prima}::date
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
  const prima = await dataDel(id);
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
  const luoghi = servizi.map(s => riconosciDestinazione(s.destinazione, parametriDelGiorno(parametri, s.data)?.provinciaSede ?? "", loc));
  const perCalcolo: ServizioNcc[] = servizi.map((s, i) => ({
    id: s.id, data: s.data, conducenteId: s.conducenteId, provinciaDestinazione: luoghi[i].provincia,
    inizio: s.inizio ?? 0, fine: s.fine ?? 0, preTurno: s.preTurno, guida: s.guida, altreMansioni: s.altreMansioni, postTurno: s.postTurno,
    pasti: s.pasti, pastoRicevuta: s.pastoRicevuta, speseConRicevuta: s.speseConRicevuta, giornataViaggio: s.giornataViaggio,
  }));
  const costi = calcolaServizi(perCalcolo, contratti, parametri);
  return servizi.map((s, i) => ({ servizio: s, luogo: luoghi[i], costo: costi[i] }));
}

export async function leggiMese(mese: string): Promise<Mese> {
  const servizi = righe(await db.execute(sql`
    SELECT s.*, c.nome AS conducente FROM ncc_servizi s JOIN ncc_conducenti c ON c.id = s.conducente_id
     WHERE s.data >= ${`${mese}-01`}::date AND s.data < (${`${mese}-01`}::date + interval '1 month')
     ORDER BY s.data, s.inizio NULLS LAST, c.nome`)).map(servizioDa);
  const chiusura = righe(await db.execute(sql`SELECT costi FROM ncc_mesi WHERE mese = ${mese}`))[0];
  let righeMese: RigaMese[];
  if (chiusura) {
    /* mese chiuso: i costi congelati alla chiusura, non quelli di oggi */
    const congelati = new Map<string, { costo: CostoServizio; luogo: Riconoscimento }>(
      (chiusura.costi as any[]).map(x => [String(x.costo.servizioId), x]));
    righeMese = servizi.map(s => {
      const c = congelati.get(s.id);
      return c ? { servizio: s, luogo: c.luogo, costo: c.costo } : null;
    }).filter((x): x is RigaMese => x !== null);
  } else {
    righeMese = await costiDi(servizi);
  }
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
  return {
    mese, chiuso: !!chiusura,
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
