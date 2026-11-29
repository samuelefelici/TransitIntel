/**
 * CONFRONTO SCENARI — fino a quattro PIANI fianco a fianco.
 *
 * Un piano è un progetto Planning Studio con UN turno macchina e UN turno
 * guida scelti: nella stessa tabella stanno il servizio di oggi e più
 * soluzioni dello stesso progetto (la domenica attuale contro le soluzioni 1,
 * 3 e 5). Per ogni indicatore il trofeo va al piano migliore, e sotto ogni
 * valore c'è la differenza dal primo piano, che fa da riferimento.
 *
 *   • Pianificazione: rete, copertura, intermodalità, traffico (del progetto)
 *   • Turni: vetture, km, costi, turni guida per tipo, cambi, incasso, margine
 *
 * Dati da GET /api/planning/piani?ps= e GET /api/planning/compare-piani?p=…
 */
import { useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  GitCompareArrows, Loader2, AlertTriangle, Trophy, Plus, X,
  Bus, Users, Map as MapIcon, Activity, ArrowRightLeft, Route, Gauge, Clock, Wallet,
} from "lucide-react";
import { apiFetch } from "@/lib/api";

/* ─── Tipi ─── */
interface PsProjectLite { id: string; name: string; materializedFeedId?: string | null }
interface PlanningMetrics {
  routes: number; trips: number; stops: number; networkKm: number;
  population: number; coveredPopulation: number; coveragePct: number; comuniServed: number;
  trafficStopsMeasured: number; avgCongestion: number; stopsInCongestionPct: number;
  intermodalHubsServed: number; intermodalHubsTotal: number;
  populationIntermodalAccess: number; interchangeStops: number;
}
interface MetrichePiano {
  corse: number; vetture: number; oreServizio: number; kmLinea: number; kmVuoto: number; costoVetture: number;
  turni: number; interi: number; semiunici: number; spezzati: number; supplementi: number;
  oreLavoro: number; oreNastro: number; cambi: number; costoGuida: number; costoTotale: number;
  incasso: number | null; margine: number | null; copertura: number | null;
}
interface Piano {
  chiave: string; nome: string;
  progetto: { id: string; name: string };
  turniMacchina: { id: string; name: string }; turniGuida: { id: string; name: string } | null;
  materialized: boolean; planning: PlanningMetrics; metriche: MetrichePiano;
}
export interface ScenarioDelProgetto {
  id: string; name: string; createdAt?: string | null; operativo?: boolean; udp?: string | null; vetture?: number | null;
  turniGuida: { id: string; name: string; createdAt?: string | null; operativo?: boolean; turni?: number | null }[];
}
interface Slot { ps: string; scelta: string }

const LETTERE = ["A", "B", "C", "D"];
const MAX_PIANI = 4;

