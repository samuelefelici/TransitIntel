/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — noleggio con conducente: le rotte
 * ───────────────────────────────────────────────────────────────────────────
 * Area «ncc» (lib/permessi-rotte.ts): ce l'ha chi ha almeno un ruolo NCC
 * (Utenti e accessi; l'amministratore di sistema li ha tutti). Che cosa fa
 * dentro lo dice il ruolo, rotta per rotta (conRuolo):
 *   Sales       il calendario: le prenotazioni, coi prezzi di vendita;
 *   Operations  gli incarichi (conducente e vettura) e i documenti;
 *   Accounting  il consuntivo: servizi, viaggi, conducenti, località, mesi,
 *               import; il consuntivo di ogni incarico del calendario (un
 *               servizio o un viaggio con incaricoId); chiude un mese e allega
 *               documenti; vede i prezzi, i costi e il margine.
 * Il calendario lo leggono tutti e tre; i prezzi solo Sales e Accounting; il
 * costo dei conducenti e il margine solo Accounting.
 * In più, solo l'amministratore di sistema:
 *   - le tariffe e le regole (costi unitari, inoperoso, indennità…);
 *   - le residenze di servizio (e quale è la sede);
 *   - il contratto dei conducenti (percentuale di part-time, residenza di
 *     servizio);
 *   - la riapertura di un mese chiuso.
 * Nomi, orari e costi dei conducenti sono dati del personale: nessuna rotta
 * risponde a un servizio che agisce per conto dell'utente (Argos).
 *
 *   GET    /api/ncc/parametri                 tariffe in vigore e storiche, e il modello di partenza
 *   PUT    /api/ncc/parametri/:validoDal      (admin) salva le tariffe valide da quel giorno
 *   DELETE /api/ncc/parametri/:validoDal      (admin)
 *   GET    /api/ncc/residenze                 le residenze di servizio, e se manca la sede
 *   POST   /api/ncc/residenze                 (admin) {nome, comune, provincia, sede}
 *   PUT    /api/ncc/residenze/:id             (admin)
 *   DELETE /api/ncc/residenze/:id             (admin) solo se nessun conducente ce l'ha
 *   GET    /api/ncc/conducenti
 *   POST   /api/ncc/conducenti                {cognome, nomeProprio, …}; il contratto solo l'admin
 *   PATCH  /api/ncc/conducenti/:id            il contratto solo l'admin
 *   GET    /api/ncc/localita                  destinazioni dell'azienda → comune e provincia
 *   PUT    /api/ncc/localita                  {testo, comune, provincia, nota}
 *   DELETE /api/ncc/localita/:chiave
 *   GET    /api/ncc/comuni?q=                 ricerca nell'elenco dei comuni
 *   GET    /api/ncc/mesi                      i mesi con servizi, e quali sono chiusi
 *   GET    /api/ncc/servizi?mese=AAAA-MM      servizi del mese, costi, riepilogo per conducente
 *   POST   /api/ncc/servizi                   anche {incaricoId}: il consuntivo di un incarico
 *   PUT    /api/ncc/servizi/:id
 *   DELETE /api/ncc/servizi/:id
 *   POST   /api/ncc/servizi/:id/verifica      {verificato}
 *   POST   /api/ncc/viaggi                    {data, fino, conducenteId, destinazione, …, incaricoId}: un giorno per giorno
 *   PUT    /api/ncc/viaggi/:id                nuove date, conducente, destinazione, azienda
 *   DELETE /api/ncc/viaggi/:id                tutti i giorni del viaggio
 *   POST   /api/ncc/mesi/:mese/chiusura       congela i costi del mese
 *   DELETE /api/ncc/mesi/:mese/chiusura       (admin) lo riapre
 *   POST   /api/ncc/import/prova              file .xlsx (+ scelte) → cosa succederebbe, senza scrivere
 *   POST   /api/ncc/import/applica            file .xlsx (+ scelte) → scrive, ripetibile
 *  Tutte quelle sopra: Accounting (o l'amministratore dove è scritto).
 *
 *   GET    /api/ncc/prenotazioni?dal=&al=     (tutti) il calendario, con incarichi, consuntivi e documenti;
 *                                              per Accounting anche costo e margine
 *   POST   /api/ncc/prenotazioni              (Sales)
 *   PUT    /api/ncc/prenotazioni/:id          (Sales) anche {annullata}
 *   DELETE /api/ncc/prenotazioni/:id          (Sales) solo senza incarichi né documenti
 *   GET    /api/ncc/nomi-conducenti           (tutti) nome e se è attivo, per i menu
 *   GET    /api/ncc/vetture                   (tutti) i mezzi dell'Officina, per suggerire la vettura
 *   POST   /api/ncc/prenotazioni/:id/incarichi (Operations) {conducenteId, vettura, nota}
 *   PUT    /api/ncc/incarichi/:id             (Operations)
 *   DELETE /api/ncc/incarichi/:id             (Operations)
 *   POST   /api/ncc/prenotazioni/:id/documenti (Operations, Accounting) un PDF (+ incaricoId)
 *   GET    /api/ncc/documenti/:id             (tutti) il PDF
 *   DELETE /api/ncc/documenti/:id             (Operations, Accounting)
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { Router, type IRouter, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireAdmin } from "../lib/auth";
import { leggiParcoOfficina } from "../lib/officina";
import { NOMI_RUOLI_NCC, ruoliNccDi, type RuoloNcc } from "../lib/permessi";
import { legaContesto } from "../lib/contesto-http";
import { ErroreXlsx } from "../lib/xlsx-leggi";
import { erroreLeggibile } from "../middlewares/errori-interni";
import {
  CAMPI_CONTRATTO, DatiConducente, DatiLocalita, DatiResidenza, DatiServizio, DatiViaggio, RifiutoNcc,
  cancellaLocalita, cancellaParametri, cancellaResidenza, cancellaServizio, cancellaViaggio, chiudiMese, creaConducente,
  creaServizio, creaViaggio, erroriNcc, idValido, leggiConducenti, leggiLocalita, leggiMese, leggiParametri, leggiResidenze,
  meseValido, modificaConducente, modificaServizio, modificaViaggio, riapriMese, salvaLocalita, salvaParametri,
  salvaResidenza, verificaServizio,
} from "../lib/ncc/archivio";
import { applicaImport, provaImport } from "../lib/ncc/archivio-import";
import {
  DatiIncarico, DatiPrenotazione, aggiungiDocumento, cancellaDocumento, cancellaIncarico, cancellaPrenotazione,
  creaIncarico, creaPrenotazione, leggiDocumento, leggiPrenotazioni, modificaIncarico, modificaPrenotazione, nomiConducenti,
  type PrenotazioneNcc,
} from "../lib/ncc/prenotazioni";
import { cercaComuni, chiave } from "../lib/ncc/luoghi";
import { PARAMETRI_INIZIALI, controllaParametri } from "../lib/ncc/regole";

const router: IRouter = Router();
const righe = (r: any): any[] => r?.rows ?? r ?? [];

/* dati del personale: non per i servizi che agiscono per conto dell'utente.
 * Senza montaggio su un percorso (inventario-rotte.test.ts): il router è
 * montato alla radice e lascia passare tutto il resto. */
router.use(function soloPersone(req, res, next) {
  if (req.authVia && (req.path === "/ncc" || req.path.startsWith("/ncc/"))) {
    res.status(403).json({ error: "I dati del noleggio con conducente non sono disponibili da questo canale" });
    return;
  }
  next();
});

function rispondi(res: Response, e: any, contesto: string): void {
  if (e instanceof RifiutoNcc) { res.status(e.status).json({ error: e.message }); return; }
  if (e instanceof ErroreXlsx) { res.status(400).json({ error: e.message }); return; }
  const code = e?.cause?.code ?? e?.code;
  if (code === "22021" || code === "22P05" || code === "22001") { res.status(400).json({ error: "Testo non valido o troppo lungo" }); return; }
  if (code === "23514") { res.status(400).json({ error: "Valori fuori dai limiti ammessi" }); return; }
  if (code === "22007" || code === "22008") { res.status(400).json({ error: "Data non valida" }); return; }
  if (code === "40P01" || code === "55P03") { res.status(409).json({ error: "Qualcun altro sta modificando gli stessi dati: riprova" }); return; }
  /* solo codice e vincolo: il messaggio di drizzle contiene i parametri, cioè nomi e orari */
  console.error("[ncc] %s:", contesto, code ?? e?.name ?? "errore", e?.cause?.constraint ?? "");
  erroreLeggibile(res, 500, "Errore interno del noleggio con conducente");
}

const admin = (req: Request) => req.user?.role === "admin" && !req.authVia;

/* ── Chi fa che cosa: i ruoli NCC ─────────────────────────────────────────── */

/** I ruoli NCC di chi chiede: l'amministratore di sistema li ha tutti, un servizio nessuno. */
const ruoliDi = (req: Request): RuoloNcc[] =>
  req.authVia || !req.user ? [] : ruoliNccDi({ admin: req.user.role === "admin", ncc: req.user.ncc });

/** La rotta per chi ha almeno uno di questi ruoli NCC. */
function conRuolo(...ammessi: RuoloNcc[]): RequestHandler {
  return function ruoloNcc(req, res, next) {
    if (ruoliDi(req).some(r => ammessi.includes(r))) { next(); return; }
    res.status(403).json({ error: `Serve il ruolo NCC ${ammessi.map(r => NOMI_RUOLI_NCC[r]).join(" o ")}` });
  };
}
const contabile = conRuolo("accounting");
const venditore = conRuolo("sales");
const operativo = conRuolo("operations");
const conDocumenti = conRuolo("operations", "accounting");
const qualunque = conRuolo("sales", "operations", "accounting");
/** I prezzi di vendita: Sales li scrive, Accounting li confronta coi costi. */
const vedePrezzi = (req: Request) => ruoliDi(req).some(r => r === "sales" || r === "accounting");
/** Il costo dei conducenti e il margine: dati del personale, solo Accounting. */
const vedeCosti = (req: Request) => ruoliDi(req).includes("accounting");

/* ── Tariffe e regole ─────────────────────────────────────────────────────── */

router.get("/ncc/parametri", contabile, async (_req, res): Promise<void> => {
  try {
    const parametri = await leggiParametri();
    res.json({
      parametri: parametri.map(p => ({ ...p, problemi: controllaParametri(p) })),
      /* il punto di partenza del primo insieme: le regole del CCNL senza importi aziendali */
      modello: PARAMETRI_INIZIALI,
    });
  } catch (e) { rispondi(res, e, "tariffe"); }
});

router.put("/ncc/parametri/:validoDal", requireAdmin, async (req, res): Promise<void> => {
  try {
    const corpo = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    res.json({ parametri: await salvaParametri({ ...corpo, validoDal: String(req.params.validoDal) }) });
  } catch (e) { rispondi(res, e, "salva tariffe"); }
});

router.delete("/ncc/parametri/:validoDal", requireAdmin, async (req, res): Promise<void> => {
  try { await cancellaParametri(String(req.params.validoDal)); res.json({ ok: true }); }
  catch (e) { rispondi(res, e, "cancella tariffe"); }
});

/* ── Residenze di servizio ────────────────────────────────────────────────── */

router.get("/ncc/residenze", contabile, async (_req, res): Promise<void> => {
  try {
    const residenze = await leggiResidenze();
    const problemi = residenze.length && !residenze.some(r => r.sede)
      ? ["Nessuna residenza è la sede: tutti i conducenti con una residenza hanno la trasferta"] : [];
    res.json({ residenze, problemi });
  } catch (e) { rispondi(res, e, "residenze"); }
});

function datiResidenza(req: Request): DatiResidenza {
  const p = DatiResidenza.safeParse(req.body ?? {});
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  return p.data;
}

router.post("/ncc/residenze", requireAdmin, async (req, res): Promise<void> => {
  try { res.status(201).json({ residenza: await salvaResidenza(null, datiResidenza(req)) }); }
  catch (e) { rispondi(res, e, "nuova residenza"); }
});

router.put("/ncc/residenze/:id", requireAdmin, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Residenza non trovata");
    res.json({ residenza: await salvaResidenza(req.params.id, datiResidenza(req)) });
  } catch (e) { rispondi(res, e, "modifica residenza"); }
});

