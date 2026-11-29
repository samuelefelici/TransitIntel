/**
 * CompareReportDialog — la RELAZIONE DI CONFRONTO fra due piani.
 *
 * Il piano A è quello aperto (turni macchina + turno guida); il piano B si
 * sceglie fra tutti i turni guida salvati degli scenari dello stesso progetto,
 * anche sugli stessi turni macchina (due soluzioni di turni guida dello stesso
 * scenario sono il caso più comune). Il documento mette A e B fianco a fianco
 * con la differenza B − A e si salva fra le relazioni.
 */
import { useEffect, useMemo, useState } from "react";
import { X, ArrowRightLeft, Loader2 } from "lucide-react";
import { getApiBase } from "@/lib/api";

export interface PianoComparabile {
  id: string;
  name: string;
  createdAt?: string | null;
  turniGuida: { id: string; name: string; createdAt?: string | null; turni?: number | null }[];
}

/** Le scelte possibili per B: ogni turno guida di ogni scenario, tranne A. */
export function sceltePerB(scenari: readonly PianoComparabile[], a: { scenarioId: string; dssId: string }) {
  const out: { chiave: string; scenarioId: string; dssId: string; etichetta: string; stessoScenario: boolean }[] = [];
  for (const s of scenari) {
    for (const t of s.turniGuida) {
      if (s.id === a.scenarioId && t.id === a.dssId) continue;
      out.push({
        chiave: `${s.id}|${t.id}`, scenarioId: s.id, dssId: t.id, stessoScenario: s.id === a.scenarioId,
        etichetta: `${t.name}${t.turni != null ? ` · ${t.turni} turni` : ""}`,
      });
    }
  }
  // prima le soluzioni sugli stessi turni macchina, poi le altre
  return out.sort((x, y) => Number(y.stessoScenario) - Number(x.stessoScenario));
}

interface Props {
  scenarioId: string;
  dssId: string;
  /** Il nome del piano A, per dirlo nella finestra. */
  nomeA?: string | null;
  onClose: () => void;
}

export function CompareReportDialog({ scenarioId, dssId, nomeA, onClose }: Props) {
  const [scenari, setScenari] = useState<PianoComparabile[] | null>(null);
  const [errore, setErrore] = useState<string | null>(null);
  const [scelta, setScelta] = useState<string>("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let annullato = false;
    fetch(`${getApiBase()}/api/service-program/scenarios/${scenarioId}/comparabili`)
      .then(async r => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`); return d; })
      .then(d => { if (!annullato) setScenari(Array.isArray(d?.scenari) ? d.scenari : []); })
      .catch(e => { if (!annullato) { setErrore(e?.message ?? "elenco non letto"); setScenari([]); } });
    return () => { annullato = true; };
  }, [scenarioId]);

  const opzioni = useMemo(() => sceltePerB(scenari ?? [], { scenarioId, dssId }), [scenari, scenarioId, dssId]);
  const nomeScenario = useMemo(() => new Map((scenari ?? []).map(s => [s.id, s.name])), [scenari]);
  useEffect(() => { if (!scelta && opzioni.length > 0) setScelta(opzioni[0]!.chiave); }, [opzioni, scelta]);

  const genera = async () => {
    const b = opzioni.find(o => o.chiave === scelta);
    if (!b) return;
    setBusy(true);
    setErrore(null);
    try {
      const resp = await fetch(`${getApiBase()}/api/service-program/reports/compare`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ a: { scenarioId, dssId }, b: { scenarioId: b.scenarioId, dssId: b.dssId } }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
      window.open(data.path, "_blank");
      onClose();
    } catch (e: any) {
      setErrore(e?.message ?? "confronto non generato");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-lg mx-4 rounded-lg border border-border/60 bg-background shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-border/40">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold">Relazione di confronto</h3>
          </div>
          <button onClick={onClose} aria-label="Chiudi" className="text-muted-foreground hover:text-foreground transition">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 space-y-3 text-xs">
          <div>
            <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground mb-1">Piano A</div>
            <div>{nomeA || "Il turno guida aperto"}</div>
          </div>
          <div>
            <label htmlFor="confronto-piano-b" className="block text-[11px] font-medium uppercase tracking-wider text-muted-foreground mb-1">
              Piano B
            </label>
            {scenari == null ? (
              <div className="flex items-center gap-2 text-muted-foreground"><Loader2 className="w-3 h-3 animate-spin" /> Leggo i piani del progetto…</div>
            ) : opzioni.length === 0 ? (
              <div className="text-muted-foreground">Nessun altro turno guida salvato in questo progetto.</div>
            ) : (
              <select id="confronto-piano-b" value={scelta} onChange={e => setScelta(e.target.value)}
                      className="w-full px-2 py-1.5 rounded border border-border/50 bg-background">
                {opzioni.map(o => (
                  <option key={o.chiave} value={o.chiave}>
                    {o.stessoScenario ? "Stessi turni macchina · " : `${nomeScenario.get(o.scenarioId) ?? "Altro scenario"} · `}{o.etichetta}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="text-[10px] text-muted-foreground border-t border-border/40 pt-2">
            Il documento mette A e B fianco a fianco con la differenza B − A: vetture, turni per tipo, costi, incasso,
            margine, cambi in linea e impostazioni del calcolo. Si salva fra le relazioni.
          </div>
          {errore && <div className="text-red-400">{errore}</div>}
        </div>
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-border/40">
          <button onClick={onClose} className="text-xs px-3 py-1.5 rounded border border-border/50 hover:bg-muted/40 transition">Annulla</button>
          <button onClick={() => void genera()} disabled={busy || !scelta}
                  className="text-xs px-3 py-1.5 rounded bg-cyan-600 text-white hover:bg-cyan-500 disabled:opacity-50 transition">
            {busy ? "Genero…" : "Genera confronto"}
          </button>
        </div>
      </div>
    </div>
  );
}
