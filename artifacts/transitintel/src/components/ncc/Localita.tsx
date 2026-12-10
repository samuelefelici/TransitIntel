/**
 * NCC: le destinazioni come le scrive l'azienda (frazioni, nomi brevi, comuni
 * soppressi, luoghi all'estero) e il comune a cui corrispondono. La provincia
 * decide l'inoperoso: nella provincia della residenza di servizio del
 * conducente o fuori. I comuni italiani si
 * riconoscono da soli; qui si aggiunge quello che l'elenco non conosce.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { SeScrive } from "@/hooks/use-sola-lettura";
import type { LocalitaNcc, Luogo } from "@/lib/ncc";
import { CHIAVE, btnPrimario, campo, etichetta, rileggi, tabella, td, th } from "./comune";

const VUOTA = { testo: "", comune: "", provincia: "", nota: "" };

export function Localita({ daScegliere }: { daScegliere: string | null }) {
  const qc = useQueryClient();
  const [b, setB] = useState(VUOTA);
  useEffect(() => { if (daScegliere !== null) setB({ ...VUOTA, testo: daScegliere }); }, [daScegliere]);
  const cerca = b.comune.trim();

  const elenco = useQuery({ queryKey: [...CHIAVE, "localita"], queryFn: () => apiFetch<{ localita: LocalitaNcc[] }>("/api/ncc/localita").then(r => r.localita) });
  const comuni = useQuery({
    queryKey: [...CHIAVE, "comuni", cerca], enabled: cerca.length >= 2, staleTime: 60_000,
    queryFn: () => apiFetch<{ comuni: Luogo[] }>(`/api/ncc/comuni?q=${encodeURIComponent(cerca)}`).then(r => r.comuni),
  });

  const salva = useMutation({
    mutationFn: () => apiFetch("/api/ncc/localita", { method: "PUT", body: JSON.stringify({ ...b, provincia: b.provincia.toUpperCase() }) }),
    onSuccess: async () => { toast.success(`«${b.testo}» → ${b.comune} (${b.provincia.toUpperCase()})`); setB(VUOTA); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });
  const cancella = useMutation({
    mutationFn: (chiave: string) => apiFetch(`/api/ncc/localita/${encodeURIComponent(chiave)}`, { method: "DELETE" }),
    onSuccess: async () => { toast.success("Località tolta"); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  const pronto = b.testo.trim() && b.comune.trim() && /^[A-Za-z]{2}$/.test(b.provincia.trim());
  return (
    <div className="space-y-4">
      <p className="text-[12px] text-muted-foreground max-w-3xl">
        Le destinazioni che l'elenco dei comuni non riconosce da solo: una frazione, un nome abbreviato, un comune soppresso, un luogo all'estero
        (provincia «EE»: sempre fuori provincia). Il costo dei servizi si ricalcola subito, nei mesi aperti.
      </p>
      <form className="grid grid-cols-1 sm:grid-cols-[1.2fr_1.2fr_0.5fr_1.2fr_auto] gap-2 items-end" onSubmit={e => { e.preventDefault(); if (pronto) salva.mutate(); }}>
        <label className="space-y-1 block"><span className={etichetta}>Come la scrive l'azienda</span>
          <input className={campo} value={b.testo} onChange={e => setB({ ...b, testo: e.target.value })} maxLength={200} />
        </label>
        <label className="space-y-1 block"><span className={etichetta}>Comune (cerca nell'elenco)</span>
          <input className={campo} list="ncc-comuni" value={b.comune} maxLength={120}
            onChange={e => {
              /* scegliendo un suggerimento («Comune (PR)») arriva anche la provincia */
              const v = e.target.value;
              const scelto = (comuni.data ?? []).find(c => `${c.comune} (${c.provincia})` === v);
              setB(x => scelto ? { ...x, comune: scelto.comune, provincia: scelto.provincia } : { ...x, comune: v });
            }} />
          <datalist id="ncc-comuni">{(comuni.data ?? []).map(c => <option key={`${c.comune}-${c.provincia}`} value={`${c.comune} (${c.provincia})`} />)}</datalist>
        </label>
        <label className="space-y-1 block"><span className={etichetta}>Provincia</span>
          <input className={`${campo} uppercase`} value={b.provincia} onChange={e => setB({ ...b, provincia: e.target.value.slice(0, 2) })} placeholder="sigla" />
        </label>
        <label className="space-y-1 block"><span className={etichetta}>Nota</span>
          <input className={campo} value={b.nota} onChange={e => setB({ ...b, nota: e.target.value })} placeholder="frazione, comune soppresso…" maxLength={200} />
        </label>
        <SeScrive>
          <button type="submit" className={btnPrimario} disabled={!pronto || salva.isPending}>
            {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Salva
          </button>
        </SeScrive>
      </form>

      {elenco.error && <p className="text-[12px] text-rose-300">{(elenco.error as Error).message}</p>}
      {(elenco.data ?? []).length > 0 ? (
        <div className="overflow-x-auto rounded-lg border border-border/40">
          <table className={tabella}>
            <thead className="bg-white/[0.03]">
              <tr><th className={th}>Come la scrive l'azienda</th><th className={th}>Comune</th><th className={th}>Provincia</th><th className={th}>Nota</th><th className={th}><span className="sr-only">Comandi</span></th></tr>
            </thead>
            <tbody>
              {elenco.data!.map(l => (
                <tr key={l.chiave} className="border-t border-border/30">
                  <td className={td}>{l.testo}</td><td className={td}>{l.comune}</td><td className={td}>{l.provincia}</td>
                  <td className={`${td} text-muted-foreground`}>{l.nota}</td>
                  <td className={td}>
                    <SeScrive nascosto>
                      <button className="p-1 rounded hover:bg-rose-500/20 text-rose-300" aria-label={`Togli ${l.testo}`} disabled={cancella.isPending}
                        onClick={() => { if (confirm(`Togliere «${l.testo}»? I servizi con questa destinazione tornano da riconoscere.`)) cancella.mutate(l.chiave); }}>
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </SeScrive>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : !elenco.isLoading && <p className="text-[12px] text-muted-foreground">Nessuna località dell'azienda: per ora si riconoscono solo i nomi dei comuni.</p>}
    </div>
  );
}