router.delete("/ncc/residenze/:id", requireAdmin, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Residenza non trovata");
    await cancellaResidenza(req.params.id);
    res.json({ ok: true });
  } catch (e) { rispondi(res, e, "cancella residenza"); }
});

/* ── Conducenti ───────────────────────────────────────────────────────────── */

router.get("/ncc/conducenti", contabile, async (_req, res): Promise<void> => {
  try { res.json({ conducenti: await leggiConducenti() }); }
  catch (e) { rispondi(res, e, "conducenti"); }
});

function datiConducente(req: Request): DatiConducente {
  const p = DatiConducente.safeParse(req.body ?? {});
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  const contratto = CAMPI_CONTRATTO.filter(k => p.data[k] !== undefined);
  if (contratto.length && !admin(req)) throw new RifiutoNcc(403, "Il contratto del conducente (part-time, residenza di servizio) lo decide l'amministratore");
  return p.data;
}

router.post("/ncc/conducenti", contabile, async (req, res): Promise<void> => {
  try { res.status(201).json({ conducente: await creaConducente(datiConducente(req)) }); }
  catch (e) { rispondi(res, e, "nuovo conducente"); }
});

router.patch("/ncc/conducenti/:id", contabile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Conducente non trovato");
    res.json({ conducente: await modificaConducente(req.params.id, datiConducente(req)) });
  } catch (e) { rispondi(res, e, "modifica conducente"); }
});

