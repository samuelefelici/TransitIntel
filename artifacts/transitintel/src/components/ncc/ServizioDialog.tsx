/**
 * NCC: il modulo di un servizio, nuovo o da correggere, e dei viaggi di più
 * giorni. Gli orari si scrivono come ore:minuti; i tempi di pre turno, guida,
 * altre mansioni e post turno come durate. Il costo non si scrive: lo calcola
 * l'API al salvataggio.
 *
 * Tre modi:
 *   - un servizio di un giorno (nuovo o da correggere);
 *   - un viaggio di più giorni: partenza e rientro, conducente, destinazione,
 *     azienda. Un servizio nuovo con «Rientro il» dopo la partenza lo diventa;
 *     da una sua giornata, «Modifica il viaggio intero»;
 *   - una giornata di un viaggio: pasto, spese e nota di quel giorno.
 * Il consuntivo di un incarico del calendario (NCC 6/6) è uno dei primi due,
 * compilato dalla prenotazione, col conducente dell'incarico che non si
 * cambia: l'API lo lega all'incarico (incaricoId).
 */
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarRange, Loader2, Save } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  bozzaDi, bozzaNuova, datiDaBozza, eViaggio, giorniTra, giorno, viaggioDaBozza,
  type BozzaServizio, type ConducenteNcc, type ServizioNcc, type ViaggioNcc,
} from "@/lib/ncc";
import { btn, btnPrimario, campo, etichetta, rileggi } from "./comune";

type Modo = "servizio" | "viaggio" | "giorno";

/** Il consuntivo nuovo di un incarico: il modulo già compilato e di chi è. */
export interface ConsuntivoDaScrivere {
  incaricoId: string;
  bozza: BozzaServizio;
  /** «Rossi Mario · Gita al lago, 12/05» */
  descrizione: string;
}

