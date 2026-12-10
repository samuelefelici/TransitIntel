import { Router, type IRouter, type RequestHandler } from "express";
import healthRouter from "./health";
import authRouter from "../lib/auth";
import accountRouter from "../lib/account";
import { requireAuth, requirePermissionByPath } from "../lib/auth";
import { ensureTenantMiddleware } from "../lib/tenant";
import trafficRouter from "./traffic";
import poiRouter from "./poi";
import populationRouter from "./population";
import analysisRouter from "./analysis";
import cronRouter from "./cron";
import gtfsUploadRouter from "./gtfs-upload";
import gtfsQueriesRouter from "./gtfs-queries";
import gtfsAnalysisRouter from "./gtfs-analysis";
import gtfsTravelRouter from "./gtfs-travel";
import adminRouter from "./admin";
import esercizioRouter from "./esercizio";
import scenariosRouter from "./scenarios";
import intermodalRouter from "./intermodal";
import serviceProgramRouter from "./service-program";
import lavoriRouter from "./lavori";
import processReportRouter from "./process-report";
import driverShiftsRouter from "./driver-shifts";
import optimizerRuleProfilesRouter from "./optimizer-rule-profiles";
import clustersRouter from "./clusters";
import coincidenceZonesRouter from "./coincidence-zones";
import weatherRouter, { weatherCronRouter } from "./weather";
import faresRouter from "./fares";
import faresMinOdRouter from "./fares-min-od";
import faresNodeAssignmentRouter from "./fares-node-assignment";
import faresPolimetricheRouter from "./fares-polimetriche";
import faresPolimetricheUfficialeRouter from "./fares-polimetriche-ufficiale";
import connettoreBigliettazioneRouter, { connettorePannelloRouter } from "./connettore-bigliettazione";
import nccRouter from "./ncc";
import caronteRouter from "./caronte";
import gtfsRtRouter from "./gtfs-rt";
import operationsRouter from "./operations";
import siriRouter from "./siri";
import avmStoriaRouter from "./avm-storia";
import timetablesRouter from "./timetables";
import networkShareRouter from "./network-share";
import datiApertiRouter from "./dati-aperti";
import timetableMapShareRouter from "./timetable-map-share";
import planningStudioTimetablesRouter from "./planning-studio-timetables";
import planningStudioEstimateRouter from "./planning-studio-estimate";
import rosterRouter from "./roster";
import rosterPubblicazioneRouter from "./roster-pubblicazione";
import anagraficaRouter from "./anagrafica";
import depotsRouter from "./depots";
import deadheadsRouter from "./deadheads";
import deadheadArcsRouter from "./deadhead-arcs";
import intermodalOptimizerRouter from "./intermodal-optimizer";
import intermodalDemandRouter from "./intermodal-demand";
import argosContextRouter from "./argos-context";
import argosInsightsRouter from "./argos-insights";
import argosTerritoryRouter from "./argos-territory";
import { argosWatchRouter, argosWatchCronRouter } from "./argos-watch";
import aiRouter from "./ai";
import argosConsoleRouter from "./argos-console";
import planningRouter from "./planning";
import territoryRouter from "./territory";
import schedulingProjectsRouter from "../lib/scheduling-projects";
import turniEsistentiRouter from "../lib/turni-esistenti/rotte";
import scheduleSharesRouter from "../lib/schedule-shares";
import planningStudioRouter from "../lib/planning-studio";
import { versioniInSolaLettura } from "../lib/versioni-pubblicate";
import planningStudioImportRouter from "../lib/planning-studio-import";
import planningStudioExportRouter from "../lib/planning-studio-export";
import planningStudioClustersRouter from "../lib/planning-studio-clusters";
import planningStudioPeriodsRouter from "../lib/planning-studio-periods";
import planningStudioTripsExtRouter from "../lib/planning-studio-trips-ext";
import planningStudioNetworkRouter from "../lib/planning-studio-network";
import planningStudioMaterializeRouter from "../lib/planning-studio-materialize";
import planningStudioValidityRouter from "../lib/planning-studio-validity";
import planningStudioValidityCategoriesRouter from "../lib/planning-studio-validity-categories";
import planningStudioValidityUnitsRouter from "../lib/planning-studio-validity-units";
import udpScenariRouter from "../lib/udp-scenari-db";
import nomeLineaNeiTurniRouter from "../lib/nome-linea-nei-turni-db";
import orariNeiTurniRouter from "../lib/orari-nei-turni-db";
import vettureNeiTurniRouter from "../lib/vetture-nei-turni-db";
import cambiNeiTurniRouter from "../lib/cambi-nei-turni-db";
import prontoSchedulerRouter from "../lib/pronto-scheduler-db";
import sosteMinimeRouter from "../lib/soste-minime-rotte";
import planningStudioCalendarRouter from "../lib/planning-studio-calendar";
import planningStudioZonesRouter from "../lib/planning-studio-zones";
import planningStudioHealthRouter from "../lib/planning-studio-health";
import planningStudioRoundTripsRouter from "../lib/planning-studio-round-trips";
import planningCompareRouter from "../lib/planning-compare";
import rosterRotazioniRouter from "../lib/roster-rotazioni";
import { contestoCron } from "../lib/contesto-http";
import { aziendaLetta } from "../lib/azienda";

