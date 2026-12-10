/**
 * Il connettore della bigliettazione (tappa 7.43, migrazione 0070).
 *
 * Un programma su un computer dell'azienda che vede il database della
 * bigliettazione (artifacts/transitintel/public/strumenti/
 * connettore-bigliettazione.ps1) chiede a Cerbero ogni pochi secondi se c'è
 * da leggere. Quando qualcuno preme «Aggiorna dalla bigliettazione» fa le
 * due letture della polimetrica, che sono scritte nel programma, e manda i
 * due file nello stesso formato del caricamento a mano
 * (lib/polimetrica-ufficiale.ts). Cerbero non gli manda mai istruzioni SQL:
 * la chiave del connettore permette solo di chiedere se c'è un lavoro e di
 * consegnarne il risultato.
 *
 * La chiave si vede una volta sola, quando si crea; nel database resta il
 * suo sha256. Una chiave nuova sostituisce la vecchia, e togliere il
 * connettore la spegne.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

/** La forma di una chiave: «cb_» e 32 byte casuali in base64url. */
export const FORMATO_CHIAVE = /^cb_[A-Za-z0-9_-]{43}$/;

/** Una chiave nuova e il suo sha256, l'unica cosa che si salva. */
export function chiaveNuova(): { chiave: string; hash: string } {
  const chiave = `cb_${randomBytes(32).toString("base64url")}`;
  return { chiave, hash: impronta(chiave) };
}

export const impronta = (chiave: string): string => createHash("sha256").update(chiave, "utf8").digest("hex");

