/**
 * NCC: le tariffe e le regole del costo, per data di validità. Il costo di
 * un servizio usa l'insieme in vigore il giorno del servizio; nei mesi aperti
 * una correzione vale subito, nei mesi chiusi no (i costi sono congelati).
 * Le cambia solo l'amministratore; gli altri le leggono.
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, CopyPlus, Loader2, Plus, Save, Trash2, X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { bozzaTariffe, perSalvare, tariffeDaBozza, type BozzaTariffe, type ParametriNcc } from "@/lib/ncc";
import { CHIAVE, btn, btnPericolo, btnPrimario, campo, campoStretto, etichetta, rileggi } from "./comune";

const data = (iso: string) => iso.split("-").reverse().join("/");
const oggi = () => new Date().toISOString().slice(0, 10);

export function Tariffe() {
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const risposta = useQuery({
    queryKey: [...CHIAVE, "parametri"],
    queryFn: () => apiFetch<{ parametri: ParametriNcc[]; modello: ParametriNcc }>("/api/ncc/parametri"),
  });
  const versioni = risposta.data?.parametri ?? [];
  /* la versione mostrata: quella scelta, o quella in vigore oggi, o la prima */
  const [scelta, setScelta] = useState<string | null>(null);
  const [nuova, setNuova] = useState<BozzaTariffe | null>(null);
  const inVigore = useMemo(() => [...versioni].reverse().find(v => v.validoDal <= oggi())?.validoDal ?? versioni[0]?.validoDal ?? null, [versioni]);
  const mostrata = versioni.find(v => v.validoDal === (scelta ?? inVigore)) ?? null;
  const [b, setB] = useState<BozzaTariffe | null>(null);
  const [errore, setErrore] = useState("");
  useEffect(() => { setB(mostrata ? bozzaTariffe(mostrata) : null); setErrore(""); }, [mostrata]);
  const bozza = nuova ?? b;

  const salva = useMutation({
    mutationFn: async () => {
      const r = tariffeDaBozza(bozza!);
      if (!r.ok) throw new Error(r.errore);
      await apiFetch(`/api/ncc/parametri/${r.parametri.validoDal}`, { method: "PUT", body: JSON.stringify(perSalvare(r.parametri)) });
      return r.parametri.validoDal;
    },
    onSuccess: async (dal) => { toast.success(`Tariffe dal ${data(dal)} salvate`); setNuova(null); setScelta(dal); await rileggi(qc); },
    onError: (e: Error) => setErrore(e.message),
  });
  const cancella = useMutation({
    mutationFn: (dal: string) => apiFetch(`/api/ncc/parametri/${dal}`, { method: "DELETE" }),
    onSuccess: async () => { toast.success("Tariffe tolte"); setScelta(null); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (risposta.isLoading) return <p className="text-[12px] text-muted-foreground">Carico le tariffe…</p>;
  if (risposta.error) return <p className="text-[12px] text-rose-300">{(risposta.error as Error).message}</p>;

  const imposta = (k: keyof BozzaTariffe, v: string) => {
    if (nuova) setNuova({ ...nuova, [k]: v }); else if (b) setB({ ...b, [k]: v });
  };
  const impostaFasce = (fasce: BozzaTariffe["fasce"]) => { if (nuova) setNuova({ ...nuova, fasce }); else if (b) setB({ ...b, fasce }); };
  const sola = !isAdmin;
  const casella = (k: Exclude<keyof BozzaTariffe, "fasce">, nome: string, aiuto?: string, extra: { type?: string; placeholder?: string } = {}) => (
    <label className="space-y-1 block">
      <span className={etichetta}>{nome}</span>
      <input className={campo} value={bozza![k]} disabled={sola} onChange={e => imposta(k, e.target.value)} {...extra} />
      {aiuto && <span className="text-[10px] text-muted-foreground block leading-tight">{aiuto}</span>}
    </label>
  );

  return (
    <div className="space-y-4">
      <p className="text-[12px] text-muted-foreground max-w-3xl">
        Il costo di un servizio usa le tariffe in vigore quel giorno. Una correzione vale subito per i mesi aperti; i mesi chiusi restano come sono.
        {sola && " Le tariffe le cambia l'amministratore."}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {versioni.map(v => (
          <button key={v.validoDal} onClick={() => { setNuova(null); setScelta(v.validoDal); }}
            className={`px-2.5 py-1 rounded-full text-[11px] border ${!nuova && mostrata?.validoDal === v.validoDal ? "border-violet-400 bg-violet-500/15" : "border-border/40 hover:bg-white/5"}`}>
            dal {data(v.validoDal)}{v.validoDal === inVigore ? " · in vigore" : ""}{v.problemi?.length ? " ⚠" : ""}
          </button>
        ))}
        {isAdmin && !nuova && (
          <button className={btn} onClick={() => {
            /* le prime partono dalla data del modello, così coprono anche i servizi già fatti (l'import);
             * le successive da oggi, e la data si cambia */
            const base = mostrata ?? risposta.data!.modello;
            setNuova({ ...bozzaTariffe(base), validoDal: mostrata ? oggi() : base.validoDal });
            setErrore("");
          }}>
            {mostrata ? <><CopyPlus className="w-3.5 h-3.5" /> Nuove tariffe da una data</> : <><Plus className="w-3.5 h-3.5" /> Prime tariffe (dalle regole del CCNL)</>}
          </button>
        )}
      </div>

      {!bozza && (
        <p className="text-[12px] text-amber-200 border border-amber-500/30 bg-amber-500/10 rounded-lg px-3 py-2">
          <AlertTriangle className="w-3.5 h-3.5 inline -mt-0.5" /> Nessuna tariffa: i costi dei servizi sono a zero.
          {isAdmin ? " Le prime partono dalle regole del CCNL: mancano la provincia della sede, il patrono e gli importi dell'azienda." : " Le inserisce l'amministratore."}
        </p>
      )}

      {mostrata?.problemi?.length && !nuova ? (
        <ul className="text-[12px] text-amber-200 list-disc pl-5">{mostrata.problemi.map(p => <li key={p}>{p}</li>)}</ul>
      ) : null}

      {bozza && (
        <form className="space-y-4" onSubmit={e => { e.preventDefault(); setErrore(""); salva.mutate(); }}>
          <fieldset className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <legend className="text-[12px] font-semibold mb-1">Validità e sede</legend>
            <label className="space-y-1 block">
              <span className={etichetta}>Valgono dal</span>
              <input type="date" className={campo} value={bozza.validoDal} disabled={!nuova} onChange={e => imposta("validoDal", e.target.value)} />
            </label>
            {casella("provinciaSede", "Provincia della sede", "l'inoperoso di chi non ha ancora la residenza di servizio")}
            {casella("patrono", "Patrono della sede", "giorno/mese, festivo come le festività (CCNL art. 29)", { placeholder: "GG/MM" })}
          </fieldset>
          <fieldset className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <legend className="text-[12px] font-semibold mb-1">Lavoro (CCNL artt. 20, 26, 28)</legend>
            {casella("tariffaOraria", "Tariffa oraria (€)", "retribuzione oraria del lavoro ordinario")}
            {casella("maggiorazioneFestivo", "Maggiorazione festiva (%)")}
            {casella("maggiorazioneNotturno", "Maggiorazione notturna (%)", "non si somma alla festiva")}
            {casella("maggiorazioneSupplementare", "Supplementari del part-time (%)", "oltre la sua quota di 6h40 al giorno")}
            {casella("notturnoDalle", "Notturno dalle", undefined, { type: "time" })}
            {casella("notturnoAlle", "Notturno alle", undefined, { type: "time" })}
            {casella("inoperosoInProvincia", "Inoperoso in provincia (%)", "quota del tempo inoperoso che conta come lavoro, nella provincia della residenza del conducente")}
            {casella("inoperosoFuoriProvincia", "Inoperoso fuori provincia (%)")}
            {casella("minutiPerPasto", "Durata del pasto", "non è lavoro (ore:minuti)")}
          </fieldset>
          <fieldset className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <legend className="text-[12px] font-semibold mb-1">Indennità e rimborsi dell'azienda</legend>
            {casella("trasferta", "Trasferta (€ a servizio)", "a chi ha la residenza di servizio fuori dalla sede, anche per ogni giornata di viaggio")}
            {casella("pastoMassimo", "Pasto, massimo rimborsato (€)", "solo con la ricevuta")}
            <div className="col-span-2 space-y-1">
              <span className={etichetta}>Indennità di noleggio, per fasce d'impegno (nastro)</span>
              {bozza.fasce.map((f, i) => (
                <div key={i} className="flex items-center gap-2 text-[12px]">
                  <span className="w-20 text-muted-foreground">{i === bozza.fasce.length - 1 && !f.finoOre ? "oltre" : "fino a ore"}</span>
                  <input className={`${campoStretto} w-20`} value={f.finoOre} disabled={sola} aria-label={`Fascia ${i + 1}: fino a ore`}
                    onChange={e => impostaFasce(bozza.fasce.map((x, j) => (j === i ? { ...x, finoOre: e.target.value } : x)))} />
                  <span>€</span>
                  <input className={`${campoStretto} w-24`} value={f.euro} disabled={sola} aria-label={`Fascia ${i + 1}: euro`}
                    onChange={e => impostaFasce(bozza.fasce.map((x, j) => (j === i ? { ...x, euro: e.target.value } : x)))} />
                  {!sola && bozza.fasce.length > 1 && (
                    <button type="button" className="p-1 rounded hover:bg-white/10" aria-label={`Togli la fascia ${i + 1}`}
                      onClick={() => impostaFasce(bozza.fasce.filter((_, j) => j !== i))}><X className="w-3.5 h-3.5" /></button>
                  )}
                </div>
              ))}
              {!sola && bozza.fasce.length < 10 && (
                <button type="button" className={btn} onClick={() => impostaFasce([...bozza.fasce.slice(0, -1), { finoOre: "", euro: "" }, ...bozza.fasce.slice(-1)])}>
                  <Plus className="w-3.5 h-3.5" /> Fascia
                </button>
              )}
              <span className="text-[10px] text-muted-foreground block">L'ultima fascia senza ore vale per ogni impegno oltre la penultima.</span>
            </div>
          </fieldset>
          <fieldset className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <legend className="text-[12px] font-semibold mb-1">Giornata di un viaggio di più giorni (CCNL art. 26 A)</legend>
            {casella("viaggioMinuti", "Lavoro convenzionale", "ore:minuti a giornata (6:40)")}
            {casella("viaggioQuote", "Quote orarie in più")}
            {casella("viaggioMaggiorazione", "Maggiorazione delle quote (%)")}
            {casella("viaggioIndennita", "Indennità di noleggio della giornata (€)")}
          </fieldset>
          {errore && <p role="alert" className="text-[12px] text-rose-300">{errore}</p>}
          {isAdmin && (
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={btnPrimario} disabled={salva.isPending}>
                {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                {nuova ? " Salva le nuove tariffe" : " Salva le correzioni"}
              </button>
              {nuova && <button type="button" className={btn} onClick={() => { setNuova(null); setErrore(""); }}>Annulla</button>}
              {!nuova && mostrata && (
                <button type="button" className={btnPericolo} disabled={cancella.isPending}
                  onClick={() => { if (confirm(`Togliere le tariffe dal ${data(mostrata.validoDal)}? I servizi di quei giorni useranno le tariffe precedenti, o nessuna.`)) cancella.mutate(mostrata.validoDal); }}>
                  <Trash2 className="w-3.5 h-3.5" /> Togli
                </button>
              )}
            </div>
          )}
        </form>
      )}
    </div>
  );
}
