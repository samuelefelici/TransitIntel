/**
 * NCC: le residenze di servizio dei conducenti, col comune e la provincia.
 *   - la provincia decide l'inoperoso: 15% per le destinazioni nella
 *     provincia della residenza del conducente, 40% fuori (CCNL art. 26 A c);
 *   - una sola è la sede: chi ha un'altra residenza ha la trasferta.
 * Le scrive l'amministratore; gli altri le vedono.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Plus, Save, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import type { Luogo, ResidenzaNcc } from "@/lib/ncc";
import { CHIAVE, btn, btnPrimario, campo, campoStretto, etichetta, rileggi, tabella, td, tdAccanto, th } from "./comune";

interface Bozza { nome: string; comune: string; provincia: string; sede: boolean }
const VUOTA: Bozza = { nome: "", comune: "", provincia: "", sede: false };
const bozzaDi = (r: ResidenzaNcc): Bozza => ({ nome: r.nome, comune: r.comune, provincia: r.provincia, sede: r.sede });
const pronta = (b: Bozza) => !!b.nome.trim() && !!b.comune.trim() && /^[A-Za-z]{2}$/.test(b.provincia.trim());
const perApi = (b: Bozza) => ({ nome: b.nome.trim(), comune: b.comune.trim(), provincia: b.provincia.trim().toUpperCase(), sede: b.sede });

/** Il comune cercato nell'elenco: scegliendo un suggerimento arriva anche la provincia. */
function CampoComune({ id, b, setB, className, etichetta }: { id: string; b: Bozza; setB: (f: (x: Bozza) => Bozza) => void; className: string; etichetta?: string }) {
  const cerca = b.comune.trim();
  const comuni = useQuery({
    queryKey: [...CHIAVE, "comuni", cerca], enabled: cerca.length >= 2, staleTime: 60_000,
    queryFn: () => apiFetch<{ comuni: Luogo[] }>(`/api/ncc/comuni?q=${encodeURIComponent(cerca)}`).then(r => r.comuni),
  });
  return (
    <>
      {/* l'elenco prima dell'input: space-y di Tailwind 4 mette il margine sotto ogni figlio tranne l'ultimo */}
      <datalist id={id}>{(comuni.data ?? []).map(c => <option key={`${c.comune}-${c.provincia}`} value={`${c.comune} (${c.provincia})`} />)}</datalist>
      <input className={className} list={id} value={b.comune} maxLength={120} aria-label={etichetta}
        onChange={e => {
          const v = e.target.value;
          const scelto = (comuni.data ?? []).find(c => `${c.comune} (${c.provincia})` === v);
          setB(x => scelto ? { ...x, comune: scelto.comune, provincia: scelto.provincia } : { ...x, comune: v });
        }} />
    </>
  );
}