/** La chiave presentata corrisponde all'impronta salvata? Confronto a tempo costante. */
export function chiaveGiusta(presentata: string, hashSalvato: string | null): boolean {
  if (!hashSalvato || !FORMATO_CHIAVE.test(presentata)) return false;
  const a = Buffer.from(impronta(presentata), "hex"), b = Buffer.from(hashSalvato, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Un testo che arriva dal connettore, pulito: niente caratteri di controllo, al più `max` caratteri; null se vuoto. */
export function testoPulito(v: unknown, max: number): string | null {
  const t = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim() : "";
  return t || null;
}

/** Dopo quanto un lavoro preso e mai consegnato torna a disposizione (il connettore si è fermato a metà). */
export const RIPRESA_DOPO_MINUTI = 10;
/** Entro quanto dall'ultimo contatto il connettore si dice collegato: chiede ogni 15 secondi. */
export const COLLEGATO_ENTRO_SECONDI = 120;

export interface StatoConnettore {
  creataIl: string; creataDa: string | null;
  vistoIl: string | null; vistoComputer: string | null; vistoVersione: string | null;
  /** si è fatto sentire da poco */
  collegato: boolean;
  richiesta: { id: string; il: string; da: string | null; presaIl: string | null } | null;
  esito: { esito: "ok" | "errore"; il: string; testo: string | null } | null;
}

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

/** Lo stato del connettore per il pannello; null se non c'è. */
export async function statoConnettore(): Promise<StatoConnettore | null> {
  const r = await db.execute<any>(sql`
    SELECT c.creata_il, coalesce(nullif(btrim(uc.full_name), ''), uc.email) AS creata_da,
           c.visto_il, c.visto_computer, c.visto_versione,
           c.visto_il > now() - make_interval(secs => ${COLLEGATO_ENTRO_SECONDI}) AS collegato,
           c.richiesta_id, c.richiesta_il, coalesce(nullif(btrim(ur.full_name), ''), ur.email) AS richiesta_da, c.presa_il,
           c.esito, c.esito_il, c.esito_testo
      FROM connettore_bigliettazione c
      LEFT JOIN users uc ON uc.id = c.creata_da
      LEFT JOIN users ur ON ur.id = c.richiesta_da`);
  const x = r.rows?.[0];
  if (!x) return null;
  return {
    creataIl: iso(x.creata_il)!, creataDa: x.creata_da ?? null,
    vistoIl: iso(x.visto_il), vistoComputer: x.visto_computer ?? null, vistoVersione: x.visto_versione ?? null,
    collegato: x.collegato === true,
    richiesta: x.richiesta_id ? { id: String(x.richiesta_id), il: iso(x.richiesta_il)!, da: x.richiesta_da ?? null, presaIl: iso(x.presa_il) } : null,
    esito: x.esito ? { esito: x.esito, il: iso(x.esito_il)!, testo: x.esito_testo ?? null } : null,
  };
}

/** Crea il connettore, o gli dà una chiave nuova: quella di prima smette di valere. L'esito dell'ultimo aggiornamento resta. */
export async function salvaChiave(hash: string, utenteId: string | null): Promise<void> {
  await db.execute(sql`
    INSERT INTO connettore_bigliettazione (unica, chiave_hash, creata_il, creata_da)
    VALUES (true, ${hash}, now(), ${utenteId}::uuid)
    ON CONFLICT (unica) DO UPDATE SET
      chiave_hash = EXCLUDED.chiave_hash, creata_il = EXCLUDED.creata_il, creata_da = EXCLUDED.creata_da,
      richiesta_id = NULL, richiesta_il = NULL, richiesta_da = NULL, presa_il = NULL,
      visto_il = NULL, visto_computer = NULL, visto_versione = NULL`);
}

/** Toglie il connettore: la sua chiave smette di valere. */
export async function togliConnettore(): Promise<boolean> {
  const r = await db.execute(sql`DELETE FROM connettore_bigliettazione`);
  return (r.rowCount ?? 0) > 0;
}

/** Chiede un aggiornamento; ne sostituisce uno ancora aperto. null: non c'è nessun connettore. */
export async function chiediAggiornamento(utenteId: string | null): Promise<string | null> {
  const r = await db.execute<{ richiesta_id: string }>(sql`
    UPDATE connettore_bigliettazione
       SET richiesta_id = gen_random_uuid(), richiesta_il = now(), richiesta_da = ${utenteId}::uuid, presa_il = NULL
     RETURNING richiesta_id`);
  return r.rows?.[0]?.richiesta_id ?? null;
}

/** L'impronta della chiave salvata; null se il connettore non c'è. */
export async function hashSalvato(): Promise<string | null> {
  const r = await db.execute<{ chiave_hash: string }>(sql`SELECT chiave_hash FROM connettore_bigliettazione`);
  return r.rows?.[0]?.chiave_hash ?? null;
}

/**
 * Il connettore si è fatto sentire: si annota al più una volta al minuto
 * (o quando cambiano computer o versione), e il registro non lo conta.
 */
export async function annotaContatto(computer: string | null, versione: string | null): Promise<void> {
  await db.execute(sql`
    UPDATE connettore_bigliettazione SET visto_il = now(), visto_computer = ${computer}, visto_versione = ${versione}
     WHERE visto_il IS NULL OR visto_il < now() - interval '1 minute'
        OR visto_computer IS DISTINCT FROM ${computer} OR visto_versione IS DISTINCT FROM ${versione}`);
}

/**
 * Il lavoro da fare, se c'è: l'aggiornamento chiesto e non ancora preso, o
 * preso da più di dieci minuti senza risultato. Prenderlo lo segna.
 */
export async function prendiLavoro(): Promise<string | null> {
  const r = await db.execute<{ richiesta_id: string }>(sql`
    UPDATE connettore_bigliettazione SET presa_il = now()
     WHERE richiesta_id IS NOT NULL
       AND (presa_il IS NULL OR presa_il < now() - make_interval(mins => ${RIPRESA_DOPO_MINUTI}))
     RETURNING richiesta_id`);
  return r.rows?.[0]?.richiesta_id ?? null;
}

/** Chi ha chiesto l'aggiornamento `id`, se è ancora quello aperto; undefined se non lo è più. */
export async function richiestaAperta(id: string): Promise<{ da: string | null } | undefined> {
  const r = await db.execute<{ richiesta_da: string | null }>(sql`
    SELECT richiesta_da FROM connettore_bigliettazione WHERE richiesta_id = ${id}::uuid`);
  const x = r.rows?.[0];
  return x ? { da: x.richiesta_da ?? null } : undefined;
}

/** Chiude l'aggiornamento `id` con il suo esito. false: non era più quello aperto. */
export async function chiudiRichiesta(id: string, esito: "ok" | "errore", testo: string | null): Promise<boolean> {
  const r = await db.execute(sql`
    UPDATE connettore_bigliettazione
       SET esito = ${esito}, esito_il = now(), esito_testo = ${testoPulito(testo, 1000)},
           richiesta_id = NULL, richiesta_il = NULL, richiesta_da = NULL, presa_il = NULL
     WHERE richiesta_id = ${id}::uuid`);
  return (r.rowCount ?? 0) > 0;
}