/* ── Località ─────────────────────────────────────────────────────────────── */

router.get("/ncc/localita", contabile, async (_req, res): Promise<void> => {
  try { res.json({ localita: await leggiLocalita() }); }
  catch (e) { rispondi(res, e, "località"); }
});

router.put("/ncc/localita", contabile, async (req, res): Promise<void> => {
  try {
    const p = DatiLocalita.safeParse(req.body ?? {});
    if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
    res.json({ localita: await salvaLocalita(p.data) });
  } catch (e) { rispondi(res, e, "salva località"); }
});

router.delete("/ncc/localita/:chiave", contabile, async (req, res): Promise<void> => {
  try { await cancellaLocalita(chiave(String(req.params.chiave)).slice(0, 200)); res.json({ ok: true }); }
  catch (e) { rispondi(res, e, "cancella località"); }
});

router.get("/ncc/comuni", contabile, (req, res): void => {
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 80) : "";
  res.json({ comuni: cercaComuni(q) });
});

/* ── Mesi e servizi ───────────────────────────────────────────────────────── */

router.get("/ncc/mesi", contabile, async (_req, res): Promise<void> => {
  try {
    const r = righe(await db.execute(sql`
      SELECT m.mese, coalesce(s.servizi, 0)::int AS servizi, coalesce(s.da_verificare, 0)::int AS da_verificare, c.chiuso_il
        FROM (SELECT to_char(data, 'YYYY-MM') AS mese FROM ncc_servizi UNION SELECT mese FROM ncc_mesi) m
        LEFT JOIN (SELECT to_char(data, 'YYYY-MM') AS mese, count(*) AS servizi, count(*) FILTER (WHERE verificato_il IS NULL) AS da_verificare
                     FROM ncc_servizi GROUP BY 1) s ON s.mese = m.mese
        LEFT JOIN ncc_mesi c ON c.mese = m.mese
       ORDER BY m.mese DESC`));
    res.json({
      mesi: r.map(x => ({
        mese: String(x.mese), servizi: Number(x.servizi), daVerificare: Number(x.da_verificare),
        chiusoIl: x.chiuso_il ? new Date(x.chiuso_il).toISOString() : null,
      })),
    });
  } catch (e) { rispondi(res, e, "mesi"); }
});

