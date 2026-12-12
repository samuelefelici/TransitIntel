/**
 * Il banco delle polimetriche (tappa 7.50): tutte le linee della polimetrica
 * della bigliettazione in un elenco a sinistra, e a destra la linea scelta in
 * due schede, i passi del lavoro:
 *
 * 1. «La polimetrica»: com'è nella bigliettazione (SchedaLinea, tappa 7.46);
 * 2. «Affianca al tuo percorso»: la linea del programma a cui corrisponde,
 *    i due percorsi affiancati punto per fermata (ConfrontoLinea con
 *    AffiancaPercorsi) e, alla fine, «Crea i nodi nell'editor», che apre il
 *    percorso nell'editor delle polimetriche coi nodi già messi.
 *
 * Si passa da una linea all'altra senza tornare all'elenco. Le scelte sono
 * quelle di sempre: l'abbinamento della linea (PUT …/ufficiale/abbinamenti)
 * e quello dei punti (PUT …/ufficiale/linea/punti). Nessuna API nuova.
 */
import React from "react";
import { ArrowLeft, Check, Loader2, Search } from "lucide-react";
import type { FasciaKm } from "@/lib/fasce-km";
import { ConfrontoLinea, type NodiDaApplicare } from "./ConfrontoLinea";
import { SchedaLinea } from "./SchedaLinea";
import {
  conteggi, ETICHETTE_FILTRO, filtrate, statoDellaLinea, testoProposta, vociPerLinea,
  type Decisione, type Filtro, type StatoUfficiale,
} from "@/lib/polimetrica-ufficiale";
import type { VoceRiepilogo } from "@/lib/polimetrica-confronto";
import { salvatiPerLinea } from "@/lib/polimetrica-affianca";

export type SchedaBanco = "guarda" | "affianca";

const FILTRI: Filtro[] = ["tutte", "da_abbinare", "abbinata", "esclusa"];
/* i valori della tendina della linea del programma, come nell'elenco delle linee */
const ESCLUSA = "esclusa";
const DI_LINEA = "linea:";

const PALLINO_STATO = {
  da_abbinare: "bg-amber-400",
  abbinata: "bg-emerald-400",
  esclusa: "bg-emerald-800",
} as const;
const TESTO_STATO = { da_abbinare: "da abbinare", abbinata: "abbinata", esclusa: "esclusa" } as const;

