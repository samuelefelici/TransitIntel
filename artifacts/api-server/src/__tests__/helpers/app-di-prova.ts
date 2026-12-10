/**
 * Un'app minima per provare un router senza login e senza database: l'utente
 * si inietta, il router risponde sotto /api come nell'app vera. Il login e i
 * permessi per percorso hanno i loro test (auth-permessi.test.ts).
 */
import express, { type Express, type IRouter, type RequestHandler } from "express";
import { dirittiDi, interruttoriCompatibili, type InterruttoreDiPrima, type RuoloAziendale, type RuoloNcc } from "@workspace/permessi";
import type { AuthUser, Permission } from "../../lib/auth";
import { nascondiErroriInterni } from "../../middlewares/errori-interni";

/**
 * Un utente di prova. `interruttori` sono gli interruttori di prima dei ruoli:
 * diventano il suo accesso di prima, come fa la migrazione 0009 il giorno del
 * rilascio (chi ha «roster» tiene i dati sanitari, «analytics» è l'Analisi).
 * Con `ruoli` si prova invece un utente che ha solo ruoli aziendali, con `ncc`
 * uno coi ruoli del Noleggio con conducente.
 */
export function utenteDiProva(
  id: string, interruttori: Permission[] = [], ruolo: "admin" | "user" = "user",
  extra: { ruoli?: RuoloAziendale[]; datiSanitari?: boolean; analisi?: boolean; depositi?: string[]; depositiVisibili?: string[]; ncc?: RuoloNcc[] } = {},
): AuthUser {
  const accessoDiPrima = Object.fromEntries(interruttori.filter(i => i !== "analytics").map(i => [i, true])) as Partial<Record<InterruttoreDiPrima, true>>;
  const profilo = {
    admin: ruolo === "admin", ruoli: extra.ruoli ?? [], accessoDiPrima,
    analisi: extra.analisi ?? interruttori.includes("analytics"),
    datiSanitari: extra.datiSanitari ?? interruttori.includes("roster"),
    ncc: extra.ncc ?? [],
  };
  const diritti = dirittiDi(profilo);
  return {
    id, email: `${id}@prova.local`, fullName: null, role: ruolo,
    ruoli: profilo.ruoli, accessoDiPrima, datiSanitari: profilo.datiSanitari, analisi: profilo.analisi,
    depositi: extra.depositi ?? [], depositiVisibili: extra.depositiVisibili ?? [], ncc: profilo.ncc,
    diritti, permissions: interruttoriCompatibili(diritti),
    fleetcareRole: "driver", active: true,
  };
}

/* gli handler scrivono su req.log (pino-http nell'app vera): qui si tace */
const logMuto: any = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logMuto; } };

/** `json`: il lettore del corpo; di default quello di express (100 kB), o quello dell'app vera (middlewares/corpo-json.ts). */
export function appDiProva(router: IRouter, utente: AuthUser | null, json: RequestHandler = express.json()): Express {
  const app = express();
  app.use(json);
  app.use((req, _res, next) => {
    (req as any).log = logMuto;
    if (utente) req.user = utente;
    next();
  });
  /* come nell'app vera (tappa 7.13): i 5xx non mostrano il testo degli errori */
  app.use(nascondiErroriInterni);
  app.use("/api", router);
  return app;
}