export function ServizioDialog({ aperto, mese, servizio, viaggio, conducenti, consuntivo = null, onClose }: {
  aperto: boolean;
  mese: string;
  /** null: un servizio (o un viaggio) nuovo */
  servizio: ServizioNcc | null;
  /** il viaggio di cui `servizio` è una giornata */
  viaggio: ViaggioNcc | null;
  conducenti: Pick<ConducenteNcc, "id" | "nome" | "attivo">[];
  /** il consuntivo di un incarico del calendario (con `servizio` null) */
  consuntivo?: ConsuntivoDaScrivere | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [b, setB] = useState<BozzaServizio>(() => bozzaNuova(mese, new Date()));
  const [errore, setErrore] = useState("");
  /* da una giornata di un viaggio: si sta modificando il viaggio intero */
  const [intero, setIntero] = useState(false);

  useEffect(() => {
    if (!aperto) return;
    setB(servizio ? bozzaDi(servizio) : consuntivo ? consuntivo.bozza : bozzaNuova(mese, new Date()));
    setErrore("");
    setIntero(false);
  }, [aperto, servizio, mese, consuntivo]);

  const modo: Modo = servizio?.viaggioId ? (intero ? "viaggio" : "giorno") : !servizio && eViaggio(b) ? "viaggio" : "servizio";
  /* il consuntivo di un incarico: il conducente è quello dell'incarico */
  const dellIncarico = !!consuntivo || !!servizio?.incaricoId;
  const legame = consuntivo ? { incaricoId: consuntivo.incaricoId } : {};

  const apriIntero = () => {
    if (!viaggio) return;
    setB(x => ({ ...x, data: viaggio.dal, fino: viaggio.al }));
    setErrore("");
    setIntero(true);
  };

  const salva = useMutation({
    mutationFn: async () => {
      if (modo === "viaggio") {
        const r = viaggioDaBozza(b);
        if (!r.ok) throw new Error(r.errore);
        /* cambiando il viaggio, le giornate nuove partono senza nota: quella di ogni giornata resta sua */
        return servizio?.viaggioId
          ? apiFetch(`/api/ncc/viaggi/${servizio.viaggioId}`, { method: "PUT", body: JSON.stringify({ ...r.viaggio, nota: "" }) })
          : apiFetch("/api/ncc/viaggi", { method: "POST", body: JSON.stringify({ ...r.viaggio, ...legame }) });
      }
      const r = datiDaBozza(b);
      if (!r.ok) throw new Error(r.errore);
      return servizio
        ? apiFetch(`/api/ncc/servizi/${servizio.id}`, { method: "PUT", body: JSON.stringify(r.dati) })
        : apiFetch("/api/ncc/servizi", { method: "POST", body: JSON.stringify({ ...r.dati, ...legame }) });
    },
    onSuccess: async () => {
      toast.success(consuntivo ? "Consuntivo scritto: il margine si aggiorna nel calendario" : modo === "viaggio"
        ? (servizio ? "Viaggio cambiato" : `Viaggio aggiunto: ${giorniTra(b.data, b.fino)} giornate`)
        : modo === "giorno" ? "Giornata corretta" : servizio ? "Servizio corretto" : "Servizio aggiunto");
      await rileggi(qc);
      onClose();
    },
    onError: (e: Error) => setErrore(e.message),
  });

  const imposta = <K extends keyof BozzaServizio>(k: K, v: BozzaServizio[K]) => setB(x => ({ ...x, [k]: v }));
  /* nell'elenco i conducenti attivi, più quello del servizio anche se non lo è più */
  const scelta = conducenti.filter(c => c.attivo || c.id === b.conducenteId);
  /* in una giornata di un viaggio, date, conducente, destinazione e azienda sono del viaggio */
  const delViaggio = modo === "giorno";
  const testo = (k: keyof BozzaServizio, nome: string, extra: { placeholder?: string; type?: string; disabled?: boolean } = {}) => (
    <label className="space-y-1 block">
      <span className={etichetta}>{nome}</span>
      <input className={campo} value={b[k] as string} onChange={e => imposta(k, e.target.value as never)} {...extra} />
    </label>
  );
  const giorni = eViaggio(b) ? giorniTra(b.data, b.fino) : 0;
  const titolo = consuntivo ? (modo === "viaggio" ? "Consuntivo: un viaggio di più giorni" : "Consuntivo del servizio")
    : modo === "viaggio" ? (servizio ? "Modifica il viaggio" : "Nuovo viaggio di più giorni")
    : modo === "giorno" ? "Correggi la giornata del viaggio" : servizio ? "Correggi il servizio" : "Nuovo servizio";

  return (
    <Dialog open={aperto} onOpenChange={o => { if (!o && !salva.isPending) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{titolo}</DialogTitle>
          <DialogDescription className="text-[12px]">
            {consuntivo && <>{consuntivo.descrizione}: scrivi i dati effettivi. Il conducente è quello dell'incarico.{" "}</>}
            {!consuntivo && servizio?.incaricoId && <>È il consuntivo di un incarico del calendario: il conducente resta quello dell'incarico.{" "}</>}
            {modo === "viaggio" ? (
              <>Ogni giorno, la partenza e il rientro compresi, è una giornata convenzionale del CCNL: 6h40 di lavoro più le quote orarie,
                con l'indennità di noleggio della giornata e la trasferta. Pasto e spese si scrivono dopo, giornata per giornata.
                {servizio && " Le giornate che restano tengono pasto, spese e nota; quelle fuori dalle date nuove si tolgono."}</>
            ) : modo === "giorno" ? (
              <>Una giornata del viaggio{viaggio ? ` dal ${giorno(viaggio.dal)} al ${giorno(viaggio.al)}` : ""}: qui si scrivono pasto, spese e nota del giorno.
                Date, conducente e destinazione sono del viaggio intero.</>
            ) : (
              <>Orari in ore:minuti (07:30); una fine prima dell'inizio è il giorno dopo. I tempi di lavoro come durate (1:30).
                {!servizio && " Per un viaggio di più giorni, scegli anche il giorno del rientro."}</>
            )}
            {servizio?.verificato && " Correggendolo, la verifica si toglie."}
          </DialogDescription>
        </DialogHeader>
        <form className="grid grid-cols-2 sm:grid-cols-4 gap-3" onSubmit={e => { e.preventDefault(); salva.mutate(); }}>
          {testo("data", modo === "servizio" ? "Data" : modo === "giorno" ? "Giorno" : "Partenza", { type: "date", disabled: delViaggio })}
          {(modo === "viaggio" || !servizio) && testo("fino", "Rientro il (più giorni)", { type: "date" })}
          {delViaggio && <div className="text-[12px] self-end pb-1.5 text-muted-foreground">{viaggio ? `${viaggio.giorni} giornate` : ""}</div>}
          <label className="space-y-1 block col-span-2">
            <span className={etichetta}>Conducente</span>
            <select className={campo} value={b.conducenteId} disabled={delViaggio || dellIncarico} onChange={e => imposta("conducenteId", e.target.value)}>
              <option value="">— scegli —</option>
              {scelta.map(c => <option key={c.id} value={c.id}>{c.nome}{c.attivo ? "" : " (non attivo)"}</option>)}
            </select>
          </label>
          {modo === "servizio" && (
            <label className="flex items-center gap-2 text-[12px] self-end pb-1.5 col-span-2 sm:col-span-4">
              <input type="checkbox" checked={b.giornataViaggio} onChange={e => imposta("giornataViaggio", e.target.checked)} />
              Giornata di viaggio senza orari (6h40 convenzionali più le quote orarie)
            </label>
          )}
          <div className="col-span-2 sm:col-span-4">{testo("destinazione", "Destinazione", { placeholder: "il comune, o più comuni con «+»", disabled: delViaggio })}</div>

          {modo === "servizio" && (
            <>
              {testo("inizio", "Inizio", { type: "time", disabled: b.giornataViaggio })}
              {testo("fine", "Fine", { type: "time", disabled: b.giornataViaggio })}
              {testo("preTurno", "Pre turno", { placeholder: "0:15" })}
              {testo("guida", "Guida", { placeholder: "4:30" })}
              {testo("altreMansioni", "Altre mansioni", { placeholder: "0:00" })}
              {testo("postTurno", "Post turno", { placeholder: "0:05" })}
            </>
          )}
          {modo !== "viaggio" && (
            <>
              {testo("pasti", "Pasti nel nastro", { type: "number", disabled: delViaggio })}
              {testo("pastoRicevuta", "Ricevuta del pasto (€)", { placeholder: "solo con ricevuta" })}
              {testo("speseConRicevuta", "Spese con ricevuta (€)")}
              {testo("speseSenzaRicevuta", "Spese senza ricevuta (€)")}
            </>
          )}
          <div className="col-span-2">{testo("aziendaFatturatrice", "Azienda fatturatrice", { disabled: delViaggio })}</div>
          {!(modo === "viaggio" && servizio) && (
            <div className="col-span-2 sm:col-span-4">{testo("nota", modo === "viaggio" ? "Nota (su ogni giornata)" : "Nota")}</div>
          )}
          {modo === "viaggio" && giorni > 0 && (
            <p className="col-span-2 sm:col-span-4 text-[12px] text-sky-200">
              <CalendarRange className="w-3.5 h-3.5 inline -mt-0.5" /> {giorni} giornate, dal {giorno(b.data)} al {giorno(b.fino)}: ognuna conta nel suo mese.
            </p>
          )}
          {errore && <p role="alert" className="col-span-2 sm:col-span-4 text-[12px] text-rose-300">{errore}</p>}
          <DialogFooter className="col-span-2 sm:col-span-4 gap-2">
            {modo === "giorno" && viaggio && (
              <button type="button" className={`${btn} sm:mr-auto`} onClick={apriIntero} disabled={salva.isPending}>
                <CalendarRange className="w-3.5 h-3.5" /> Modifica il viaggio intero
              </button>
            )}
            <button type="button" className={btn} onClick={onClose} disabled={salva.isPending}>Annulla</button>
            <button type="submit" className={btnPrimario} disabled={salva.isPending}>
              {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Salva
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