/* ─── Formattazione ─── */
const nf = (v: number) => (isFinite(v) ? Math.round(v) : 0).toLocaleString("it-IT");
const nf1 = (v: number) => (isFinite(v) ? v : 0).toLocaleString("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const pct = (v: number) => nf1(v) + "%";
const eur = (v: number) => (v < 0 ? "−€ " : "€ ") + nf(Math.abs(v));

type Dir = "up" | "down" | "neutral";
export interface Riga {
  label: string;
  valori: (number | null)[];
  fmt: (v: number) => string;
  /** up = più alto meglio, down = più basso meglio, neutral = informativo */
  dir: Dir;
  hint?: string;
}

/** Le scelte di un progetto: ogni turno guida col suo turno macchina, e il turno macchina da solo. */
export function scelteDelProgetto(scenari: readonly ScenarioDelProgetto[]) {
  return scenari.map((s) => ({
    gruppo: `${s.name}${s.vetture != null ? ` · ${s.vetture} vetture` : ""}${s.operativo ? " · in esercizio" : ""}`,
    voci: [
      ...s.turniGuida.map((t) => ({
        valore: `${s.id}|${t.id}`,
        etichetta: `${t.name}${t.turni != null ? ` · ${t.turni} turni` : ""}${t.operativo ? " · in esercizio" : ""}`,
      })),
      { valore: `${s.id}|`, etichetta: "solo turni macchina" },
    ],
  }));
}

/** Il piano migliore della riga (indice), o null se neutra o pari. */
export function migliore(r: Riga): number | null {
  if (r.dir === "neutral") return null;
  const v = r.valori.map((x) => (x == null || !isFinite(x) ? null : x));
  const validi = v.filter((x): x is number => x != null);
  if (validi.length < 2) return null;
  const best = r.dir === "up" ? Math.max(...validi) : Math.min(...validi);
  const quanti = validi.filter((x) => x === best).length;
  return quanti > 1 ? null : v.indexOf(best);
}

/* ─── Tabella ─── */
function Sezione({ icon, title, righe, piani }: { icon: React.ReactNode; title: string; righe: Riga[]; piani: Piano[] }) {
  return (
    <div className="rounded-xl border border-border bg-card overflow-x-auto">
      <div className="flex items-center gap-2 px-4 py-2.5 bg-muted/40 border-b border-border">
        <span className="text-primary">{icon}</span>
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      <table className="w-full text-sm min-w-[560px]">
        <thead>
          <tr className="text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="px-3 py-1.5 text-left font-medium">Indicatore</th>
            {piani.map((p, i) => (
              <th key={p.chiave} className="px-3 py-1.5 text-right font-medium" title={p.nome}>{LETTERE[i]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {righe.map((r, k) => {
            const best = migliore(r);
            const rif = r.valori[0];
            return (
              <tr key={k} className="border-t border-border/50 hover:bg-muted/30">
                <td className="px-3 py-2 text-sm">
                  {r.label}
                  {r.hint && <span className="block text-[10px] text-muted-foreground">{r.hint}</span>}
                </td>
                {r.valori.map((v, i) => {
                  const delta = i > 0 && v != null && rif != null ? v - rif : null;
                  return (
                    <td key={i} className={`px-3 py-2 text-right font-mono tabular-nums align-top ${best === i ? "font-bold text-emerald-600 dark:text-emerald-400" : "text-foreground"}`}>
                      <span className="inline-flex items-center gap-1.5 justify-end">
                        {best === i && <Trophy className="w-3.5 h-3.5 text-emerald-500" />}
                        {v == null ? "–" : r.fmt(v)}
                      </span>
                      {delta != null && delta !== 0 && (
                        <span className="block text-[10px] font-normal text-muted-foreground">
                          {delta > 0 ? "+" : "−"}{r.fmt(Math.abs(delta)).replace(/^−/, "")} su A
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ─── Righe ─── */
function righePianificazione(piani: Piano[]): Riga[] {
  const v = (f: (m: PlanningMetrics) => number) => piani.map((p) => f(p.planning));
  return [
    { label: "Linee", valori: v((m) => m.routes), fmt: nf, dir: "neutral" },
    { label: "Corse del programma", valori: v((m) => m.trips), fmt: nf, dir: "neutral" },
    { label: "Fermate", valori: v((m) => m.stops), fmt: nf, dir: "neutral" },
    { label: "Km di rete sviluppati", valori: v((m) => m.networkKm), fmt: nf1, dir: "neutral", hint: "offerta di servizio" },
    { label: "Popolazione coperta", valori: v((m) => m.coveredPopulation), fmt: nf, dir: "up", hint: "≤ 400 m da una fermata" },
    { label: "Copertura popolazione", valori: v((m) => m.coveragePct), fmt: pct, dir: "up" },
    { label: "Comuni serviti", valori: v((m) => m.comuniServed), fmt: nf, dir: "up" },
    { label: "Nodi intermodali serviti", valori: v((m) => m.intermodalHubsServed), fmt: nf, dir: "up" },
    { label: "Popolazione con accesso intermodale", valori: v((m) => m.populationIntermodalAccess), fmt: nf, dir: "up" },
    { label: "Fermate di interscambio", valori: v((m) => m.interchangeStops), fmt: nf, dir: "up", hint: "servite da ≥ 2 linee" },
    { label: "Esposizione media al traffico", valori: v((m) => m.avgCongestion), fmt: (x) => nf1(x * 100) + "%", dir: "down" },
    { label: "Fermate in area trafficata", valori: v((m) => m.stopsInCongestionPct), fmt: pct, dir: "down" },
  ];
}
function righeTurni(piani: Piano[]): Riga[] {
  const v = (f: (m: MetrichePiano) => number | null) => piani.map((p) => f(p.metriche));
  return [
    { label: "Corse coperte", valori: v((m) => m.corse), fmt: nf, dir: "neutral" },
    { label: "Vetture", valori: v((m) => m.vetture), fmt: nf, dir: "down", hint: "meno mezzi = più efficiente" },
    { label: "Ore di servizio", valori: v((m) => m.oreServizio), fmt: nf1, dir: "neutral" },
    { label: "Km in linea", valori: v((m) => m.kmLinea || null), fmt: nf1, dir: "neutral", hint: "dai percorsi delle corse" },
    { label: "Km a vuoto", valori: v((m) => m.kmVuoto), fmt: nf1, dir: "down" },
    { label: "Costo vetture", valori: v((m) => m.costoVetture), fmt: eur, dir: "down", hint: "al netto delle penalità del ciclo" },
    { label: "Turni guida", valori: v((m) => m.turni), fmt: nf, dir: "down" },
    { label: "di cui interi", valori: v((m) => m.interi), fmt: nf, dir: "neutral" },
    { label: "di cui semiunici", valori: v((m) => m.semiunici), fmt: nf, dir: "down" },
    { label: "di cui spezzati", valori: v((m) => m.spezzati), fmt: nf, dir: "down" },
    { label: "Supplementi", valori: v((m) => m.supplementi), fmt: nf, dir: "down" },
    { label: "Ore di lavoro", valori: v((m) => m.oreLavoro), fmt: nf1, dir: "neutral" },
    { label: "Ore di nastro", valori: v((m) => m.oreNastro), fmt: nf1, dir: "neutral" },
    { label: "Cambi in linea", valori: v((m) => m.cambi), fmt: nf, dir: "down", hint: "meno cambi = turni più stabili" },
    { label: "Costo guida", valori: v((m) => m.costoGuida), fmt: eur, dir: "down" },
    { label: "Costo giornaliero", valori: v((m) => m.costoTotale), fmt: eur, dir: "down", hint: "vetture + guida" },
    { label: "Incasso giornaliero", valori: v((m) => m.incasso), fmt: eur, dir: "neutral", hint: "corrispettivo chilometrico" },
    { label: "Margine giornaliero", valori: v((m) => m.margine), fmt: eur, dir: "up", hint: "incasso − costo" },
    { label: "Copertura del costo", valori: v((m) => m.copertura), fmt: pct, dir: "up", hint: "incasso / costo" },
  ];
}

/** Quanti indicatori vince ogni piano. */
export function vittorie(righe: Riga[], n: number): number[] {
  const out = new Array(n).fill(0);
  for (const r of righe) { const b = migliore(r); if (b != null) out[b] += 1; }
  return out;
}

export default function ConfrontoScenariPage() {
  const [slot, setSlot] = useState<Slot[]>([{ ps: "", scelta: "" }, { ps: "", scelta: "" }]);

  const projectsQ = useQuery({
    queryKey: ["ps", "projects", "list"],
    queryFn: () => apiFetch<{ projects: PsProjectLite[] }>("/api/planning-studio/projects").then((r) => r.projects ?? []),
  });
  const projects = projectsQ.data ?? [];
  const progettiScelti = [...new Set(slot.map((s) => s.ps).filter(Boolean))];
  const pianiQ = useQueries({
    queries: progettiScelti.map((ps) => ({
      queryKey: ["planning", "piani", ps],
      queryFn: () => apiFetch<{ scenari: ScenarioDelProgetto[] }>(`/api/planning/piani?ps=${ps}`).then((r) => r.scenari ?? []),
    })),
  });
  const scenariDi = (ps: string) => pianiQ[progettiScelti.indexOf(ps)]?.data ?? null;

  const pronti = slot.filter((s) => s.ps && s.scelta);
  const chiavi = pronti.map((s) => { const [sc, dss] = s.scelta.split("|"); return `${s.ps}:${sc}${dss ? `:${dss}` : ""}`; });
  const doppi = new Set(chiavi).size !== chiavi.length;
  const compareQ = useQuery({
    queryKey: ["planning", "compare-piani", ...chiavi],
    queryFn: () => apiFetch<{ piani: Piano[] }>(`/api/planning/compare-piani?${chiavi.map((k) => `p=${encodeURIComponent(k)}`).join("&")}`),
    enabled: chiavi.length >= 2 && chiavi.length === slot.length && !doppi,
  });
  const piani = compareQ.data?.piani ?? null;

  const rP = useMemo(() => (piani ? righePianificazione(piani) : []), [piani]);
  const rT = useMemo(() => (piani ? righeTurni(piani) : []), [piani]);
  const verdetto = useMemo(() => {
    if (!piani) return null;
    const p = vittorie(rP, piani.length), t = vittorie(rT, piani.length);
    const tot = p.map((x, i) => x + t[i]!);
    const max = Math.max(...tot);
    return { p, t, tot, vincitore: tot.filter((x) => x === max).length === 1 ? tot.indexOf(max) : null };
  }, [piani, rP, rT]);

  const aggiorna = (i: number, s: Partial<Slot>) => setSlot((prev) => prev.map((x, k) => (k === i ? { ...x, ...s } : x)));

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-5">
      <div className="flex items-center gap-3">
        <div className="p-2 bg-primary/10 rounded-lg">
          <GitCompareArrows className="w-6 h-6 text-primary" />
        </div>
        <div>
          <h1 className="text-2xl font-bold">Confronto Scenari</h1>
          <p className="text-sm text-muted-foreground">
            Fino a quattro piani fianco a fianco: per ognuno il progetto, i turni macchina e i turni guida. Il primo fa
            da riferimento per le differenze.
          </p>
        </div>
      </div>

      {/* I piani */}
      <div className={`grid grid-cols-1 gap-3 ${slot.length > 2 ? "md:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-2"}`}>
        {slot.map((s, i) => {
          const scenari = s.ps ? scenariDi(s.ps) : null;
          return (
            <div key={i} className="rounded-lg border border-border bg-card p-3 space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{LETTERE[i]}</span>
                <span className="text-xs text-muted-foreground">{i === 0 ? "riferimento" : "piano"}</span>
                {slot.length > 2 && (
                  <button type="button" aria-label={`Togli il piano ${LETTERE[i]}`}
                    onClick={() => setSlot((prev) => prev.filter((_, k) => k !== i))}
                    className="ml-auto text-muted-foreground hover:text-foreground"><X className="w-3.5 h-3.5" /></button>
                )}
              </div>
              <select aria-label={`Progetto del piano ${LETTERE[i]}`} value={s.ps}
                onChange={(e) => aggiorna(i, { ps: e.target.value, scelta: "" })}
                className="w-full px-2 py-1.5 rounded-lg bg-background border border-border text-sm">
                <option value="">— progetto —</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <select aria-label={`Turni del piano ${LETTERE[i]}`} value={s.scelta} disabled={!s.ps || !scenari}
                onChange={(e) => aggiorna(i, { scelta: e.target.value })}
                className="w-full px-2 py-1.5 rounded-lg bg-background border border-border text-sm disabled:opacity-50">
                <option value="">{s.ps && !scenari ? "carico i turni…" : "— turni macchina e guida —"}</option>
                {scelteDelProgetto(scenari ?? []).map((g) => (
                  <optgroup key={g.gruppo} label={g.gruppo}>
                    {g.voci.map((v) => <option key={v.valore} value={v.valore}>{v.etichetta}</option>)}
                  </optgroup>
                ))}
              </select>
              {scenari && scenari.length === 0 && (
                <div className="text-[11px] text-muted-foreground">Il progetto non ha ancora turni salvati.</div>
              )}
            </div>
          );
        })}
        {slot.length < MAX_PIANI && (
          <button type="button" onClick={() => setSlot((prev) => [...prev, { ps: prev[0]?.ps ?? "", scelta: "" }])}
            className="rounded-lg border-2 border-dashed border-border p-3 text-sm text-muted-foreground hover:bg-muted/30 flex items-center justify-center gap-2 min-h-[120px]">
            <Plus className="w-4 h-4" /> Aggiungi un piano
          </button>
        )}
      </div>

      {projectsQ.isLoading && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" /> Carico i progetti…</div>
      )}
      {doppi && (
        <div className="text-sm text-amber-600 dark:text-amber-400">Due colonne hanno lo stesso piano: scegline uno diverso.</div>
      )}
      {!piani && !compareQ.isLoading && !doppi && (
        <div className="border-2 border-dashed border-border rounded-lg p-12 text-center text-muted-foreground">
          <GitCompareArrows className="w-10 h-10 mx-auto mb-3 opacity-60" />
          Scegli progetto e turni per ogni piano: il confronto parte da due.
        </div>
      )}
      {compareQ.isLoading && (
        <div className="flex items-center justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>
      )}
      {compareQ.error && (
        <div className="flex items-center gap-3 p-4 bg-destructive/10 text-destructive rounded-lg">
          <AlertTriangle className="w-5 h-5" /> {(compareQ.error as Error).message}
        </div>
      )}

      {piani && verdetto && (
        <>
          <div className={`grid grid-cols-1 gap-3 ${piani.length > 2 ? "md:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-2"}`}>
            {piani.map((p, i) => (
              <div key={p.chiave} className={`rounded-lg p-3 border ${verdetto.vincitore === i ? "border-emerald-500/60 bg-emerald-500/5" : "border-border bg-background"}`}>
                <div className="flex items-center gap-2">
                  <span className={`text-xs font-bold px-1.5 py-0.5 rounded ${verdetto.vincitore === i ? "bg-emerald-500 text-white" : "bg-muted text-muted-foreground"}`}>{LETTERE[i]}</span>
                  <span className="font-semibold text-sm truncate" title={p.nome}>{p.nome}</span>
                  {verdetto.vincitore === i && <Trophy className="w-4 h-4 text-emerald-500 ml-auto shrink-0" />}
                </div>
                <div className="text-[11px] text-muted-foreground mt-1 truncate" title={`${p.progetto.name} · ${p.turniMacchina.name}`}>
                  {p.progetto.name} · {p.turniMacchina.name}
                </div>
                <div className="text-[11px] text-muted-foreground">{verdetto.tot[i]} indicatori a favore</div>
              </div>
            ))}
          </div>
          {piani.some((p) => !p.materialized) && (
            <div className="flex items-start gap-2 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              Un progetto non è materializzato in feed: le metriche di pianificazione sono a zero finché non lo sincronizzi.
            </div>
          )}

          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2 pt-1">
            <Gauge className="w-3.5 h-3.5" /> Turni macchina e guida
            <span className="ml-auto normal-case font-normal">{verdetto.t.map((x, i) => `${LETTERE[i]} ${x}`).join(" · ")}</span>
          </div>
          <div className="grid gap-4">
            <Sezione icon={<Bus className="w-4 h-4" />} title="Turni macchina" righe={rT.slice(0, 6)} piani={piani} />
            <Sezione icon={<Clock className="w-4 h-4" />} title="Turni guida" righe={rT.slice(6, 15)} piani={piani} />
            <Sezione icon={<Wallet className="w-4 h-4" />} title="Costi, incasso e margine" righe={rT.slice(15)} piani={piani} />
          </div>

          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2 pt-2">
            <MapIcon className="w-3.5 h-3.5" /> Pianificazione · servizio all'utenza
            <span className="ml-auto normal-case font-normal">{verdetto.p.map((x, i) => `${LETTERE[i]} ${x}`).join(" · ")}</span>
          </div>
          <div className="grid gap-4">
            <Sezione icon={<Route className="w-4 h-4" />} title="Rete, percorsi e territorio" righe={rP.slice(0, 7)} piani={piani} />
            <Sezione icon={<ArrowRightLeft className="w-4 h-4" />} title="Intermodalità e coincidenze" righe={rP.slice(7, 10)} piani={piani} />
            <Sezione icon={<Activity className="w-4 h-4" />} title="Traffico e rete" righe={rP.slice(10)} piani={piani} />
          </div>

          <p className="text-[11px] text-muted-foreground pt-2 flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5" />
            Il trofeo segna il piano migliore per ogni indicatore con una direzione; i neutri (corse, km, ore, incasso)
            restano informativi. Piani dello stesso progetto hanno la stessa pianificazione.
          </p>
        </>
      )}
    </div>
  );
}