router.get("/ncc/servizi", contabile, async (req, res): Promise<void> => {
  try {
    if (!meseValido(req.query.mese)) throw new RifiutoNcc(400, "mese: serve AAAA-MM");
    res.json(await leggiMese(req.query.mese));
  } catch (e) { rispondi(res, e, "servizi del mese"); }
});

function datiServizio(req: Request): DatiServizio {
  const p = DatiServizio.safeParse(req.body ?? {});
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  return p.data;
}

router.post("/ncc/servizi", contabile, async (req, res): Promise<void> => {
  try { res.status(201).json({ servizio: await creaServizio(datiServizio(req)) }); }
  catch (e) { rispondi(res, e, "nuovo servizio"); }
});

router.put("/ncc/servizi/:id", contabile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Servizio non trovato");
    res.json({ servizio: await modificaServizio(req.params.id, datiServizio(req)) });
  } catch (e) { rispondi(res, e, "modifica servizio"); }
});

router.delete("/ncc/servizi/:id", contabile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Servizio non trovato");
    await cancellaServizio(req.params.id);
    res.json({ ok: true });
  } catch (e) { rispondi(res, e, "cancella servizio"); }
});

router.post("/ncc/servizi/:id/verifica", contabile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Servizio non trovato");
    const v = req.body?.verificato;
    if (typeof v !== "boolean") throw new RifiutoNcc(400, "verificato: sì o no");
    await verificaServizio(req.params.id, v);
    res.json({ ok: true });
  } catch (e) { rispondi(res, e, "verifica servizio"); }
});

