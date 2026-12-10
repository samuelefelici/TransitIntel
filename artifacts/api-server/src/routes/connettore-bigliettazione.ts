/**
 * Il connettore della bigliettazione (tappa 7.43): la polimetrica entra
 * senza file. Le regole e il database stanno in lib/connettore-bigliettazione.ts.
 *
 * Le rotte del connettore, prima del login (routes/index.ts), con la sua
 * chiave nell'intestazione Authorization: Bearer:
 *
 *   GET  /api/connettore-bigliettazione/prossimo   — c'è da leggere? 204 no; 200 { id, lavoro: "polimetrica" }
 *   POST /api/connettore-bigliettazione/risultato  — { id, punti, polimetrica } (i due CSV) oppure { id, errore }
 *
 * Il connettore può mandare il corpo compresso (Content-Encoding: gzip): lo
 * scompatta express.json, dopo la chiave, col limite sul testo scompattato.
 *
 * E quelle del pannello, sotto /fares (le apre chi ha l'area Tariffe, e le
 * scritture chi può scriverla):
 *
 *   GET    /api/fares/polimetriche/connettore            — lo stato
 *   POST   /api/fares/polimetriche/connettore/chiave     — crea il connettore o gli dà una chiave nuova; la chiave si vede solo qui
 *   POST   /api/fares/polimetriche/connettore/richiesta  — «Aggiorna dalla bigliettazione»
 *   DELETE /api/fares/polimetriche/connettore            — lo toglie: la chiave smette di valere
 */
import express, { Router, type IRouter, type RequestHandler } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { z } from "zod";
import { conContesto } from "@workspace/db";
import { strictLimiter } from "../middlewares/rate-limit";
import { erroreLeggibile } from "../middlewares/errori-interni";
import {
  annotaContatto, chiaveGiusta, chiaveNuova, chiediAggiornamento, chiudiRichiesta, hashSalvato, prendiLavoro, richiestaAperta,
  salvaChiave, statoConnettore, testoPulito, togliConnettore,
} from "../lib/connettore-bigliettazione";
import { leggiCsvPunti, leggiCsvRighe } from "../lib/polimetrica-ufficiale";
import { caricaUfficiale } from "../lib/polimetrica-ufficiale-store";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ── Le rotte del connettore ─────────────────────────────────────────────── */

const router: IRouter = Router();

/* il connettore chiede ogni 15 secondi: 30 richieste al minuto per indirizzo bastano e avanzano */
const limiteConnettore = rateLimit({
  windowMs: 60_000, limit: 30,
  keyGenerator: (req) => `connettore:${ipKeyGenerator(req.ip ?? "")}`,
  standardHeaders: "draft-7", legacyHeaders: false,
  message: { error: "Troppe richieste dal connettore, riprova tra un minuto." },
});

/** La chiave del connettore, confrontata con l'impronta salvata. Senza connettore nessuna chiave vale. */
const chiaveDelConnettore: RequestHandler = async (req, res, next) => {
  const auth = req.headers.authorization ?? "";
  const chiave = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  try {
    if (!chiaveGiusta(chiave, await hashSalvato())) {
      res.status(401).json({ error: "Chiave del connettore non valida: scarica di nuovo il connettore da Cerbero" });
      return;
    }
  } catch (e) {
    req.log.error({ err: e }, "chiave del connettore non verificabile");
    erroreLeggibile(res, 503, "Cerbero non riesce a verificare la chiave, riprova tra poco");
    return;
  }
  next();
};

// le scritture del connettore arrivano come «connettore-bigliettazione» (registro delle modifiche)
router.use((_req, _res, next) => conContesto({ via: "connettore-bigliettazione" }, next));
router.use(limiteConnettore);
router.use(chiaveDelConnettore);

router.get("/prossimo", async (req, res): Promise<void> => {
  const computer = testoPulito(req.get("x-agent-host"), 64);
  const versione = testoPulito(req.get("x-agent-version"), 20);
  try {
    await annotaContatto(computer, versione);
    const id = await prendiLavoro();
    if (!id) { res.status(204).end(); return; }
    req.log.info({ richiesta: id, computer }, "connettore della bigliettazione: aggiornamento preso");
    res.json({ id, lavoro: "polimetrica" });
  } catch (e) {
    req.log.error({ err: e }, "connettore della bigliettazione: lavoro non leggibile");
    erroreLeggibile(res, 500, "Cerbero non riesce a leggere il lavoro, riprova tra poco");
  }
});

/*
 * I due file grandi quanto nell'import a mano (30 MB l'uno). Il corpo lo
 * legge solo questa rotta, dopo la chiave (middlewares/corpo-json.ts): il
 * limite vale sul testo scompattato, quindi niente bombe di compressione.
 */
const MASSIMO_FILE = 30 * 1024 * 1024;
const corpoDelRisultato = express.json({ limit: "64mb" });
const Risultato = z.union([
  z.object({ id: z.string().regex(UUID), punti: z.string().min(1), polimetrica: z.string().min(1) }).strict(),
  z.object({ id: z.string().regex(UUID), errore: z.string().min(1).max(4000) }).strict(),
]);

