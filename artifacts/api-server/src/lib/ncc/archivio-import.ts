/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — l'import dello storico dal foglio aziendale, in due passi
 * ───────────────────────────────────────────────────────────────────────────
 *   prova    legge il file e risponde con quello che succederebbe: servizi,
 *            conducenti nuovi e già in archivio, nomi simili da unire,
 *            destinazioni da riconoscere, il confronto mese per mese fra il
 *            costo del foglio e quello ricalcolato. Non scrive niente.
 *   applica  scrive conducenti nuovi e servizi in una transazione sola. È
 *            ripetibile: un servizio si riconosce da foglio e riga
 *            (origine_rif) e non entra due volte; i mesi chiusi si saltano.
 *
 * La scelta che l'import non fa da solo: unire due nomi simili («Pisa
 * Riccardo» e «Pisa Ruccardo»). Arriva in `unisci`, chiave → chiave.
 * I conducenti nuovi entrano a tempo pieno, senza residenza di servizio
 * scelta (trasferta, inoperoso sulla provincia della sede) e col nome del
 * foglio diviso in cognome e nome (l'ultima parola è il nome): il resto lo
 * sistema l'amministratore.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { leggiXlsxFogli } from "../xlsx-leggi";
import { leggiStorico, type LetturaStorico, type RigaStorico } from "./import-storico";
import { localitaDa, type Luogo } from "./luoghi";
import { rapportoStorico, type MeseRapporto } from "./rapporto";
import { dividiNome, leggiConducenti, leggiLocalita, leggiParametri, mesiChiusi, RifiutoNcc } from "./archivio";
import type { ConducenteNcc } from "./regole";

const righe = (r: any): any[] => r?.rows ?? r ?? [];
const rif = (r: RigaStorico) => `${r.foglio}!${r.riga}`.slice(0, 80);

export interface Scelte { unisci: Record<string, string> }

/** Le scelte arrivano dal browser: solo coppie chiave → chiave fra quelle del file. */
export function leggiScelte(x: unknown, lettura: LetturaStorico): Scelte {
  const chiavi = new Set(lettura.operatori.map(o => o.chiave));
  const unisci: Record<string, string> = {};
  const u = (x as any)?.unisci;
  if (u && typeof u === "object") {
    for (const [da, a] of Object.entries(u).slice(0, 200)) {
      if (typeof a === "string" && chiavi.has(da) && chiavi.has(a) && da !== a) unisci[da] = a;
    }
  }
  /* niente catene: chi è unito a qualcuno non riceve altri */
  for (const a of Object.values(unisci)) delete unisci[a];
  return { unisci };
}

function applicaUnioni(lettura: LetturaStorico, s: Scelte): LetturaStorico {
  if (!Object.keys(s.unisci).length) return lettura;
  const righeU = lettura.righe.map(r => (s.unisci[r.operatoreChiave] ? { ...r, operatoreChiave: s.unisci[r.operatoreChiave] } : r));
  const per = new Map<string, { varianti: Set<string>; servizi: number }>();
  for (const r of righeU) {
    const x = per.get(r.operatoreChiave) ?? { varianti: new Set<string>(), servizi: 0 };
    x.varianti.add(r.operatore); x.servizi++; per.set(r.operatoreChiave, x);
  }
  return {
    ...lettura, righe: righeU,
    operatori: [...per].map(([chiave, x]) => ({ chiave, varianti: [...x.varianti].sort(), servizi: x.servizi })).sort((a, b) => a.chiave.localeCompare(b.chiave)),
    simili: lettura.simili.filter(p => !Object.keys(s.unisci).some(k => [p.a, p.b].some(n => n && k && n.toLowerCase().includes(k.split(" ")[0])))),
  };
}

export function leggiFile(buf: Buffer): LetturaStorico {
  return leggiStorico(leggiXlsxFogli(buf));
}

export interface Prova {
  servizi: number;
  scartate: LetturaStorico["scartate"];
  saltati: LetturaStorico["saltati"];
  conducenti: { chiave: string; varianti: string[]; servizi: number; inArchivio: boolean }[];
  simili: LetturaStorico["simili"];
  mesi: MeseRapporto[];
  destinazioniIgnote: { testo: string; volte: number }[];
  avvisi: { testo: string; volte: number }[];
  /** servizi del file già in archivio (un import precedente) */
  giaImportati: number;
  /** mesi del file già chiusi: i loro servizi non entrano */
  mesiChiusi: string[];
  senzaTariffe: boolean;
}

export async function provaImport(buf: Buffer, scelte: unknown): Promise<Prova> {
  const letto = leggiFile(buf);
  if (!letto.righe.length) throw new RifiutoNcc(400, "Nel file non c'è nessun servizio: servono le colonne Data, Operatore, Inizio e Fine");
  const lettura = applicaUnioni(letto, leggiScelte(scelte, letto));
  const [parametri, archivio, localita, chiusi] = await Promise.all([leggiParametri(), leggiConducenti(), leggiLocalita(), mesiChiusi()]);
  const perChiave = new Map(archivio.map(c => [c.chiave, c]));
  const contratti = new Map<string, Omit<ConducenteNcc, "id">>(lettura.operatori.map(o => {
    const c = perChiave.get(o.chiave);
    return [o.chiave, c ? { percentualePartTime: c.percentualePartTime, provinciaResidenza: c.provinciaResidenza, residenzaFuoriSede: c.residenzaFuoriSede }
      : { percentualePartTime: null, provinciaResidenza: null, residenzaFuoriSede: true }];
  }));
  const loc = localitaDa(localita.map(x => [x.testo, { comune: x.comune, provincia: x.provincia, ...(x.nota ? { nota: x.nota } : {}) } as Luogo] as const));
  const r = rapportoStorico(lettura, parametri, contratti, loc);
  const rifs = lettura.righe.map(rif);
  const gia = rifs.length
    ? Number(righe(await db.execute(sql`SELECT count(*)::int AS n FROM ncc_servizi WHERE origine_rif = ANY (${`{${rifs.map(x => `"${x.replace(/[\\"]/g, c => `\\${c}`)}"`).join(",")}}`}::text[])`))[0]?.n ?? 0)
    : 0;
  const mesiFile = new Set(lettura.righe.map(x => x.data.slice(0, 7)));
  return {
    servizi: lettura.righe.length, scartate: lettura.scartate.slice(0, 200), saltati: lettura.saltati,
    conducenti: lettura.operatori.map(o => ({ ...o, inArchivio: perChiave.has(o.chiave) })),
    simili: lettura.simili, mesi: r.mesi, destinazioniIgnote: r.destinazioniIgnote.slice(0, 200), avvisi: r.avvisi,
    giaImportati: gia, mesiChiusi: chiusi.filter(m => mesiFile.has(m)), senzaTariffe: parametri.length === 0,
  };
}

export interface Esito { conducentiNuovi: number; serviziNuovi: number; giaPresenti: number; neiMesiChiusi: number }

export async function applicaImport(buf: Buffer, scelte: unknown): Promise<Esito> {
  const letto = leggiFile(buf);
  if (!letto.righe.length) throw new RifiutoNcc(400, "Nel file non c'è nessun servizio");
  const lettura = applicaUnioni(letto, leggiScelte(scelte, letto));
  return db.transaction(async (tx) => {
    /* lo stesso lock per mese delle scritture e della chiusura (archivio.ts) */
    const mesiFile = [...new Set(lettura.righe.map(r => r.data.slice(0, 7)))].sort();
    for (const m of mesiFile) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ncc-mese:${m}`}))`);
    const chiusi = new Set(righe(await tx.execute(sql`SELECT mese FROM ncc_mesi`)).map(r => String(r.mese)));
    const daScrivere = lettura.righe.filter(r => !chiusi.has(r.data.slice(0, 7)));
    let conducentiNuovi = 0;
    for (const o of lettura.operatori) {
      /* il nome più usato fra le varianti viste: la prima in ordine se pari */
      const conta = new Map<string, number>();
      for (const r of lettura.righe) if (r.operatoreChiave === o.chiave) conta.set(r.operatore, (conta.get(r.operatore) ?? 0) + 1);
      const nome = [...conta].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? o.varianti[0];
      const intero = nome.replace(/\s+/g, " ").trim().slice(0, 120);
      const { cognome, nomeProprio } = dividiNome(intero);
      const r = righe(await tx.execute(sql`
        INSERT INTO ncc_conducenti (nome, chiave, cognome, nome_proprio)
        VALUES (${intero}, ${o.chiave.slice(0, 120)}, ${cognome}, ${nomeProprio})
        ON CONFLICT (chiave) DO NOTHING RETURNING id`));
      conducentiNuovi += r.length;
    }
    const ids = new Map(righe(await tx.execute(sql`SELECT id, chiave FROM ncc_conducenti`)).map(r => [String(r.chiave), String(r.id)]));
    let serviziNuovi = 0;
    for (let i = 0; i < daScrivere.length; i += 200) {
      const blocco = daScrivere.slice(i, i + 200).map(r => sql`(
        ${r.data}::date, ${ids.get(r.operatoreChiave)}::uuid, ${r.destinazione.slice(0, 200)},
        ${r.giornataViaggio ? null : r.inizio}, ${r.giornataViaggio ? null : r.fine},
        ${Math.min(r.preTurno, 1440)}, ${Math.min(r.guida, 1440)}, ${Math.min(r.altreMansioni, 1440)}, ${Math.min(r.postTurno, 1440)},
        ${Math.round(r.speseConRicevuta * 100) / 100}, ${Math.round(r.speseSenzaRicevuta * 100) / 100}, ${r.giornataViaggio},
        ${r.aziendaFatturatrice ? r.aziendaFatturatrice.slice(0, 120) : null}, 'import', ${rif(r)}, ${r.costoFoglio},
        ${r.verifica ? sql`now()` : sql`NULL`})`);
      const ins = righe(await tx.execute(sql`
        INSERT INTO ncc_servizi (data, conducente_id, destinazione, inizio, fine, pre_turno, guida, altre_mansioni, post_turno,
          spese_con_ricevuta, spese_senza_ricevuta, giornata_viaggio, azienda_fatturatrice, origine, origine_rif, costo_foglio, verificato_il)
        VALUES ${sql.join(blocco, sql`, `)}
        ON CONFLICT (origine_rif) DO NOTHING RETURNING id`));
      serviziNuovi += ins.length;
    }
    return {
      conducentiNuovi, serviziNuovi,
      giaPresenti: daScrivere.length - serviziNuovi,
      neiMesiChiusi: lettura.righe.length - daScrivere.length,
    };
  });
}