export function BancoPolimetriche({ importId, fasce, stato, voci, linea, scheda, onApri, onChiudi, onDecidi, onUsaNodi, onCambiato }: {
  importId: string;
  fasce: readonly FasciaKm[];
  stato: StatoUfficiale;
  /** i percorsi delle linee abbinate col loro stato (dal riepilogo), per contare i salvati; null finché non arrivano */
  voci: readonly VoceRiepilogo[] | null;
  linea: string;
  scheda: SchedaBanco;
  onApri: (linea: string, scheda: SchedaBanco) => void;
  onChiudi: () => void;
  onDecidi: (d: Decisione[]) => Promise<void>;
  onUsaNodi: (n: NodiDaApplicare) => void;
  /** un abbinamento dei punti è stato salvato o tolto: i conti dell'elenco si rileggono */
  onCambiato: () => void;
}) {
  const [filtro, setFiltro] = React.useState<Filtro>("tutte");
  const [cerca, setCerca] = React.useState("");
  const [inCorso, setInCorso] = React.useState(false);
  const [versione, setVersione] = React.useState(0);

  const l = stato.linee.find((x) => x.linea === linea) ?? null;
  const s = l ? statoDellaLinea(l) : null;
  const c = conteggi(stato.linee);
  const visibili = filtrate(stato.linee, filtro, cerca);
  const salvati = React.useMemo(() => (voci ? salvatiPerLinea(voci) : null), [voci]);
  const vociLinea = React.useMemo(() => (l ? vociPerLinea(l, stato.lineeAzienda) : []), [l, stato.lineeAzienda]);
  const candidate = vociLinea.filter((v) => v.candidata), altre = vociLinea.filter((v) => !v.candidata);

  /* la linea del programma cambia: il confronto si riapre solo quando il salvataggio è finito */
  const decidi = async (d: Decisione) => {
    setInCorso(true);
    try { await onDecidi([d]); } finally { setInCorso(false); setVersione((v) => v + 1); }
  };
  const scegliLinea = (valore: string) => {
    if (!l) return;
    void decidi({ lineaUfficiale: l.linea, linea: valore.startsWith(DI_LINEA) ? valore.slice(DI_LINEA.length) : null, esclusa: valore === ESCLUSA });
  };

  const linguetta = (id: SchedaBanco, numero: number, testo: string) => (
    <button type="button" role="tab" aria-selected={scheda === id} onClick={() => onApri(linea, id)}
      className={`text-[12px] px-3 py-1.5 rounded-lg border flex items-center gap-2 transition-colors ${scheda === id ? "bg-emerald-500/25 border-emerald-400/50 text-emerald-50" : "border-emerald-800/50 text-emerald-300/80 hover:bg-emerald-500/10"}`}>
      <span className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center ${scheda === id ? "bg-emerald-400 text-emerald-950" : "bg-emerald-900/70 text-emerald-300"}`}>{numero}</span>
      {testo}
    </button>
  );

  return (
    <div className="h-full min-h-0 flex text-emerald-50">
      {/* ── Le linee della bigliettazione ── */}
      <aside className="w-60 lg:w-72 shrink-0 min-h-0 flex flex-col border-r border-emerald-900/40 bg-emerald-950/30">
        <div className="p-3 space-y-2 border-b border-emerald-900/40">
          <button type="button" onClick={onChiudi}
            className="text-[12px] px-2.5 py-1 rounded-lg border border-emerald-700/50 text-emerald-300/80 hover:bg-emerald-500/10 flex items-center gap-1.5">
            <ArrowLeft className="w-3.5 h-3.5" /> Torna all'elenco
          </button>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400/70">Polimetriche della bigliettazione</p>
          <label className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-emerald-950/50 border border-emerald-800/50 focus-within:border-emerald-500/60">
            <Search className="w-3 h-3 text-emerald-400/60" />
            <input id="banco-cerca" value={cerca} onChange={(e) => setCerca(e.target.value)} placeholder="Cerca una linea o un capolinea"
              aria-label="Cerca una linea della bigliettazione o un capolinea"
              className="bg-transparent text-[12px] text-emerald-100 placeholder:text-emerald-500/40 focus:outline-none w-full min-w-0" />
          </label>
          <div role="group" aria-label="Filtra le linee" className="flex flex-wrap gap-1">
            {FILTRI.map((f) => (
              <button key={f} type="button" onClick={() => setFiltro(f)} aria-pressed={filtro === f}
                className={`text-[10px] px-2 py-0.5 rounded-full border transition-colors ${filtro === f ? "bg-emerald-500/25 border-emerald-400/50 text-emerald-50" : "border-emerald-800/50 text-emerald-300/70 hover:bg-emerald-500/10"}`}>
                {ETICHETTE_FILTRO[f]} <span className="tabular-nums opacity-70">{c[f]}</span>
              </button>
            ))}
          </div>
        </div>
        <nav aria-label="Linee della bigliettazione" className="flex-1 min-h-0 overflow-y-auto divide-y divide-emerald-900/30">
          {visibili.map((x) => {
            const sx = statoDellaLinea(x), attiva = x.linea === linea, n = salvati?.get(x.linea);
            return (
              <button key={x.linea} type="button" onClick={() => onApri(x.linea, scheda)} aria-current={attiva ? "true" : undefined}
                className={`w-full text-left px-3 py-2 transition-colors ${attiva ? "bg-emerald-500/20" : "hover:bg-emerald-500/10"} ${sx === "esclusa" ? "opacity-60" : ""}`}>
                <span className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${PALLINO_STATO[sx]}`} title={TESTO_STATO[sx]} />
                  <span className="font-mono font-semibold text-[12px] text-emerald-100">{x.linea}</span>
                  {sx === "abbinata" && <span className="text-[10px] text-emerald-400/60 font-mono">→ {x.abbinata}</span>}
                  {n && (
                    <span className={`ml-auto text-[10px] tabular-nums px-1.5 rounded ${n.salvati === n.totale ? "bg-emerald-500/20 text-emerald-200" : "text-emerald-400/60"}`}
                      title={`${n.salvati} percorsi su ${n.totale} con l'abbinamento salvato`}>
                      {n.salvati === n.totale ? <Check className="inline w-3 h-3" /> : null} {n.salvati}/{n.totale}
                    </span>
                  )}
                </span>
                <span className="block text-[11px] text-emerald-300/60 truncate pl-4">
                  {x.da ? `${x.da} → ${x.a}` : "senza punti tariffari"}
                </span>
              </button>
            );
          })}
          {visibili.length === 0 && <p className="px-3 py-4 text-[11px] text-emerald-400/50 italic">Nessuna linea per questo filtro.</p>}
        </nav>
      </aside>

      {/* ── La linea scelta ── */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <div className="px-4 pt-3 pb-2 space-y-2 border-b border-emerald-900/40">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="text-base font-bold text-emerald-200">Linea <span className="font-mono">{linea}</span> della bigliettazione</h2>
            {l && <span className="text-[12px] text-emerald-300/70">{l.da ? `${l.da} → ${l.a}` : "senza punti tariffari"} · {l.percorsi} percorsi · {l.punti} punti · {l.righe} righe</span>}
            {s && <span className="text-[11px] flex items-center gap-1.5 text-emerald-300/80"><span className={`w-2 h-2 rounded-full ${PALLINO_STATO[s]}`} />{TESTO_STATO[s]}</span>}
          </div>
          <div role="tablist" aria-label="I passi del lavoro sulla linea" className="flex flex-wrap items-center gap-2">
            {linguetta("guarda", 1, "La polimetrica")}
            {linguetta("affianca", 2, "Affianca al tuo percorso")}
            <span className="text-[11px] text-emerald-400/60 flex items-center gap-2">
              <span className="w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center bg-emerald-900/70 text-emerald-300">3</span>
              poi «Crea i nodi nell'editor», in fondo all'affiancamento
            </span>
          </div>
        </div>

        {scheda === "guarda" ? (
          <div className="flex-1 min-h-0">
            <SchedaLinea key={linea} importId={importId} linea={linea} fasce={fasce} incorporata
              onIndietro={onChiudi} onConfronta={() => onApri(linea, "affianca")} />
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col">
            {/* la linea del programma a cui corrisponde */}
            {l && (
              <div className="px-4 pt-3 flex flex-wrap items-center gap-2">
                <label htmlFor="banco-linea-programma" className="text-[12px] text-emerald-300/80">Linea del tuo programma</label>
                <select id="banco-linea-programma" disabled={inCorso}
                  value={s === "esclusa" ? ESCLUSA : l.abbinata != null ? DI_LINEA + l.abbinata : ""} onChange={(e) => scegliLinea(e.target.value)}
                  className={`text-[12px] px-2 py-1 rounded-lg bg-emerald-950/60 border text-emerald-100 focus:outline-none focus:border-emerald-400/70 max-w-80 disabled:opacity-50 ${s === "da_abbinare" ? "border-amber-500/40" : "border-emerald-800/50"}`}>
                  <option value="">— da abbinare —</option>
                  <option value={ESCLUSA}>Esclusa dal confronto</option>
                  {candidate.length > 0 && (
                    <optgroup label="Dove si ritrovano i suoi punti">
                      {candidate.map((v) => <option key={v.codice} value={DI_LINEA + v.codice}>{v.etichetta}</option>)}
                    </optgroup>
                  )}
                  <optgroup label={candidate.length > 0 ? "Le altre linee" : "Le linee del programma"}>
                    {altre.map((v) => <option key={v.codice} value={DI_LINEA + v.codice}>{v.etichetta}</option>)}
                  </optgroup>
                </select>
                {s === "da_abbinare" && l.proposta != null && (
                  <button type="button" disabled={inCorso} onClick={() => void decidi({ lineaUfficiale: l.linea, linea: l.proposta, esclusa: false })}
                    title={`Abbina alla linea ${l.proposta}: ${testoProposta(l)}`}
                    className="text-[12px] px-2.5 py-1 rounded-lg bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400 disabled:opacity-40 flex items-center gap-1.5">
                    <Check className="w-3.5 h-3.5" /> Abbina alla linea {l.proposta} <span className="font-normal opacity-80">· {testoProposta(l)}</span>
                  </button>
                )}
                {inCorso && <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400/60" aria-label="Salvo" />}
              </div>
            )}
            <div className="flex-1 min-h-0">
              {inCorso ? (
                <div className="h-full flex items-center justify-center text-emerald-400/50"><Loader2 className="w-6 h-6 animate-spin" /></div>
              ) : l?.abbinata ? (
                <ConfrontoLinea key={`${linea}\u0000${l.abbinata}\u0000${versione}`} importId={importId} linea={linea} fasce={fasce} incorporata
                  onIndietro={onChiudi} onUsaNodi={onUsaNodi} onCambiato={onCambiato} />
              ) : (
                <p className="p-4 text-[12px] text-emerald-300/70 max-w-2xl">
                  {s === "esclusa"
                    ? "Questa linea è esclusa dal confronto. Se invece corrisponde a una linea del tuo programma, sceglila qui sopra."
                    : "Scegli qui sopra la linea del tuo programma a cui corrisponde: in cima ci sono quelle dove Cerbero ritrova più punti tariffari. Poi i suoi percorsi si affiancano a quelli della bigliettazione."}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