router.post("/risultato", corpoDelRisultato, async (req, res): Promise<void> => {
  const p = Risultato.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: "Risultato non valido: servono id e i due file (punti, polimetrica), oppure id ed errore" }); return; }
  const d = p.data;
  try {
    const aperta = await richiestaAperta(d.id);
    if (!aperta) { res.status(409).json({ error: "Questo aggiornamento non è più aperto: ne è stato chiesto un altro, o è già chiuso" }); return; }
    if ("errore" in d) {
      await chiudiRichiesta(d.id, "errore", `Il connettore non è riuscito a leggere la bigliettazione: ${d.errore}`);
      req.log.warn({ richiesta: d.id }, "connettore della bigliettazione: lettura non riuscita");
      res.json({ ok: true });
      return;
    }
    if (Math.max(d.punti.length, d.polimetrica.length) > MASSIMO_FILE) {
      const troppo = "Un file della polimetrica supera i 30 MB, il massimo che accetta anche l'import a mano";
      await chiudiRichiesta(d.id, "errore", troppo);
      res.status(413).json({ error: troppo });
      return;
    }
    const punti = leggiCsvPunti(d.punti);
    const righe = punti.errori.length ? null : leggiCsvRighe(d.polimetrica);
    const scarto = punti.errori.length ? `Il file dei punti tariffari non va: ${punti.errori.join("; ")}`
      : righe!.errori.length ? `Il file della polimetrica non va: ${righe!.errori.join("; ")}` : null;
    if (scarto) {
      await chiudiRichiesta(d.id, "errore", scarto);
      res.status(422).json({ error: scarto });
      return;
    }
    await conContesto({ attore: aperta.da ?? undefined }, () =>
      caricaUfficiale(punti.righe, righe!.righe, { filePunti: "dal connettore", fileRighe: "dal connettore", utenteId: aperta.da }));
    const testo = `${punti.righe.length.toLocaleString("it-IT")} punti tariffari e ${righe!.righe.length.toLocaleString("it-IT")} righe`
      + (punti.saltate ? ` (${punti.saltate} punti senza km lasciati fuori)` : "");
    await chiudiRichiesta(d.id, "ok", testo);
    req.log.info({ richiesta: d.id, punti: punti.righe.length, righe: righe!.righe.length }, "polimetrica della bigliettazione caricata dal connettore");
    res.json({ ok: true, punti: punti.righe.length, righe: righe!.righe.length });
  } catch (e) {
    req.log.error({ err: e }, "connettore della bigliettazione: caricamento non riuscito");
    try { await chiudiRichiesta(d.id, "errore", "Caricamento non riuscito: resta la polimetrica di prima"); } catch { /* resta aperta: si riprova */ }
    erroreLeggibile(res, 500, "Caricamento non riuscito: resta la polimetrica di prima");
  }
});

export default router;

/* ── Le rotte del pannello ───────────────────────────────────────────────── */

export const connettorePannelloRouter: IRouter = Router();

connettorePannelloRouter.get("/fares/polimetriche/connettore", async (req, res): Promise<void> => {
  try {
    res.json({ connettore: await statoConnettore() });
  } catch (e) {
    req.log.error({ err: e }, "stato del connettore non leggibile");
    erroreLeggibile(res, 500, "Stato del connettore non leggibile");
  }
});

connettorePannelloRouter.post("/fares/polimetriche/connettore/chiave", strictLimiter, async (req, res): Promise<void> => {
  try {
    const { chiave, hash } = chiaveNuova();
    await salvaChiave(hash, req.user?.id ?? null);
    req.log.info({ da: req.user?.id }, "chiave nuova del connettore della bigliettazione");
    res.set("Cache-Control", "no-store").json({ chiave });
  } catch (e) {
    req.log.error({ err: e }, "chiave del connettore non creata");
    erroreLeggibile(res, 500, "Chiave non creata: il connettore resta com'era");
  }
});

connettorePannelloRouter.post("/fares/polimetriche/connettore/richiesta", async (req, res): Promise<void> => {
  try {
    const id = await chiediAggiornamento(req.user?.id ?? null);
    if (!id) { res.status(409).json({ error: "Non c'è nessun connettore: prima lo si crea e lo si installa" }); return; }
    req.log.info({ richiesta: id, da: req.user?.id }, "aggiornamento chiesto al connettore della bigliettazione");
    res.json({ id });
  } catch (e) {
    req.log.error({ err: e }, "aggiornamento non chiesto");
    erroreLeggibile(res, 500, "Aggiornamento non chiesto");
  }
});

connettorePannelloRouter.delete("/fares/polimetriche/connettore", async (req, res): Promise<void> => {
  try {
    const tolto = await togliConnettore();
    req.log.info({ da: req.user?.id, tolto }, "connettore della bigliettazione tolto");
    res.json({ ok: true });
  } catch (e) {
    req.log.error({ err: e }, "connettore non tolto");
    erroreLeggibile(res, 500, "Non riuscito: il connettore è ancora quello di prima");
  }
});
