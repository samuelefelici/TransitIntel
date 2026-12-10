/**
 * Il connettore della bigliettazione nella polimetrica (tappa 7.43): un
 * programmino per Windows, su un computer che vede il database della
 * bigliettazione, che alla richiesta legge la polimetrica e la manda qui.
 * Si crea e si scarica da qui (la chiave è scritta solo nel file), si vede
 * se è collegato, si chiede l'aggiornamento, lo si scollega.
 *
 * API: /api/fares/polimetriche/connettore (routes/connettore-bigliettazione.ts).
 */
import React from "react";
import { CheckCircle2, Download, Loader2, PlugZap, RefreshCw, Unplug, XCircle } from "lucide-react";
import { apiFetch, getApiBase } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import {
  connettorePronto, indirizzoDiCerbero, testoContatto, testoEsito, testoRichiesta, type StatoConnettore,
} from "@/lib/connettore-bigliettazione";

const MODELLO = `${import.meta.env.BASE_URL}strumenti/connettore-bigliettazione.ps1`;
const NOME_FILE = "connettore-bigliettazione.ps1";
const API = "/api/fares/polimetriche/connettore";

/** Rilegge lo stato: spesso mentre un aggiornamento è in corso, ogni tanto per sapere se è collegato. */
const OGNI_MS_IN_CORSO = 3_000;
const OGNI_MS = 20_000;

