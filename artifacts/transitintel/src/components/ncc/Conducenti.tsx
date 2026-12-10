/**
 * NCC: i conducenti e il loro contratto, per quel che serve al costo.
 *   - part-time: la percentuale del tempo pieno (40 ore su 6 giorni, 6h40 al
 *     giorno); oltre la sua quota del giorno le ore sono supplementari (+10%,
 *     CCNL art. 20). Vuota = tempo pieno, senza supplementari;
 *   - residenza di servizio (scheda Residenze): la sua provincia decide
 *     l'inoperoso, e chi non risiede nella sede ha la trasferta.
 * Il contratto lo decide l'amministratore; chi scrive sull'area aggiunge
 * conducenti, ne corregge cognome e nome e li mette fuori servizio.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Plus, Save } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { SeScrive } from "@/hooks/use-sola-lettura";
import { leggiPercentualePartTime, partTimeLeggibile, type ConducenteNcc, type ResidenzaNcc } from "@/lib/ncc";
import { CHIAVE, btn, btnPrimario, campoStretto, rileggi, tabella, td, tdAccanto, th } from "./comune";

interface Bozza { cognome: string; nomeProprio: string; percentuale: string; residenzaId: string; attivo: boolean }
const bozzaDi = (c: ConducenteNcc): Bozza => ({
  cognome: c.cognome, nomeProprio: c.nomeProprio,
  percentuale: c.percentualePartTime === null ? "" : String(c.percentualePartTime).replace(".", ","),
  residenzaId: c.residenzaId ?? "", attivo: c.attivo,
});

export function Conducenti() {
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const [nuovo, setNuovo] = useState({ cognome: "", nomeProprio: "" });
  const elenco = useQuery({ queryKey: [...CHIAVE, "conducenti"], queryFn: () => apiFetch<{ conducenti: ConducenteNcc[] }>("/api/ncc/conducenti").then(r => r.conducenti) });
  const residenze = useQuery({
    queryKey: [...CHIAVE, "residenze"],
    queryFn: () => apiFetch<{ residenze: ResidenzaNcc[]; problemi: string[] }>("/api/ncc/residenze"),
  });

  const crea = useMutation({
    mutationFn: () => apiFetch("/api/ncc/conducenti", { method: "POST", body: JSON.stringify({ cognome: nuovo.cognome, nomeProprio: nuovo.nomeProprio }) }),
    onSuccess: async () => {
      toast.success("Conducente aggiunto: a tempo pieno e senza residenza, finché l'amministratore non decide il contratto");
      setNuovo({ cognome: "", nomeProprio: "" });
      await rileggi(qc);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const conducenti = elenco.data ?? [];
  const elencoResidenze = residenze.data?.residenze ?? [];
  const senzaResidenza = conducenti.filter(c => c.attivo && !c.residenzaId).length;
  return (
    <div className="space-y-4">
      <p className="text-[12px] text-muted-foreground max-w-3xl">
        Il contratto conta nel costo. Il <b>part-time</b> si scrive come percentuale del tempo pieno (40 ore su 6 giorni, 6h40 al giorno):
        oltre la sua quota del giorno le ore sono supplementari (+10%, CCNL art. 20). La <b>residenza di servizio</b> decide l'inoperoso
        (in provincia o fuori) e la trasferta (chi non risiede nella sede). {isAdmin ? "" : "Il contratto lo decide l'amministratore."}
      </p>
      {senzaResidenza > 0 && (
        <p className="text-[12px] text-amber-200">
          {senzaResidenza === 1 ? "Un conducente attivo non ha" : `${senzaResidenza} conducenti attivi non hanno`} la residenza di servizio:
          l'inoperoso si misura sulla provincia della sede{elencoResidenze.length ? "" : " (le residenze si creano nella scheda «Residenze»)"}.
        </p>
      )}
      <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); if (nuovo.cognome.trim()) crea.mutate(); }}>
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground block">Cognome</span>
          <input className={`${campoStretto} w-48`} value={nuovo.cognome} onChange={e => setNuovo({ ...nuovo, cognome: e.target.value })} maxLength={120} />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground block">Nome</span>
          <input className={`${campoStretto} w-40`} value={nuovo.nomeProprio} onChange={e => setNuovo({ ...nuovo, nomeProprio: e.target.value })} maxLength={120} />
        </label>
        <SeScrive>
          <button type="submit" className={btnPrimario} disabled={!nuovo.cognome.trim() || crea.isPending}>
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
                <th className={th}>Cognome</th><th className={th}>Nome</th><th className={`${th} text-right`}>Servizi</th>
                <th className={th}>Part-time (%)</th><th className={th}>Residenza di servizio</th><th className={th}>Attivo</th>
                <th className={th}><span className="sr-only">Salva</span></th>
              </tr>
            </thead>
            <tbody>{conducenti.map(c => <Riga key={c.id} c={c} admin={isAdmin} residenze={elencoResidenze} />)}</tbody>
          </table>
        </div>
      )}
      {!elenco.isLoading && conducenti.length === 0 && (
        <p className="text-[12px] text-muted-foreground">Nessun conducente: si aggiungono qui o arrivano dall'import dello storico.</p>
      )}
    </div>
  );
}

function Riga({ c, admin, residenze }: { c: ConducenteNcc; admin: boolean; residenze: ResidenzaNcc[] }) {
  const qc = useQueryClient();
  const [b, setB] = useState<Bozza>(() => bozzaDi(c));
  useEffect(() => setB(bozzaDi(c)), [c]);
  const prima = bozzaDi(c);
  const cambiato = JSON.stringify(b) !== JSON.stringify(prima);
  const percentuale = leggiPercentualePartTime(b.percentuale);

  const salva = useMutation({
    mutationFn: async () => {
      const dati: Record<string, unknown> = {};
      if (b.cognome !== prima.cognome) dati.cognome = b.cognome;
      if (b.nomeProprio !== prima.nomeProprio) dati.nomeProprio = b.nomeProprio;
      if (b.attivo !== prima.attivo) dati.attivo = b.attivo;
      if (admin) {
        if (b.percentuale !== prima.percentuale) {
          if (percentuale === undefined) throw new Error("Part-time: una percentuale fra 0 e 100 (vuota = tempo pieno)");
          dati.percentualePartTime = percentuale;
        }
        if (b.residenzaId !== prima.residenzaId) dati.residenzaId = b.residenzaId || null;
      }
      return apiFetch(`/api/ncc/conducenti/${c.id}`, { method: "PATCH", body: JSON.stringify(dati) });
    },
    onSuccess: async () => { toast.success(`${`${b.cognome} ${b.nomeProprio}`.trim()}: salvato`); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  const contratto = !admin;
  const residenza = residenze.find(r => r.id === b.residenzaId);
  return (
    <tr className={`border-t border-border/30 ${b.attivo ? "" : "opacity-60"}`}>
      <td className={td}>
        <SeScrive>
          <input className={`${campoStretto} w-40`} value={b.cognome} onChange={e => setB({ ...b, cognome: e.target.value })} aria-label={`Cognome: ${c.nome}`} maxLength={120} />
        </SeScrive>
      </td>
      <td className={td}>
        <SeScrive>
          <input className={`${campoStretto} w-32`} value={b.nomeProprio} onChange={e => setB({ ...b, nomeProprio: e.target.value })} aria-label={`Nome: ${c.nome}`} maxLength={120} />
        </SeScrive>
      </td>
      <td className={`${tdAccanto} text-right tabular-nums`}>{c.servizi}</td>
      <td className={td}>
        <input className={`${campoStretto} w-20`} value={b.percentuale} disabled={contratto} placeholder="pieno" inputMode="decimal"
          onChange={e => setB({ ...b, percentuale: e.target.value })} aria-label={`Part-time, percentuale: ${c.nome}`}
          title={contratto ? "Lo decide l'amministratore" : "Vuota = tempo pieno"} />
        <div className={`text-[10px] ${percentuale === undefined ? "text-rose-300" : "text-muted-foreground"}`}>
          {percentuale === undefined ? "da 0 a 100" : partTimeLeggibile(percentuale)}
        </div>
      </td>
      <td className={td}>
        <select className={`${campoStretto} w-48`} value={b.residenzaId} disabled={contratto} onChange={e => setB({ ...b, residenzaId: e.target.value })}
          aria-label={`Residenza di servizio: ${c.nome}`} title={contratto ? "La decide l'amministratore" : undefined}>
          <option value="">— da scegliere —</option>
          {residenze.map(r => <option key={r.id} value={r.id}>{r.nome} ({r.provincia}){r.sede ? " · sede" : ""}</option>)}
        </select>
        <div className="text-[10px] text-muted-foreground">
          {b.residenzaId
            ? (residenza?.sede ? "nella sede: niente trasferta" : `trasferta · inoperoso in provincia ${residenza?.provincia ?? ""}`)
            : <span className="text-amber-300">{c.residenzaFuoriSede ? "trasferta · " : ""}inoperoso sulla provincia della sede</span>}
        </div>
      </td>
      <td className={tdAccanto}>
        <SeScrive>
          <input type="checkbox" checked={b.attivo} onChange={e => setB({ ...b, attivo: e.target.checked })} aria-label={`Attivo: ${c.nome}`} />
        </SeScrive>
      </td>
      <td className={`${td} whitespace-nowrap`}>
        {cambiato && (
          <span className="inline-flex gap-1">
            <button className={btnPrimario} disabled={salva.isPending || !b.cognome.trim()} onClick={() => salva.mutate()}>
              {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Salva
            </button>
            <button className={btn} disabled={salva.isPending} onClick={() => setB(prima)}>Annulla</button>
          </span>
        )}
      </td>
    </tr>
  );
}