/* ── Viaggi di più giorni ─────────────────────────────────────────────────── */

function datiViaggio(req: Request): DatiViaggio {
  const p = DatiViaggio.safeParse(req.body ?? {});
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  return p.data;
}

router.post("/ncc/viaggi", contabile, async (req, res): Promise<void> => {
  try { res.status(201).json({ viaggio: await creaViaggio(datiViaggio(req)) }); }
  catch (e) { rispondi(res, e, "nuovo viaggio"); }
});

router.put("/ncc/viaggi/:id", contabile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Viaggio non trovato");
    res.json({ viaggio: await modificaViaggio(req.params.id, datiViaggio(req)) });
  } catch (e) { rispondi(res, e, "modifica viaggio"); }
});

router.delete("/ncc/viaggi/:id", contabile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Viaggio non trovato");
    await cancellaViaggio(req.params.id);
    res.json({ ok: true });
  } catch (e) { rispondi(res, e, "cancella viaggio"); }
});

router.post("/ncc/mesi/:mese/chiusura", contabile, async (req, res): Promise<void> => {
  try {
    if (!meseValido(req.params.mese)) throw new RifiutoNcc(400, "mese: serve AAAA-MM");
    res.json(await chiudiMese(req.params.mese));
  } catch (e) { rispondi(res, e, "chiusura del mese"); }
});

router.delete("/ncc/mesi/:mese/chiusura", requireAdmin, async (req, res): Promise<void> => {
  try {
    if (!meseValido(req.params.mese)) throw new RifiutoNcc(400, "mese: serve AAAA-MM");
    await riapriMese(req.params.mese);
    res.json({ ok: true });
  } catch (e) { rispondi(res, e, "riapertura del mese"); }
});

/* ── Import dello storico ─────────────────────────────────────────────────── */

const MB = 1024 * 1024;
/* il permesso (scrittura su «ncc») lo controlla requirePermissionByPath prima
 * di arrivare qui, quindi prima che multer tenga il file in memoria */