/** Lascia passare la richiesta quando l'azienda è stata letta almeno una volta (o non si riesce a leggerla). */
export const aspettaAzienda: RequestHandler = (_req, _res, next) => { void aziendaLetta().then(() => next()); };

const router: IRouter = Router();

router.use(healthRouter);
/* Prima di tutto il resto, l'azienda letta almeno una volta: la regola delle
 * vetture dell'azienda nell'AVM (lib/vetture-azienda.ts) la usano funzioni che
 * non leggono il database. Non ferma mai la richiesta. */
router.use(aspettaAzienda);
router.use(authRouter);
router.use(accountRouter); // sicurezza dell'account: ogni rotta chiede il login da sé
// le cron scrivono come «cron:<nome>» (PR 2.9); il segreto lo controlla ogni rotta
router.use("/cron", contestoCron);
router.use(cronRouter); // pubblico (webhook/job esterni)
router.use(argosWatchCronRouter); // pubblico (x-cron-secret): tick sorveglianza Argos
router.use(weatherCronRouter); // pubblico (x-cron-secret): istantanee meteo
router.use("/caronte", caronteRouter); // pubblico, prefisso /caronte: auth via Bearer CERBERO_API_KEY (validatore)
// pubblico, prefisso: auth via Bearer, la chiave del connettore della bigliettazione (impronta nel database, tappa 7.43)
router.use("/connettore-bigliettazione", connettoreBigliettazioneRouter);
router.use("/gtfs-rt", gtfsRtRouter); // pubblico (aggregatori infomobilità): key opzionale GTFS_RT_API_KEY
router.use(datiApertiRouter); // pubblico: GTFS e NeTEx a un indirizzo stabile, per il NAP (tappa 6.3)
router.use(networkShareRouter); // pubblico: mappa di rete condivisa via link
router.use(timetableMapShareRouter); // pubblico: MAPPA ORARI condivisa via link (/o/:token)

// ⛔ Tutto sotto qui richiede autenticazione + colonne tenant pronte
router.use(requireAuth);
router.use(ensureTenantMiddleware);
// RBAC centralizzato per dominio (analytics/fares/scheduling/network).
router.use(requirePermissionByPath);
// PR 3.3: una versione pubblicata di un programma (copia congelata, lib/versioni-pubblicate.ts)
// non si modifica da nessuna rotta di Planning Studio, nemmeno dall'amministratore
router.use(versioniInSolaLettura);

