/**
 * NCC: il modulo di un servizio, nuovo o da correggere. Gli orari si scrivono
 * come ore:minuti; i tempi di pre turno, guida, altre mansioni e post turno
 * come durate. Il costo non si scrive: lo calcola l'API al salvataggio.
 */
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Save } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { bozzaDi, bozzaNuova, datiDaBozza, type BozzaServizio, type ConducenteNcc, type ServizioNcc } from "@/lib/ncc";
import { btn, btnPrimario, campo, etichetta, rileggi } from "./comune";

export function ServizioDialog({ aperto, mese, servizio, conducenti, onClose }: {
  aperto: boolean;
  mese: string;
  /** null: un servizio nuovo */
  servizio: ServizioNcc | null;
  conducenti: ConducenteNcc[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [b, setB] = useState<BozzaServizio>(() => bozzaNuova(mese, new Date()));
  const [errore, setErrore] = useState("");

  useEffect(() => {
    if (!aperto) return;
    setB(servizio ? bozzaDi(servizio) : bozzaNuova(mese, new Date()));
    setErrore("");
  }, [aperto, servizio, mese]);

  const salva = useMutation({
    mutationFn: async () => {
      const r = datiDaBozza(b);
      if (!r.ok) throw new Error(r.errore);
      return servizio
        ? apiFetch(`/api/ncc/servizi/${servizio.id}`, { method: "PUT", body: JSON.stringify(r.dati) })
        : apiFetch("/api/ncc/servizi", { method: "POST", body: JSON.stringify(r.dati) });
    },
    onSuccess: async () => {
      toast.success(servizio ? "Servizio corretto" : "Servizio aggiunto");
      await rileggi(qc);
      onClose();
    },
    onError: (e: Error) => setErrore(e.message),
  });

  const imposta = <K extends keyof BozzaServizio>(k: K, v: BozzaServizio[K]) => setB(x => ({ ...x, [k]: v }));
  /* nell'elenco i conducenti attivi, più quello del servizio anche se non lo è più */
  const scelta = conducenti.filter(c => c.attivo || c.id === b.conducenteId);
  const testo = (k: keyof BozzaServizio, nome: string, extra: { placeholder?: string; type?: string; disabled?: boolean } = {}) => (
    <label className="space-y-1 block">
      <span className={etichetta}>{nome}</span>
      <input className={campo} value={b[k] as string} onChange={e => imposta(k, e.target.value as never)} {...extra} />
    </label>
  );

  return (
    <Dialog open={aperto} onOpenChange={o => { if (!o && !salva.isPending) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{servizio ? "Correggi il servizio" : "Nuovo servizio"}</DialogTitle>
          <DialogDescription className="text-[12px]">
            Orari in ore:minuti (07:30); una fine prima dell'inizio è il giorno dopo. I tempi di lavoro come durate (1:30). Una giornata di un viaggio di più giorni non ha orari:
            vale 6h40 di lavoro più le quote orarie del CCNL.
            {servizio?.verificato && " Correggendolo, la verifica si toglie."}
          </DialogDescription>
        </DialogHeader>
        <form className="grid grid-cols-2 sm:grid-cols-4 gap-3" onSubmit={e => { e.preventDefault(); salva.mutate(); }}>
          {testo("data", "Data", { type: "date" })}
          <label className="space-y-1 block col-span-1 sm:col-span-2">
            <span className={etichetta}>Conducente</span>
            <select className={campo} value={b.conducenteId} onChange={e => imposta("conducenteId", e.target.value)}>
              <option value="">— scegli —</option>
              {scelta.map(c => <option key={c.id} value={c.id}>{c.nome}{c.attivo ? "" : " (non attivo)"}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-2 text-[12px] self-end pb-1.5">
            <input type="checkbox" checked={b.giornataViaggio} onChange={e => imposta("giornataViaggio", e.target.checked)} />
            Giornata di viaggio
          </label>
          <div className="col-span-2 sm:col-span-4">{testo("destinazione", "Destinazione", { placeholder: "il comune, o più comuni con «+»" })}</div>
          {testo("inizio", "Inizio", { type: "time", disabled: b.giornataViaggio })}
          {testo("fine", "Fine", { type: "time", disabled: b.giornataViaggio })}
          {testo("preTurno", "Pre turno", { placeholder: "0:15" })}
          {testo("guida", "Guida", { placeholder: "4:30" })}
          {testo("altreMansioni", "Altre mansioni", { placeholder: "0:00" })}
          {testo("postTurno", "Post turno", { placeholder: "0:05" })}
          {testo("pasti", "Pasti nel nastro", { type: "number" })}
          {testo("pastoRicevuta", "Ricevuta del pasto (€)", { placeholder: "solo con ricevuta" })}
          {testo("speseConRicevuta", "Spese con ricevuta (€)")}
          {testo("speseSenzaRicevuta", "Spese senza ricevuta (€)")}
          <div className="col-span-2">{testo("aziendaFatturatrice", "Azienda fatturatrice")}</div>
          <div className="col-span-2 sm:col-span-4">{testo("nota", "Nota")}</div>
          {errore && <p role="alert" className="col-span-2 sm:col-span-4 text-[12px] text-rose-300">{errore}</p>}
          <DialogFooter className="col-span-2 sm:col-span-4">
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
