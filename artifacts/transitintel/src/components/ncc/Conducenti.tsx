/**
 * NCC: i conducenti e il loro contratto, per quel che serve al costo.
 *   - part-time: oltre i minuti giornalieri le ore sono supplementari (+10%,
 *     CCNL art. 20); a tempo pieno non ci sono supplementari;
 *   - residenza di servizio fuori dalla sede: c'è la trasferta.
 * Il contratto lo decide l'amministratore; chi scrive sull'area aggiunge
 * conducenti, li rinomina e li mette fuori servizio.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Plus, Save } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { SeScrive } from "@/hooks/use-sola-lettura";
import { durata, leggiDurata, type ConducenteNcc } from "@/lib/ncc";
import { CHIAVE, btn, btnPrimario, campoStretto, rileggi, tabella, td, th } from "./comune";

interface Bozza { nome: string; partTime: boolean; minuti: string; residenzaFuoriSede: boolean; attivo: boolean }
const bozzaDi = (c: ConducenteNcc): Bozza => ({
  nome: c.nome, partTime: c.partTime, minuti: c.minutiGiornalieri === null ? "" : durata(c.minutiGiornalieri),
  residenzaFuoriSede: c.residenzaFuoriSede, attivo: c.attivo,
});

export function Conducenti() {
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const [nuovo, setNuovo] = useState("");
  const elenco = useQuery({ queryKey: [...CHIAVE, "conducenti"], queryFn: () => apiFetch<{ conducenti: ConducenteNcc[] }>("/api/ncc/conducenti").then(r => r.conducenti) });

  const crea = useMutation({
    mutationFn: () => apiFetch("/api/ncc/conducenti", { method: "POST", body: JSON.stringify({ nome: nuovo }) }),
    onSuccess: async () => { toast.success("Conducente aggiunto: tempo pieno e trasferta, finché l'amministratore non decide il contratto"); setNuovo(""); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  const conducenti = elenco.data ?? [];
  return (
    <div className="space-y-4">
      <p className="text-[12px] text-muted-foreground max-w-3xl">
        Il contratto conta nel costo: il <b>part-time</b> ha le ore supplementari oltre i suoi minuti giornalieri (+10%, CCNL art. 20),
        e chi ha la <b>residenza di servizio fuori dalla sede</b> ha la trasferta. {isAdmin ? "" : "Il contratto lo decide l'amministratore."}
      </p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); if (nuovo.trim()) crea.mutate(); }}>
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground block">Nuovo conducente (cognome e nome)</span>
          <input className={`${campoStretto} w-72`} value={nuovo} onChange={e => setNuovo(e.target.value)} maxLength={120} />
        </label>
        <SeScrive>
          <button type="submit" className={btnPrimario} disabled={!nuovo.trim() || crea.isPending}>
            {crea.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Aggiungi
          </button>
        </SeScrive>
      </form>
      {elenco.isLoading && <p className="text-[12px] text-muted-foreground">Carico i conducenti…</p>}
      {elenco.error && <p className="text-[12px] text-rose-300">{(elenco.error as Error).message}</p>}
      {conducenti.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-border/40">
          <table className={tabella}>
            <thead className="bg-white/[0.03]">
              <tr>
                <th className={th}>Conducente</th><th className={`${th} text-right`}>Servizi</th><th className={th}>Part-time</th>
                <th className={th}>Ore al giorno</th><th className={th}>Residenza fuori sede (trasferta)</th><th className={th}>Attivo</th><th className={th}><span className="sr-only">Salva</span></th>
              </tr>
            </thead>
            <tbody>{conducenti.map(c => <Riga key={c.id} c={c} admin={isAdmin} />)}</tbody>
          </table>
        </div>
      )}
      {!elenco.isLoading && conducenti.length === 0 && (
        <p className="text-[12px] text-muted-foreground">Nessun conducente: si aggiungono qui o arrivano dall'import dello storico.</p>
      )}
    </div>
  );
}

function Riga({ c, admin }: { c: ConducenteNcc; admin: boolean }) {
  const qc = useQueryClient();
  const [b, setB] = useState<Bozza>(() => bozzaDi(c));
  useEffect(() => setB(bozzaDi(c)), [c]);
  const prima = bozzaDi(c);
  const cambiato = JSON.stringify(b) !== JSON.stringify(prima);

  const salva = useMutation({
    mutationFn: async () => {
      const dati: Record<string, unknown> = {};
      if (b.nome !== prima.nome) dati.nome = b.nome;
      if (b.attivo !== prima.attivo) dati.attivo = b.attivo;
      if (admin) {
        if (b.partTime !== prima.partTime) dati.partTime = b.partTime;
        if (b.residenzaFuoriSede !== prima.residenzaFuoriSede) dati.residenzaFuoriSede = b.residenzaFuoriSede;
        if (b.minuti !== prima.minuti || b.partTime !== prima.partTime) {
          const m = b.minuti.trim() ? leggiDurata(b.minuti) : null;
          if (b.minuti.trim() && (m === null || m === 0)) throw new Error("Ore al giorno: ore:minuti, per esempio 4:00");
          if (b.partTime && m === null) throw new Error("Per il part-time servono le ore al giorno");
          dati.minutiGiornalieri = m;
        }
      }
      return apiFetch(`/api/ncc/conducenti/${c.id}`, { method: "PATCH", body: JSON.stringify(dati) });
    },
    onSuccess: async () => { toast.success(`${b.nome}: salvato`); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  const contratto = !admin;
  return (
    <tr className={`border-t border-border/30 ${b.attivo ? "" : "opacity-60"}`}>
      <td className={td}>
        <SeScrive>
          <input className={`${campoStretto} w-56`} value={b.nome} onChange={e => setB({ ...b, nome: e.target.value })} aria-label="Nome" maxLength={120} />
        </SeScrive>
      </td>
      <td className={`${td} text-right tabular-nums`}>{c.servizi}</td>
      <td className={td}>
        <input type="checkbox" checked={b.partTime} disabled={contratto} onChange={e => setB({ ...b, partTime: e.target.checked })}
          aria-label={`Part-time: ${c.nome}`} title={contratto ? "Lo decide l'amministratore" : undefined} />
      </td>
      <td className={td}>
        <input className={`${campoStretto} w-20`} value={b.minuti} disabled={contratto || !b.partTime} placeholder={b.partTime ? "4:00" : "—"}
          onChange={e => setB({ ...b, minuti: e.target.value })} aria-label={`Ore al giorno: ${c.nome}`} />
      </td>
      <td className={td}>
        <input type="checkbox" checked={b.residenzaFuoriSede} disabled={contratto} onChange={e => setB({ ...b, residenzaFuoriSede: e.target.checked })}
          aria-label={`Residenza di servizio fuori sede: ${c.nome}`} title={contratto ? "Lo decide l'amministratore" : undefined} />
      </td>
      <td className={td}>
        <SeScrive>
          <input type="checkbox" checked={b.attivo} onChange={e => setB({ ...b, attivo: e.target.checked })} aria-label={`Attivo: ${c.nome}`} />
        </SeScrive>
      </td>
      <td className={`${td} whitespace-nowrap`}>
        {cambiato && (
          <span className="inline-flex gap-1">
            <button className={btnPrimario} disabled={salva.isPending} onClick={() => salva.mutate()}>
              {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Salva
            </button>
            <button className={btn} disabled={salva.isPending} onClick={() => setB(prima)}>Annulla</button>
          </span>
        )}
      </td>
    </tr>
  );
}
