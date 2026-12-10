/**
 * Il corpo JSON delle richieste, per tutta l'app: al massimo 4 MB (era 100 MB:
 * memory-DoS anche sulle rotte pubbliche prima del login). 4 MB coprono i
 * payload JSON grandi legittimi (generazione corse, import manuale delle
 * fermate); i file veri passano da multer, non da qui.
 *
 * Unica eccezione: il risultato del connettore della bigliettazione (tappa
 * 7.43), i due file della polimetrica, grandi quanto quelli dell'import a
 * mano. Lo legge la sua rotta, col suo limite, dopo aver controllato la
 * chiave: chi non ha la chiave non fa caricare niente al server.
 */
import express, { type RequestHandler } from "express";

const RISULTATO_DEL_CONNETTORE = /^\/api\/connettore-bigliettazione\/risultato\/?$/i;

export function corpoJson(): RequestHandler {
  const json = express.json({ limit: "4mb" });
  return (req, res, next) => (RISULTATO_DEL_CONNETTORE.test(req.path) ? next() : json(req, res, next));
}