router.use(trafficRouter);
router.use(poiRouter);
router.use(populationRouter);
router.use(analysisRouter);
router.use(gtfsUploadRouter);
router.use(gtfsQueriesRouter);
router.use(gtfsAnalysisRouter);
router.use(gtfsTravelRouter);
router.use(adminRouter); // gate requireAdmin applicato dentro admin.ts (sync distruttivi)
router.use(scenariosRouter);
router.use(intermodalRouter);
router.use(intermodalOptimizerRouter);
router.use(intermodalDemandRouter);
router.use(argosContextRouter);
router.use(argosInsightsRouter);
router.use(argosTerritoryRouter);
router.use(argosWatchRouter);
router.use(siriRouter); // connettore AVM esterno (SIRI-VM): diagnostica + ingestione
router.use(avmStoriaRouter); // AVM: andamento dall'inizio dei dati e richieste a Mizar
router.use(lavoriRouter); // «I miei calcoli»: i calcoli in coda di chi chiede, e lo stop
router.use(serviceProgramRouter);
router.use(processReportRouter); // relazione di processo (dossier + documento)
router.use(driverShiftsRouter);
router.use(optimizerRuleProfilesRouter); // profili-regole riusabili ottimizzatore turni guida
router.use(clustersRouter);
router.use(coincidenceZonesRouter);
router.use(weatherRouter);
router.use(operationsRouter); // Sala Operativa: flotta live + puntualità (legge schema caronte)
router.use(esercizioRouter); // Consuntivo (4.5): giornate, esiti, giornale; area «Consuntivo»
router.use(timetablesRouter); // Stampa Orari: quadri di fermata + orari generali di linea (feed GTFS)
router.use(planningStudioTimetablesRouter); // Stampa Orari dal programma di esercizio Planning Studio (ps_*)
router.use(planningStudioEstimateRouter); // Stima istantanea risorse (vetture/ore) su corse reali e ipotetiche
router.use(anagraficaRouter); // Roster: anagrafica del personale (prima del tabellone: risponde a /roster/drivers)
router.use(rosterPubblicazioneRouter); // Roster: pubblicazione dei turni guida, il canale unico dallo Scheduling Engine
router.use(rosterRouter); // Roster: assegnazione turni guida al personale viaggiante
router.use(rosterRotazioniRouter); // Roster: rotazioni riposi (ciclo settimanale) + assistente CP-SAT
router.use(faresRouter);
router.use(faresMinOdRouter);
router.use(faresNodeAssignmentRouter);
router.use(faresPolimetricheRouter);
router.use(faresPolimetricheUfficialeRouter);
router.use(connettorePannelloRouter);
router.use(nccRouter); // NCC: noleggio con conducente, costi dei conducenti secondo il CCNL
router.use(depotsRouter);
router.use(deadheadsRouter);
router.use(deadheadArcsRouter);
router.use(aiRouter);
router.use(argosConsoleRouter); // la console di Argos (pagina /argos): squadra, esecuzioni, capacità
router.use(planningRouter);
router.use(territoryRouter);
router.use(schedulingProjectsRouter);
router.use(turniEsistentiRouter); // Fucina: import dei turni esistenti dal file dell'azienda (7.38)
router.use(scheduleSharesRouter);
router.use(planningStudioRouter);
router.use(planningStudioImportRouter);
router.use(planningStudioExportRouter); // export GTFS zip del programma (deliverable Regione/open data/AVM)
router.use(planningStudioClustersRouter);
router.use(planningStudioPeriodsRouter);
router.use(planningStudioTripsExtRouter);
router.use(planningStudioNetworkRouter);
router.use(planningStudioMaterializeRouter);
router.use(planningStudioValidityRouter);
router.use(planningStudioValidityCategoriesRouter);
router.use(planningStudioValidityUnitsRouter);
router.use(udpScenariRouter); // gli scenari della Fucina di un'UDP: anteprima ed eliminazione in blocco
router.use(nomeLineaNeiTurniRouter); // una linea rinominata: il nome nuovo nei turni salvati (solo l'etichetta)
router.use(orariNeiTurniRouter); // corse ritoccate in Planning Studio: gli orari di oggi nei turni salvati, senza rifarli
router.use(vettureNeiTurniRouter); // tipo di mezzo, pezzi e corse fra vetture nei turni salvati, senza rifarli
router.use(cambiNeiTurniRouter); // il cambio in linea fra due conducenti spostato a un'altra corsa, senza rifare il turno guida
router.use(prontoSchedulerRouter); // pronto per lo scheduler: i controlli prima del giro, e il riallineamento dell'UDP
router.use(sosteMinimeRouter); // la sosta minima al capolinea: della fermata, del nodo o del progetto
router.use(planningStudioCalendarRouter); // calendario aziendale + classificazione giorni (albero validità)
router.use(planningStudioZonesRouter); // zonizzazione: confini comunali + km sviluppati per comune
router.use(planningStudioHealthRouter); // controllo salute progetto (pre-flight di attivazione)
router.use(planningStudioRoundTripsRouter); // audit delle corse a giro (ritorno subito dopo l'arrivo dell'andata)
router.use(planningCompareRouter); // Planner Legacy: confronto tra due progetti Planning Studio

export default router;
