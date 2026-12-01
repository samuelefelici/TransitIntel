/**
 * CONFRONTO SCENARI — fino a quattro PIANI fianco a fianco.
 *
 * Un piano è un progetto Planning Studio con UN turno macchina e UN turno
 * guida scelti: nella stessa tabella stanno il servizio di oggi e più
 * soluzioni dello stesso progetto (la domenica attuale contro le soluzioni 1,
 * 3 e 5). Per ogni indicatore la coppa va accanto al piano migliore e la
 * colonna «Vince» dice chi è; sotto ogni valore c'è la differenza dal primo
 * piano, che fa da riferimento. Sopra le tabelle la CLASSIFICA, un medagliere
 * (classificaDelConfronto in confronto-righe.ts). «Stampa / PDF» apre lo stesso
 * confronto, classifica in prima pagina, in una finestra da stampare
 * (confronto-pdf.ts).
 *
 *   • Pianificazione: rete, copertura, intermodalità, traffico (del progetto)
 *   • Turni: vetture, km, costi a tariffe uniche, turni guida per tipo, cambi,
 *     incasso, margine, e i rapporti per persona, per vettura e per km
 *
 * Righe, vincitori e avvisi stanno in confronto-righe.ts (li usa anche il PDF).
 *
 * Dati da GET /api/planning/piani?ps= e GET /api/planning/compare-piani?p=…
 */
import { useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  GitCompareArrows, Loader2, AlertTriangle, Trophy, Plus, X, FileDown, Medal,
  Bus, Users, Map as MapIcon, Activity, ArrowRightLeft, Route, Gauge, Clock, Wallet, Scale, HeartPulse,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import { stampaInFinestra } from "@/lib/stampa-documento";
import {
  LETTERE, chiVince, migliore, scelteDelProgetto, sezioniDelConfronto, verdettoDelConfronto, avvisiDelConfronto, NOTA_COSTI,
  classificaDelConfronto, regolaDellaClassifica, eur2, nf, nf1,
  type Classifica, type Piano, type Riga, type ScenarioDelProgetto, type Sezione as SezioneDati,
} from "./confronto-righe";
import { confrontoHtml } from "./confronto-pdf";

export { scelteDelProgetto, migliore, vittorie, vincitori, chiVince, type Riga, type ScenarioDelProgetto } from "./confronto-righe";

interface PsProjectLite { id: string; name: string; materializedFeedId?: string | null }
interface Slot { ps: string; scelta: string }

const MAX_PIANI = 4;

const ICONE = { macchina: Bus, guida: Clock, carico: HeartPulse, costi: Wallet, rapporti: Scale, rete: Route, intermodalita: ArrowRightLeft, traffico: Activity };
function IconaSezione({ chiave }: { chiave: string }) {
  const I = ICONE[chiave as keyof typeof ICONE] ?? Gauge;
  return <I className="w-4 h-4" />;
}

/* ─── Tabella ─── */
function Sezione({ sezione, piani }: { sezione: SezioneDati; piani: Piano[] }) {
  return (
    <div className="rounded-xl border border-border bg-card overflow-x-auto">
      <div className="flex items-center gap-2 px-4 py-2.5 bg-muted/40 border-b border-border">
        <span className="text-primary"><IconaSezione chiave={sezione.chiave} /></span>
        <h3 className="text-sm font-semibold">{sezione.titolo}</h3>
      </div>
      <table className="w-full text-sm min-w-[620px]">
        <thead>
          <tr className="text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="px-3 py-1.5 text-left font-medium">Indicatore</th>
            {piani.map((p, i) => (
              <th key={p.chiave} className="px-3 py-1.5 text-right font-medium" title={p.nome}>
                {LETTERE[i]}
                <span className="block normal-case tracking-normal font-normal text-[10px] truncate max-w-[140px] ml-auto">{p.nome}</span>
              </th>
            ))}
            <th className="px-3 py-1.5 text-center font-medium w-20">Vince</th>
          </tr>
        </thead>
        <tbody>
          {sezione.righe.map((r: Riga, k) => {
            const best = migliore(r);
            const chi = chiVince(r);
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
                        {best === i && <Trophy className="w-3.5 h-3.5 text-emerald-500" aria-label="vince" />}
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
                <td className={`px-3 py-2 text-center align-top text-xs whitespace-nowrap ${chi.unico ? "font-bold text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`}
                  title={chi.unico ? `vince ${piani[best ?? 0]?.nome ?? ""}` : chi.testo === "—" ? "indicatore informativo" : "pari"}>
                  <span className="inline-flex items-center gap-1 justify-center">
                    {chi.unico && <Trophy className="w-3.5 h-3.5 text-emerald-500" />}
                    {chi.testo}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ─── Classifica ─── */
const COLORE_POSTO = ["bg-amber-400 text-amber-950", "bg-slate-300 text-slate-900", "bg-orange-300 text-orange-950"];

function Medaglie({ ori, argenti, bronzi }: { ori: number; argenti: number; bronzi: number }) {
  const una = (n: number, colore: string, nome: string) => (
    <span className="inline-flex items-center gap-1 tabular-nums" title={`${n} ${nome}`}>
      <Medal className={`w-4 h-4 ${colore}`} aria-hidden /> <span className="font-semibold">{n}</span>
      <span className="sr-only">{nome}</span>
    </span>
  );
  return (
    <span className="inline-flex items-center gap-3">
      {una(ori, "text-amber-500", "ori")}{una(argenti, "text-slate-400", "argenti")}{una(bronzi, "text-orange-600", "bronzi")}
    </span>
  );
}

function ClassificaDelConfronto({ classifica, piani }: { classifica: Classifica; piani: Piano[] }) {
  const dato = (etichetta: string, valore: string) => (
    <div className="min-w-[88px]">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{etichetta}</div>
      <div className="font-mono tabular-nums text-sm">{valore}</div>
    </div>
  );
  const o = (x: number | null | undefined, f: (v: number) => string) => (x == null ? "–" : f(x));
  return (
    <section aria-labelledby="titolo-classifica" className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-2.5 bg-muted/40 border-b border-border">
        <Trophy className="w-4 h-4 text-amber-500" />
        <h2 id="titolo-classifica" className="text-sm font-semibold">Classifica</h2>
        <span className="ml-auto text-[11px] text-muted-foreground">medagliere su {classifica.righeContate} indicatori</span>
      </div>
      <ol className="divide-y divide-border/60">
        {classifica.posti.map((p) => {
          const piano = piani[p.piano]!;
          const m = piano.metriche;
          const primo = p.posizione === 1;
          return (
            <li key={piano.chiave} className={`flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 ${primo ? "bg-amber-500/5" : ""}`}>
              <span className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center font-bold text-base ${COLORE_POSTO[p.posizione - 1] ?? "bg-muted text-muted-foreground"}`}
                aria-label={`${p.posizione}° posto`}>
                {p.posizione}°
              </span>
              <div className="min-w-0 flex-1 basis-56">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{LETTERE[p.piano]}</span>
                  <span className="font-semibold truncate" title={piano.nome}>{piano.nome}</span>
                </div>
                <div className="text-[11px] text-muted-foreground truncate" title={`${piano.progetto.name} · ${piano.turniMacchina.name}`}>
                  {piano.progetto.name} · {nf(m.corse)} corse · {nf(m.vetture)} vetture · {nf(m.persone ?? m.turni)} persone
                </div>
              </div>
              <Medaglie ori={p.ori} argenti={p.argenti} bronzi={p.bronzi} />
              <div className="flex flex-wrap gap-4">
                {dato("Costo per km", o(m.costoPerKm, eur2))}
                {dato("Margine per km", o(m.marginePerKm, eur2))}
                {dato("Km per persona", o(m.kmPerPersona, nf1))}
                {dato("Carico medio", o(m.caricoMedio, nf1))}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="px-4 py-2.5 text-[11px] text-muted-foreground border-t border-border bg-muted/20">{regolaDellaClassifica(classifica)}</p>
    </section>
  );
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

  const gruppi = useMemo(() => (piani ? sezioniDelConfronto(piani) : []), [piani]);
  const verdetto = useMemo(() => (piani ? verdettoDelConfronto(gruppi, piani.length) : null), [piani, gruppi]);
  const classifica = useMemo(() => (piani ? classificaDelConfronto(gruppi, piani) : null), [piani, gruppi]);
  const avvisi = useMemo(() => (piani ? avvisiDelConfronto(piani) : []), [piani]);
  const [avvisoStampa, setAvvisoStampa] = useState<string | null>(null);
  const esportaPdf = () => {
    if (!piani || !verdetto || !classifica) return;
    const ok = stampaInFinestra(confrontoHtml(piani, gruppi, verdetto, { classifica }), "Confronto Scenari");
    setAvvisoStampa(ok ? null : "Il browser ha bloccato la finestra di stampa: consenti le finestre a comparsa per Cerbero.");
  };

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

      {piani && verdetto && classifica && (
        <>
          <div className={`grid grid-cols-1 gap-3 ${piani.length > 2 ? "md:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-2"}`}>
            {piani.map((p, i) => {
              const posto = classifica.posti.find((x) => x.piano === i);
              const vince = classifica.vincitore === i;
              return (
                <div key={p.chiave} className={`rounded-lg p-3 border ${vince ? "border-emerald-500/60 bg-emerald-500/5" : "border-border bg-background"}`}>
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-bold px-1.5 py-0.5 rounded ${vince ? "bg-emerald-500 text-white" : "bg-muted text-muted-foreground"}`}>{LETTERE[i]}</span>
                    <span className="font-semibold text-sm truncate" title={p.nome}>{p.nome}</span>
                    {vince && <Trophy className="w-4 h-4 text-emerald-500 ml-auto shrink-0" />}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-1 truncate" title={`${p.progetto.name} · ${p.turniMacchina.name}`}>
                    {p.progetto.name} · {p.turniMacchina.name}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {posto ? `${posto.posizione}° in classifica · ` : ""}{verdetto.tot[i]} righe vinte
                  </div>
                </div>
              );
            })}
          </div>
          <ClassificaDelConfronto classifica={classifica} piani={piani} />
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" onClick={esportaPdf}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-md border border-border text-xs hover:bg-muted/40"
              title="Apre il confronto in una finestra: dalla stampa scegli «Salva come PDF»">
              <FileDown className="w-3.5 h-3.5" /> Stampa / PDF
            </button>
            {avvisoStampa && <span className="text-[11px] text-amber-600 dark:text-amber-400">{avvisoStampa}</span>}
          </div>
          {avvisi.map((a, k) => (
            <div key={k} className="flex items-start gap-2 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {a}
            </div>
          ))}

          {gruppi.map((g) => (
            <div key={g.chiave} className="space-y-4">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2 pt-1">
                {g.chiave === "turni" ? <Gauge className="w-3.5 h-3.5" /> : <MapIcon className="w-3.5 h-3.5" />} {g.titolo}
                <span className="ml-auto normal-case font-normal">{(verdetto.per[g.chiave] ?? []).map((x, i) => `${LETTERE[i]} ${x}`).join(" · ")}</span>
              </div>
              <div className="grid gap-4">
                {g.sezioni.map((s) => <Sezione key={s.chiave} sezione={s} piani={piani} />)}
              </div>
              {g.chiave === "turni" && <p className="text-[11px] text-muted-foreground">{NOTA_COSTI}</p>}
            </div>
          ))}

          <p className="text-[11px] text-muted-foreground pt-2 flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5" />
            La coppa sta accanto al valore del piano che vince la riga, e la colonna «Vince» dice chi è («A = B» se sono
            pari); gli indicatori neutri (corse, km, ore, incasso) restano informativi. La pianificazione di ogni piano
            viene dalle corse che i suoi turni coprono.
          </p>
        </>
      )}
    </div>
  );
}