/* i nomi dei file arrivano in UTF-8 dai browser (il default di multer è latin1) */
const caricamento = multer({ storage: multer.memoryStorage(), defParamCharset: "utf8", limits: { fileSize: 10 * MB, files: 1, fields: 5, fieldSize: 64 * 1024 } });
const unFile: RequestHandler = (req, res, next) => {
  legaContesto(caricamento.single("file"))(req, res, (e?: unknown) => {
    if (e instanceof multer.MulterError) {
      res.status(e.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({
        error: e.code === "LIMIT_FILE_SIZE" ? "File troppo grande: al massimo 10 MB" : "Caricamento non valido: un file solo",
      });
      return;
    }
    next(e as Error | undefined);
  });
};
/* prova, una scelta, prova di nuovo, applica: un import normale sta largo in 20 al minuto */
const limiteImport = rateLimit({
  windowMs: 60 * 1000, max: 20, standardHeaders: "draft-7", legacyHeaders: false,
  message: { error: "Troppi passaggi dell'import in un minuto: aspetta un momento e riprova." },
});

function fileEScelte(req: Request): { buf: Buffer; scelte: unknown } {
  const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
  if (!file) throw new RifiutoNcc(400, "Manca il file");
  if (!/\.xlsx$/i.test(file.originalname)) throw new RifiutoNcc(400, "Serve il file Excel (.xlsx)");
  let scelte: unknown = {};
  const s = req.body?.scelte;
  if (typeof s === "string" && s.trim()) {
    try { scelte = JSON.parse(s); } catch { throw new RifiutoNcc(400, "scelte: JSON non valido"); }
  }
  return { buf: file.buffer, scelte };
}

router.post("/ncc/import/prova", contabile, limiteImport, unFile, async (req, res): Promise<void> => {
  try {
    const { buf, scelte } = fileEScelte(req);
    res.json(await provaImport(buf, scelte));
  } catch (e) { rispondi(res, e, "prova import"); }
});

router.post("/ncc/import/applica", contabile, limiteImport, unFile, async (req, res): Promise<void> => {
  try {
    const { buf, scelte } = fileEScelte(req);
    res.json(await applicaImport(buf, scelte));
  } catch (e) { rispondi(res, e, "applica import"); }
});

/* ── Calendario: prenotazioni, incarichi, documenti ───────────────────────── */

/** Quello che chi chiede può vedere: il prezzo a Sales e Accounting, costo e margine solo ad Accounting. */
const perChi = (req: Request) => (p: PrenotazioneNcc): PrenotazioneNcc => {
  const { economia, ...resto } = p;
  return { ...resto, prezzo: vedePrezzi(req) ? p.prezzo : null, ...(vedeCosti(req) && economia ? { economia } : {}) };
};
const GIORNO = /^\d{4}-\d{2}-\d{2}$/;

router.get("/ncc/prenotazioni", qualunque, async (req, res): Promise<void> => {
  try {
    const { dal, al } = req.query;
    if (typeof dal !== "string" || typeof al !== "string" || !GIORNO.test(dal) || !GIORNO.test(al)) {
      throw new RifiutoNcc(400, "dal e al: servono due date AAAA-MM-GG");
    }
    const prenotazioni = await leggiPrenotazioni(dal, al, db, { economia: vedeCosti(req) });
    res.json({ prenotazioni: prenotazioni.map(perChi(req)), vedePrezzi: vedePrezzi(req), vedeCosti: vedeCosti(req) });
  } catch (e) { rispondi(res, e, "prenotazioni"); }
});

function datiPrenotazione(req: Request): DatiPrenotazione {
  const p = DatiPrenotazione.safeParse(req.body ?? {});
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  return p.data;
}

router.post("/ncc/prenotazioni", venditore, async (req, res): Promise<void> => {
  try { res.status(201).json({ prenotazione: await creaPrenotazione(datiPrenotazione(req), req.user?.id ?? null) }); }
  catch (e) { rispondi(res, e, "nuova prenotazione"); }
});

router.put("/ncc/prenotazioni/:id", venditore, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Prenotazione non trovata");
    res.json({ prenotazione: await modificaPrenotazione(req.params.id, datiPrenotazione(req)) });
  } catch (e) { rispondi(res, e, "modifica prenotazione"); }
});

router.delete("/ncc/prenotazioni/:id", venditore, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Prenotazione non trovata");
    await cancellaPrenotazione(req.params.id);
    res.json({ ok: true });
  } catch (e) { rispondi(res, e, "cancella prenotazione"); }
});

router.get("/ncc/nomi-conducenti", qualunque, async (_req, res): Promise<void> => {
  try { res.json({ conducenti: await nomiConducenti() }); }
  catch (e) { rispondi(res, e, "nomi dei conducenti"); }
});