export function ConnettoreBigliettazione({ sistema, onAggiornata }: {
  /** il nome del sistema di bigliettazione, se l'azienda l'ha scritto */
  sistema: string;
  /** la polimetrica è arrivata: la pagina la rilegge */
  onAggiornata: () => void;
}) {
  const { toast } = useToast();
  const [stato, setStato] = React.useState<StatoConnettore | null | undefined>(undefined);
  const [errore, setErrore] = React.useState<string | null>(null);
  const [lavoro, setLavoro] = React.useState<"chiave" | "richiesta" | "togli" | null>(null);
  const [adesso, setAdesso] = React.useState(() => Date.now());
  const seguita = React.useRef<{ id: string; il: string } | null>(null); // l'aggiornamento che si sta seguendo

  const leggi = React.useCallback(async () => {
    try {
      const { connettore } = await apiFetch<{ connettore: StatoConnettore | null }>(API);
      setStato(connettore);
      setAdesso(Date.now());
      setErrore(null);
    } catch (e: any) {
      setErrore(e?.message || "Stato del connettore non leggibile");
    }
  }, []);
  React.useEffect(() => { void leggi(); }, [leggi]);

  const caricato = stato !== undefined;
  const inCorso = !!stato?.richiesta;
  React.useEffect(() => {
    if (!caricato) return;
    const t = window.setInterval(() => { void leggi(); }, inCorso ? OGNI_MS_IN_CORSO : OGNI_MS);
    return () => window.clearInterval(t);
  }, [leggi, inCorso, caricato]);

  /*
   * Si segue l'aggiornamento in corso, anche chiesto da altri o prima di aprire
   * la pagina; quando finisce si dice com'è andato. Se si chiude senza un esito
   * nuovo (una chiave nuova lo annulla) non si dice niente.
   */
  React.useEffect(() => {
    if (stato?.richiesta) { seguita.current = { id: stato.richiesta.id, il: stato.richiesta.il }; return; }
    const finita = seguita.current;
    seguita.current = null;
    if (!stato?.esito || !finita || new Date(stato.esito.il) < new Date(finita.il)) return;
    if (stato.esito.esito === "ok") {
      toast({ title: "Polimetrica aggiornata dalla bigliettazione", description: stato.esito.testo ?? undefined });
      onAggiornata();
    } else {
      toast({ title: "Aggiornamento non riuscito", description: stato.esito.testo ?? undefined, variant: "destructive" });
    }
  }, [stato, toast, onAggiornata]);

  /* una chiave nuova e il file che la contiene; la chiave di prima smette di valere */
  const scarica = async () => {
    if (stato && !window.confirm("Scaricare un connettore nuovo? Quello già installato smette di funzionare finché non lanci il nuovo file sul suo computer.")) return;
    setLavoro("chiave");
    try {
      const r = await fetch(MODELLO, { cache: "no-store" });
      if (!r.ok) throw new Error("Il file del connettore non si scarica: ricarica la pagina e riprova");
      const modello = await r.text();
      const { chiave } = await apiFetch<{ chiave: string }>(`${API}/chiave`, { method: "POST" });
      const pronto = connettorePronto(modello, indirizzoDiCerbero(getApiBase(), window.location.origin), chiave);
      /* col BOM: Windows PowerShell legge bene le lettere accentate */
      const url = URL.createObjectURL(new Blob(["﻿", pronto], { type: "application/octet-stream" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = NOME_FILE;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast({ title: "Connettore scaricato", description: "Ora lancialo sul computer che vede il database della bigliettazione." });
      await leggi();
    } catch (e: any) {
      toast({ title: "Connettore non creato", description: e?.message || "Errore", variant: "destructive" });
    } finally {
      setLavoro(null);
    }
  };

  const aggiorna = async () => {
    setLavoro("richiesta");
    try {
      await apiFetch<{ id: string }>(`${API}/richiesta`, { method: "POST" });
      await leggi();
    } catch (e: any) {
      toast({ title: "Aggiornamento non chiesto", description: e?.message || "Errore", variant: "destructive" });
    } finally {
      setLavoro(null);
    }
  };

  const togli = async () => {
    if (!window.confirm("Scollegare il connettore? La sua chiave smette di valere. Sul computer dove gira si toglie lanciandolo con -Disinstalla.")) return;
    setLavoro("togli");
    try {
      await apiFetch(API, { method: "DELETE" });
      await leggi();
    } catch (e: any) {
      toast({ title: "Non riuscito", description: e?.message || "Errore", variant: "destructive" });
    } finally {
      setLavoro(null);
    }
  };

  if (stato === undefined) {
    return errore ? <p role="alert" className="text-[12px] text-red-300">{errore}</p> : null;
  }

  const richiesta = stato ? testoRichiesta(stato) : null;
  const esito = stato ? testoEsito(stato) : null;

  return (
    <div className="rounded-lg border border-emerald-800/40 bg-emerald-950/40 p-2.5 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <PlugZap className="w-4 h-4 text-emerald-400/70" />
        <p className="text-[12px] text-emerald-100 font-medium">Connettore della bigliettazione{sistema ? ` (${sistema})` : ""}</p>
        {stato && (
          <span className={`text-[10px] px-2 py-0.5 rounded-full border ${stato.collegato ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-200" : "border-amber-400/40 bg-amber-500/10 text-amber-200"}`}>
            {stato.collegato ? "collegato" : "non collegato"}
          </span>
        )}
        <div className="ml-auto flex flex-wrap gap-1.5">
          {stato && (
            <button type="button" onClick={aggiorna} disabled={!!lavoro || inCorso}
              title={stato.collegato ? "Il connettore legge la polimetrica dalla bigliettazione e la carica qui, al posto di quella di adesso." : "Il connettore non è collegato: l'aggiornamento parte appena si fa sentire."}
              className="text-[12px] px-3 py-1.5 rounded-lg bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400 disabled:opacity-40 flex items-center gap-1.5">
              {lavoro === "richiesta" || inCorso ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              Aggiorna dalla bigliettazione
            </button>
          )}
          <button type="button" onClick={scarica} disabled={!!lavoro}
            className={`text-[12px] px-3 py-1.5 rounded-lg flex items-center gap-1.5 disabled:opacity-40 ${stato ? "border border-emerald-700/50 text-emerald-200 hover:bg-emerald-500/10" : "bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400"}`}>
            {lavoro === "chiave" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            {stato ? "Scarica di nuovo" : "Crea il connettore"}
          </button>
          {stato && (
            <button type="button" onClick={togli} disabled={!!lavoro}
              className="text-[11px] px-2 py-1 rounded-lg border border-red-500/30 text-red-300/80 hover:bg-red-500/10 disabled:opacity-40 flex items-center gap-1">
              <Unplug className="w-3 h-3" /> Scollega
            </button>
          )}
        </div>
      </div>

      {stato ? (
        <div className="text-[11px] text-emerald-300/80 space-y-1" aria-live="polite">
          <p>{testoContatto(stato, adesso)}</p>
          {richiesta && <p className="text-emerald-100 flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" />{richiesta}</p>}
          {!richiesta && esito && (
            <p className={`flex items-start gap-1.5 ${stato.esito?.esito === "ok" ? "text-emerald-200" : "text-red-300"}`}>
              {stato.esito?.esito === "ok" ? <CheckCircle2 className="w-3 h-3 mt-0.5 shrink-0" /> : <XCircle className="w-3 h-3 mt-0.5 shrink-0" />}
              {esito}
            </p>
          )}
        </div>
      ) : (
        <p className="text-[11px] text-emerald-300/80 max-w-3xl">
          Senza file: un programmino per Windows, su un computer dell'azienda che vede il database della bigliettazione, legge la
          polimetrica quando premi «Aggiorna dalla bigliettazione» e la manda qui. Fa solo letture, e sempre le stesse due.
        </p>
      )}

      <details className="text-[11px] text-emerald-300/70" open={!stato?.vistoIl}>
        <summary className="cursor-pointer select-none w-fit hover:text-emerald-200">Come si installa</summary>
        <ol className="mt-1.5 list-decimal pl-4 space-y-1 max-w-3xl">
          <li>«{stato ? "Scarica di nuovo" : "Crea il connettore"}» scarica <span className="font-mono">{NOME_FILE}</span>: salvalo sul computer da cui entri nel database con SQL Server Management Studio. Dentro c'è la chiave del connettore: non passarlo ad altri.</li>
          <li>Tasto destro sul file › «Esegui con PowerShell». Chiede il server e il database, e come entri (utente di Windows, oppure utente e password di SQL Server), poi prova a leggere.</li>
          <li>Se la prova va, si installa: gira nascosto e riparte da solo a ogni accesso a Windows di quell'utente. La password e la chiave restano protette da Windows su quel computer, non nel file.</li>
        </ol>
        <p className="mt-1.5 max-w-3xl">Perché l'aggiornamento parta, quel computer deve essere acceso con l'utente entrato in Windows. Se le tabelle del database sono diverse da quelle attese, lanciandolo a mano scrive sul Desktop <span className="font-mono">struttura.txt</span>, con i soli nomi delle colonne: mandalo a chi segue Cerbero.</p>
      </details>
    </div>
  );
}