export function Residenze() {
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const [b, setB] = useState<Bozza>(VUOTA);
  const elenco = useQuery({
    queryKey: [...CHIAVE, "residenze"],
    queryFn: () => apiFetch<{ residenze: ResidenzaNcc[]; problemi: string[] }>("/api/ncc/residenze"),
  });

  const crea = useMutation({
    mutationFn: () => apiFetch("/api/ncc/residenze", { method: "POST", body: JSON.stringify(perApi(b)) }),
    onSuccess: async () => { toast.success(`Residenza «${b.nome.trim()}» aggiunta`); setB(VUOTA); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  const residenze = elenco.data?.residenze ?? [];
  return (
    <div className="space-y-4">
      <p className="text-[12px] text-muted-foreground max-w-3xl">
        Le residenze di servizio dei conducenti. La <b>provincia</b> della residenza decide l'inoperoso: per le destinazioni nella stessa provincia
        conta il 15% del tempo residuo, fuori il 40% (CCNL art. 26 A c). Una sola è la <b>sede</b>: chi ha un'altra residenza ha la trasferta.
        {isAdmin ? " Il costo dei servizi nei mesi aperti si ricalcola subito." : " Le residenze le decide l'amministratore."}
      </p>
      {(elenco.data?.problemi ?? []).map(p => (
        <p key={p} role="alert" className="text-[12px] text-amber-200 border border-amber-500/30 bg-amber-500/10 rounded-lg px-3 py-2">
          <AlertTriangle className="w-3.5 h-3.5 inline -mt-0.5" /> {p}
        </p>
      ))}

      {isAdmin && (
        <form className="grid grid-cols-1 sm:grid-cols-[1.2fr_1.2fr_0.5fr_auto_auto] gap-2 items-end" onSubmit={e => { e.preventDefault(); if (pronta(b)) crea.mutate(); }}>
          <label className="space-y-1 block"><span className={etichetta}>Nome della residenza</span>
            <input className={campo} value={b.nome} onChange={e => setB({ ...b, nome: e.target.value })} maxLength={80} placeholder="per esempio: deposito nord" />
          </label>
          <label className="space-y-1 block"><span className={etichetta}>Comune (cerca nell'elenco)</span>
            <CampoComune id="ncc-residenza-comuni" b={b} setB={setB} className={campo} />
          </label>
          <label className="space-y-1 block"><span className={etichetta}>Provincia</span>
            <input className={`${campo} uppercase`} value={b.provincia} onChange={e => setB({ ...b, provincia: e.target.value.slice(0, 2) })} placeholder="sigla" />
          </label>
          <label className="flex items-center gap-1.5 text-[12px] pb-1.5">
            <input type="checkbox" checked={b.sede} onChange={e => setB({ ...b, sede: e.target.checked })} /> è la sede
          </label>
          <button type="submit" className={btnPrimario} disabled={!pronta(b) || crea.isPending}>
            {crea.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Aggiungi
          </button>
        </form>
      )}

      {elenco.isLoading && <p className="text-[12px] text-muted-foreground">Carico le residenze…</p>}
      {elenco.error && <p className="text-[12px] text-rose-300">{(elenco.error as Error).message}</p>}
      {residenze.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border border-border/40">
          <table className={tabella}>
            <thead className="bg-white/[0.03]">
              <tr>
                <th className={th}>Residenza</th><th className={th}>Comune</th><th className={th}>Provincia</th><th className={th}>Sede</th>
                <th className={`${th} text-right`}>Conducenti</th><th className={th}><span className="sr-only">Comandi</span></th>
              </tr>
            </thead>
            <tbody>{residenze.map(r => <Riga key={r.id} r={r} admin={isAdmin} />)}</tbody>
          </table>
        </div>
      ) : !elenco.isLoading && (
        <p className="text-[12px] text-muted-foreground">
          Nessuna residenza: finché un conducente non ne ha una, l'inoperoso si misura sulla provincia della sede delle tariffe.
        </p>
      )}
    </div>
  );
}

function Riga({ r, admin }: { r: ResidenzaNcc; admin: boolean }) {
  const qc = useQueryClient();
  const [b, setB] = useState<Bozza>(() => bozzaDi(r));
  useEffect(() => setB(bozzaDi(r)), [r]);
  const prima = bozzaDi(r);
  const cambiata = JSON.stringify(b) !== JSON.stringify(prima);

  const salva = useMutation({
    mutationFn: () => apiFetch(`/api/ncc/residenze/${r.id}`, { method: "PUT", body: JSON.stringify(perApi(b)) }),
    onSuccess: async () => { toast.success(`${b.nome.trim()}: salvata`); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });
  const cancella = useMutation({
    mutationFn: () => apiFetch(`/api/ncc/residenze/${r.id}`, { method: "DELETE" }),
    onSuccess: async () => { toast.success(`${r.nome}: tolta`); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!admin) {
    return (
      <tr className="border-t border-border/30">
        <td className={td}>{r.nome}</td><td className={td}>{r.comune}</td><td className={td}>{r.provincia}</td>
        <td className={td}>{r.sede ? "sì" : ""}</td><td className={`${td} text-right tabular-nums`}>{r.conducenti}</td><td className={td} />
      </tr>
    );
  }
  return (
    <tr className="border-t border-border/30">
      <td className={td}><input className={`${campoStretto} w-48`} value={b.nome} onChange={e => setB({ ...b, nome: e.target.value })} aria-label={`Nome: ${r.nome}`} maxLength={80} /></td>
      <td className={td}><CampoComune id={`ncc-residenza-${r.id}`} b={b} setB={setB} className={`${campoStretto} w-48`} etichetta={`Comune: ${r.nome}`} /></td>
      <td className={td}><input className={`${campoStretto} w-14 uppercase`} value={b.provincia} onChange={e => setB({ ...b, provincia: e.target.value.slice(0, 2) })} aria-label={`Provincia: ${r.nome}`} /></td>
      <td className={tdAccanto}>
        <input type="checkbox" checked={b.sede} onChange={e => setB({ ...b, sede: e.target.checked })} aria-label={`La sede: ${r.nome}`}
          title="Una sola residenza è la sede: sceglierne una la toglie all'altra" />
      </td>
      <td className={`${tdAccanto} text-right tabular-nums`}>{r.conducenti}</td>
      <td className={`${td} whitespace-nowrap`}>
        {cambiata ? (
          <span className="inline-flex gap-1">
            <button className={btnPrimario} disabled={!pronta(b) || salva.isPending} onClick={() => salva.mutate()}>
              {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Salva
            </button>
            <button className={btn} disabled={salva.isPending} onClick={() => setB(prima)}>Annulla</button>
          </span>
        ) : (
          <button className="mt-1 p-1 rounded hover:bg-rose-500/20 text-rose-300 disabled:opacity-40" aria-label={`Togli ${r.nome}`}
            disabled={cancella.isPending || r.conducenti > 0}
            title={r.conducenti > 0 ? "La hanno dei conducenti: prima scegli per loro un'altra residenza" : "Togli"}
            onClick={() => { if (confirm(`Togliere la residenza «${r.nome}»?`)) cancella.mutate(); }}>
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </td>
    </tr>
  );
}