/* i mezzi dell'Officina per suggerire la vettura: numero di parco, targa, modello. Senza
 * FleetCare l'elenco è vuoto e la vettura si scrive a mano. */
router.get("/ncc/vetture", qualunque, async (_req, res): Promise<void> => {
  try {
    const parco = await leggiParcoOfficina();
    res.json({
      disponibile: parco.disponibile,
      vetture: parco.mezzi.filter(m => m.stato !== "dismesso")
        .map(m => ({ numero: m.numeroDiParco, targa: m.targa, modello: m.modello, stato: m.stato }))
        .sort((a, b) => a.numero.localeCompare(b.numero, "it", { numeric: true })),
    });
  } catch (e) { rispondi(res, e, "vetture"); }
});

function datiIncarico(req: Request): DatiIncarico {
  const p = DatiIncarico.safeParse(req.body ?? {});
  if (!p.success) throw new RifiutoNcc(400, erroriNcc(p.error));
  return p.data;
}

router.post("/ncc/prenotazioni/:id/incarichi", operativo, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Prenotazione non trovata");
    res.status(201).json({ prenotazione: perChi(req)(await creaIncarico(req.params.id, datiIncarico(req), req.user?.id ?? null)) });
  } catch (e) { rispondi(res, e, "nuovo incarico"); }
});

router.put("/ncc/incarichi/:id", operativo, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Incarico non trovato");
    res.json({ prenotazione: perChi(req)(await modificaIncarico(req.params.id, datiIncarico(req))) });
  } catch (e) { rispondi(res, e, "modifica incarico"); }
});

router.delete("/ncc/incarichi/:id", operativo, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Incarico non trovato");
    res.json({ prenotazione: perChi(req)(await cancellaIncarico(req.params.id)) });
  } catch (e) { rispondi(res, e, "cancella incarico"); }
});

/* un PDF alla volta; il ruolo si controlla prima che multer tenga il file in memoria */
const limiteDocumenti = rateLimit({
  windowMs: 60 * 1000, max: 30, standardHeaders: "draft-7", legacyHeaders: false,
  message: { error: "Troppi documenti in un minuto: aspetta un momento e riprova." },
});

router.post("/ncc/prenotazioni/:id/documenti", conDocumenti, limiteDocumenti, unFile, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Prenotazione non trovata");
    const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
    if (!file) throw new RifiutoNcc(400, "Manca il file");
    const inc = req.body?.incaricoId;
    const incaricoId = typeof inc === "string" && inc.trim() ? inc.trim() : null;
    if (incaricoId && !idValido(incaricoId)) throw new RifiutoNcc(400, "incaricoId non valido");
    const p = await aggiungiDocumento(req.params.id, { nome: file.originalname, buf: file.buffer }, incaricoId, req.user?.id ?? null);
    res.status(201).json({ prenotazione: perChi(req)(p) });
  } catch (e) { rispondi(res, e, "nuovo documento"); }
});

/** Content-Disposition di un nome qualunque: una versione ASCII sicura e quella UTF-8 (RFC 6266, 5987). */
export function allegato(nome: string): string {
  const ascii = nome.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 120) || "documento.pdf";
  const utf8 = encodeURIComponent(nome).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${/\.pdf$/i.test(ascii) ? ascii : `${ascii}.pdf`}"; filename*=UTF-8''${utf8}`;
}

router.get("/ncc/documenti/:id", qualunque, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Documento non trovato");
    const d = await leggiDocumento(req.params.id);
    if (!d) throw new RifiutoNcc(404, "Documento non trovato");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", allegato(d.nome));
    res.setHeader("Content-Length", String(d.contenuto.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("ETag", `"${d.impronta}"`);
    res.status(200).end(d.contenuto);
  } catch (e) { rispondi(res, e, "documento"); }
});

router.delete("/ncc/documenti/:id", conDocumenti, async (req, res): Promise<void> => {
  try {
    if (!idValido(req.params.id)) throw new RifiutoNcc(404, "Documento non trovato");
    res.json({ prenotazione: perChi(req)(await cancellaDocumento(req.params.id)) });
  } catch (e) { rispondi(res, e, "cancella documento"); }
});

export default router;
