/**
 * La scheda di una linea della bigliettazione (tappa 7.46): la polimetrica
 * com'è nella bigliettazione, prima di qualsiasi confronto. A sinistra i punti
 * tariffari di un percorso in fila, alla distanza dei loro km; a destra la
 * matrice a gradoni delle sue righe, colorata con quello che non torna; sotto
 * l'elenco delle coppie da guardare. Vale anche per una linea non abbinata.
 *
 * API: /api/fares/polimetriche/ufficiale/linea (routes/fares-polimetriche-ufficiale.ts).
 * I conti in lib/polimetrica-vista.ts.
 */
import React from "react";
import { AlertTriangle, ArrowLeft, GitCompareArrows, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import type { FasciaKm } from "@/lib/fasce-km";
import type { DettaglioLinea, PercorsoUfficiale, PuntoUfficiale } from "@/lib/polimetrica-confronto";
import {
  caselleCheNonTornano, ETICHETTE_PROBLEMA, fasceDalCapolinea, matriceBigliettazione, nodoDi, PROBLEMI, puntiCheTornanoIndietro, riassuntoVista,
  type Cella, type MatriceBigliettazione, type Problema,
} from "@/lib/polimetrica-vista";

const km1 = (n: number | null) => (n == null ? "—" : n.toLocaleString("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 2 }));
const chiave = (p: { percorso: string; direzione: string }) => `${p.percorso}\u0000${p.direzione}`;
const nomeDi = (p: PuntoUfficiale) => p.nome ?? p.codice;
/* la fascia 0 o vuota vuol dire che la coppia non si vende */
const testoFascia = (f: number | null) => (f == null || f === 0 ? "senza fascia" : `fascia ${f}`);

/* il colore del binario per fascia dal capolinea: si ripete dopo sei fasce */
const BINARIO = ["bg-emerald-400", "bg-teal-400", "bg-sky-400", "bg-indigo-400", "bg-violet-400", "bg-fuchsia-400"];
const binario = (f: number | null) => (f == null ? "bg-emerald-700" : BINARIO[(f - 1) % BINARIO.length]!);
/* una casella che torna: più è alta la fascia, più è chiara */
const TORNA = ["bg-emerald-900/70", "bg-emerald-800/70", "bg-emerald-700/70", "bg-emerald-600/70", "bg-emerald-500/70", "bg-emerald-400/70"];
const torna = (f: number | null) => (f == null || f < 1 ? TORNA[0]! : TORNA[Math.min(f, TORNA.length) - 1]!);
const RIGHE_SPENTE = { backgroundImage: "repeating-linear-gradient(45deg, transparent, transparent 3px, rgba(125,211,252,0.25) 3px, rgba(125,211,252,0.25) 6px)" };

const COLORE_PROBLEMA: Record<Problema, string> = {
  fascia: "text-rose-300", manca: "text-rose-300", spenta: "text-sky-300", km: "text-amber-300", forzata: "text-violet-300",
};

/* la distanza fra due punti nello schema: 9 px per km, fra 16 e 60 px */
const passo = (km: number) => Math.round(Math.min(60, Math.max(16, km * 9)));

/** Cosa dice una casella, in una frase per problema. */
function spiegazioni(c: Cella): string[] {
  const da = c.da.nome, a = c.a.nome, kmRiga = c.riga?.km ?? null;
  return c.problemi.map((x) => {
    switch (x) {
      case "manca": return `La bigliettazione non ha una riga per la coppia ${da} – ${a}.`;
      case "spenta": return "La riga c'è ma è senza fascia: la coppia non si vende.";
      case "fascia": return `La riga dice fascia ${c.fascia}, ma ${km1(kmRiga ?? c.kmPunti)} km con le fasce dell'azienda sono fascia ${c.fasciaDeiKm}.`;
      case "forzata": return `La riga è scritta a mano con la fascia ${c.fascia}; i suoi ${km1(kmRiga ?? c.kmPunti)} km sarebbero fascia ${c.fasciaDeiKm}. Può essere una scelta voluta.`;
      case "km": return `La riga dice ${km1(kmRiga)} km, ma fra i due punti tariffari ci sono ${km1(c.kmPunti)} km.`;
    }
  });
}

function titoloCasella(c: Cella): string {
  const riga = c.riga ? `riga: ${km1(c.riga.km)} km, ${testoFascia(c.fascia)}` : "nessuna riga";
  const dettagli = c.problemi.length ? ` · ${c.problemi.map((x) => ETICHETTE_PROBLEMA[x]).join(", ")}` : " · torna";
  return `${c.da.nome} → ${c.a.nome} · ${riga} · fra i punti ${km1(c.kmPunti)} km${c.fasciaDeiKm != null ? ` (fascia ${c.fasciaDeiKm})` : ""}${dettagli}`;
}

export function SchedaLinea({ importId, linea, fasce, onIndietro, onConfronta, incorporata = false }: {
  importId: string; linea: string; fasce: readonly FasciaKm[];
  onIndietro: () => void;
  /** apre il confronto con la linea dell'azienda abbinata */
  onConfronta: (linea: string) => void;
  /** dentro il banco delle polimetriche (tappa 7.50): il titolo e il ritorno li ha il banco */
  incorporata?: boolean;
}) {
  const [dettaglio, setDettaglio] = React.useState<DettaglioLinea | null>(null);
  const [errore, setErrore] = React.useState<string | null>(null);
  const [aperto, setAperto] = React.useState<string | null>(null);
  const [scelta, setScelta] = React.useState<{ r: number; c: number } | null>(null);
  const [filtro, setFiltro] = React.useState<Problema | null>(null);

  React.useEffect(() => {
    let vivo = true;
    apiFetch<DettaglioLinea>(`/api/fares/polimetriche/ufficiale/linea?codice=${encodeURIComponent(linea)}&importId=${encodeURIComponent(importId)}`)
      .then((d) => {
        if (!vivo) return;
        setDettaglio(d);
        setAperto(d.percorsi[0] ? chiave(d.percorsi[0]) : null);
        setErrore(null);
      })
      .catch((e: any) => { if (vivo) setErrore(e?.message || "Linea non leggibile"); });
    return () => { vivo = false; };
  }, [importId, linea]);

  const percorso: PercorsoUfficiale | null = dettaglio?.percorsi.find((p) => chiave(p) === aperto) ?? null;
  const matrice = React.useMemo(
    () => (percorso && dettaglio ? matriceBigliettazione(percorso, dettaglio.righe, fasce) : null),
    [percorso, dettaglio, fasce]);
  React.useEffect(() => { setScelta(null); setFiltro(null); }, [aperto]);

  if (errore) return (
    <div className="p-6 space-y-3">
      <p role="alert" className="text-sm text-red-300">{errore}</p>
      {!incorporata && <button type="button" onClick={onIndietro} className="text-[12px] text-emerald-300 hover:underline flex items-center gap-1"><ArrowLeft className="w-3.5 h-3.5" /> Indietro</button>}
    </div>
  );
  if (!dettaglio) return <div className="h-full flex items-center justify-center text-emerald-400/50"><Loader2 className="w-6 h-6 animate-spin" /></div>;

  const cella = matrice && scelta ? matrice.celle[scelta.r]?.[scelta.c] ?? null : null;
  const r = matrice && percorso ? riassuntoVista(matrice, percorso.punti) : null;

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4 text-emerald-50">
      {!incorporata && <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={onIndietro}
          className="text-[12px] px-2.5 py-1.5 rounded-lg border border-emerald-700/50 text-emerald-300/80 hover:bg-emerald-500/10 flex items-center gap-1.5">
          <ArrowLeft className="w-3.5 h-3.5" /> Indietro
        </button>
        <h2 className="text-base font-bold text-emerald-200">
          Linea <span className="font-mono">{dettaglio.linea}</span> della bigliettazione
          <span className="ml-2 text-[12px] font-normal text-emerald-400/70">
            {dettaglio.abbinata ? <>abbinata alla linea <span className="font-mono text-emerald-200">{dettaglio.abbinata}</span></> : "non ancora abbinata"}
          </span>
        </h2>
        {dettaglio.abbinata && (
          <button type="button" onClick={() => onConfronta(dettaglio.linea)}
            title={`Confronta con la linea ${dettaglio.abbinata}: i punti sulle fermate, i km e le fasce nuove`}
            className="ml-auto text-[12px] px-3 py-1.5 rounded-lg bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400 flex items-center gap-1.5">
            <GitCompareArrows className="w-3.5 h-3.5" /> Confronta col programma
          </button>
        )}
      </div>}
      <p className="text-[12px] text-emerald-300/70 max-w-3xl">
        La polimetrica com'è nella bigliettazione. Ogni casella della matrice è una coppia di nodi: il numero è la fascia della sua riga.
        Qui si guarda se le righe tornano fra loro (la fascia coi km, i km coi punti); il confronto col programma viene dopo.
      </p>

      {dettaglio.percorsi.length > 0 && (
        <div role="tablist" aria-label="Percorsi della linea nella bigliettazione" className="flex flex-wrap gap-1.5">
          {dettaglio.percorsi.map((p) => {
            const k = chiave(p), attivo = k === aperto;
            const primo = p.punti[0], ultimo = p.punti[p.punti.length - 1];
            return (
              <button key={k} type="button" role="tab" aria-selected={attivo} onClick={() => setAperto(k)}
                className={`text-[11px] px-2.5 py-1.5 rounded-lg border text-left transition-colors ${attivo ? "bg-emerald-500/25 border-emerald-400/50 text-emerald-50" : "border-emerald-800/50 text-emerald-300/70 hover:bg-emerald-500/10"}`}>
                <span className="font-semibold">Percorso {p.percorso} · direzione {p.direzione}</span>
                <span className="block text-[10px] opacity-80">{primo ? nomeDi(primo) : "—"} → {ultimo ? nomeDi(ultimo) : "—"} · {p.punti.length} punti</span>
              </button>
            );
          })}
        </div>
      )}

      {fasce.length === 0 && (
        <p className="text-[12px] px-3 py-2 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-200">
          Mancano le fasce chilometriche dell'azienda: le fasce delle righe non si possono controllare. I km sì.
        </p>
      )}

      {dettaglio.percorsi.length === 0 && <SoloRighe dettaglio={dettaglio} />}

      {percorso && matrice && r && (
        <>
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            <Pillola>{r.nodi} nodi</Pillola>
            <Pillola>{r.localita} punti</Pillola>
            <Pillola>{r.coppie} coppie</Pillola>
            <Pillola tono="text-emerald-200">{r.coerenti} tornano</Pillola>
            {PROBLEMI.filter((x) => r.perProblema[x] > 0).map((x) => (
              <Pillola key={x} tono={COLORE_PROBLEMA[x]}>{r.perProblema[x]} {ETICHETTE_PROBLEMA[x]}</Pillola>
            ))}
            {r.indietro > 0 && <Pillola tono="text-amber-300">{r.indietro} punti coi km che tornano indietro</Pillola>}
          </div>

          <div className="flex flex-col lg:flex-row gap-4 items-start">
            <Schema punti={percorso.punti} matrice={matrice} fasce={fasce} cella={cella} />
            <div className="flex-1 min-w-0 space-y-3 w-full">
              <Matrice matrice={matrice} scelta={scelta} onScegli={setScelta} />
              <Legenda />
              {cella ? <Dettaglio cella={cella} /> : (
                <p className="text-[11px] text-emerald-400/60 italic">Tocca una casella per vedere la sua riga.</p>
              )}
            </div>
          </div>

          <CosaNonTorna matrice={matrice} filtro={filtro} onFiltro={setFiltro} scelta={scelta} onScegli={setScelta} />
        </>
      )}
    </div>
  );
}

function Pillola({ children, tono = "text-emerald-300/80" }: { children: React.ReactNode; tono?: string }) {
  return <span className={`px-2 py-0.5 rounded-full border border-emerald-800/50 bg-emerald-950/40 tabular-nums ${tono}`}>{children}</span>;
}

/** I punti tariffari in fila, distanziati coi loro km; il binario prende il colore della fascia dal capolinea. */
function Schema({ punti, matrice, fasce, cella }: {
  punti: readonly PuntoUfficiale[]; matrice: MatriceBigliettazione; fasce: readonly FasciaKm[]; cella: Cella | null;
}) {
  const ordinati = React.useMemo(() => [...punti].sort((x, y) => x.ordine - y.ordine), [punti]);
  const fasceDiQui = React.useMemo(() => fasceDalCapolinea(ordinati, fasce), [ordinati, fasce]);
  const indietro = React.useMemo(() => new Set(puntiCheTornanoIndietro(ordinati).map((x) => x.ordine)), [ordinati]);
  const numero = React.useMemo(() => new Map(matrice.nodi.map((n, i) => [n.nodo, i + 1])), [matrice]);
  const accesi = new Set(cella ? [cella.da.nodo, cella.a.nodo] : []);
  /* i punti che danno i km ai nodi: nello schema sono i pallini pieni */
  const deiNodi = React.useMemo(() => new Set(matrice.nodi.map((n) => n.punto)), [matrice]);

  return (
    <section aria-label="I punti tariffari del percorso" className="lg:w-80 w-full shrink-0 rounded-xl border border-emerald-900/40 bg-emerald-950/30 p-3">
      <h3 className="text-[12px] font-semibold text-emerald-200 mb-2">Il percorso nella bigliettazione</h3>
      <ol className="text-[12px]">
        {ordinati.map((p, i) => {
          const nodo = nodoDi(p), diNodo = deiNodi.has(p.ordine);
          const gap = i === 0 ? 0 : passo(Math.max(0, p.km - ordinati[i - 1]!.km));
          const cambiaFascia = i > 0 && fasceDiQui[i] !== fasceDiQui[i - 1];
          const acceso = diNodo && accesi.has(nodo);
          return (
            <li key={p.ordine} className="flex items-end gap-2">
              <span className="w-12 shrink-0 text-right tabular-nums text-[11px] text-emerald-400/70 leading-5">{km1(p.km)}</span>
              {/* il binario va dal centro del pallino prima al centro di questo: 10 px sopra la riga, 10 px dentro il pallino */}
              <span className="relative w-4 shrink-0" style={{ paddingTop: gap }}>
                {i > 0 && <span aria-hidden className={`absolute left-1/2 -translate-x-1/2 w-1 rounded-sm ${binario(fasceDiQui[i] ?? null)}`} style={{ top: -10, height: gap + 20 }} />}
                <span className="relative h-5 flex items-center justify-center">
                  <span aria-hidden className={`rounded-full ${diNodo
                    ? `w-2.5 h-2.5 bg-emerald-50 ${acceso ? "ring-2 ring-white ring-offset-2 ring-offset-emerald-950" : ""}`
                    : "w-1.5 h-1.5 border border-emerald-300/70 bg-emerald-950"}`} />
                </span>
              </span>
              <span className="min-w-0 flex-1 leading-5 flex items-baseline gap-1.5">
                {diNodo && <span className="text-[10px] tabular-nums text-emerald-400/70">{numero.get(nodo)}</span>}
                <span className={`truncate ${diNodo ? "text-emerald-50 font-medium" : "text-emerald-300/70"} ${acceso ? "underline decoration-white/60 underline-offset-2" : ""}`} title={`${nomeDi(p)} · codice ${p.codice}`}>
                  {nomeDi(p)}
                </span>
                {!diNodo && (
                  <span className="text-[10px] text-emerald-500/60 whitespace-nowrap">
                    {p.codice === nodo ? "ci ripassa" : `→ ${matrice.nodi.find((n) => n.nodo === nodo)?.nome ?? nodo}`}
                  </span>
                )}
                {cambiaFascia && fasceDiQui[i] != null && <span className="text-[10px] text-emerald-400/60 whitespace-nowrap">fascia {fasceDiQui[i]}</span>}
                {indietro.has(p.ordine) && (
                  <span className="text-amber-300" title="I km di questo punto sono più bassi di quelli del punto prima"><AlertTriangle className="w-3 h-3 inline" /></span>
                )}
              </span>
            </li>
          );
        })}
      </ol>
      <p className="mt-2 text-[10px] text-emerald-400/60">
        Pallino pieno: nodo tariffario, col suo numero nella matrice. Pallino vuoto: località che fa capo a un nodo.
        {fasce.length > 0 ? " Il colore del binario è la fascia contata dal primo punto." : ""}
      </p>
    </section>
  );
}

function classeCasella(c: Cella): string {
  const p = c.problemi[0];
  if (p === "fascia") return "bg-rose-500/75 text-white";
  if (p === "manca") return "border border-dashed border-rose-400/60 text-rose-300";
  if (p === "spenta") return "bg-sky-950/40 text-sky-200";
  return `${torna(c.fascia)} text-emerald-50`;
}

/** La matrice a gradoni: una riga per nodo di arrivo, una colonna per nodo di partenza. */
function Matrice({ matrice, scelta, onScegli }: {
  matrice: MatriceBigliettazione; scelta: { r: number; c: number } | null; onScegli: (s: { r: number; c: number }) => void;
}) {
  const { nodi, celle } = matrice;
  if (nodi.length < 2) return <p className="text-[12px] text-emerald-300/70">Questo percorso ha un solo nodo tariffario: non ci sono coppie.</p>;
  return (
    <div className="rounded-xl border border-emerald-900/40 bg-emerald-950/20 p-2 overflow-auto max-h-[70vh]">
      <table className="border-separate" style={{ borderSpacing: 2 }} aria-label="Matrice delle fasce della bigliettazione">
        <thead>
          <tr>
            <th className="sticky left-0 top-0 z-20 bg-emerald-950" />
            {nodi.slice(0, -1).map((n, c) => (
              <th key={n.nodo} scope="col" title={n.nome}
                className={`sticky top-0 z-10 bg-emerald-950 w-[22px] min-w-[22px] text-[9px] font-normal tabular-nums ${scelta?.c === c ? "text-white" : "text-emerald-400/60"}`}>
                {c + 1}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {nodi.slice(1).map((n, i) => {
            const r = i + 1;
            return (
              <tr key={n.nodo}>
                <th scope="row" title={`${n.nome} · ${km1(n.km)} km`}
                  className={`sticky left-0 z-10 bg-emerald-950 pr-1.5 text-left font-normal text-[10px] whitespace-nowrap ${scelta?.r === r ? "text-white" : "text-emerald-300/80"}`}>
                  <span className="tabular-nums text-emerald-500/70 mr-1">{r + 1}</span>
                  <span className="inline-block max-w-40 truncate align-bottom">{n.nome}</span>
                </th>
                {celle[r]!.map((x, c) => {
                  const scelto = scelta?.r === r && scelta?.c === c;
                  const testo = x.problemi[0] === "manca" ? "·" : x.problemi[0] === "spenta" ? "—" : String(x.fascia);
                  return (
                    <td key={c} className="p-0">
                      <button type="button" onClick={() => onScegli({ r, c })} title={titoloCasella(x)} aria-label={titoloCasella(x)} aria-pressed={scelto}
                        style={x.problemi[0] === "spenta" ? RIGHE_SPENTE : undefined}
                        className={`relative block w-[22px] h-[22px] rounded-[3px] text-[10px] leading-[22px] text-center tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${classeCasella(x)} ${x.problemi.includes("forzata") ? "ring-1 ring-inset ring-violet-400" : ""} ${scelto ? "ring-2 ring-white" : ""}`}>
                        {testo}
                        {x.problemi.includes("km") && <span aria-hidden className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-amber-400" />}
                      </button>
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

function Legenda() {
  const voce = (campione: React.ReactNode, testo: string) => (
    <span className="flex items-center gap-1.5">{campione}<span>{testo}</span></span>
  );
  const box = "inline-block w-3.5 h-3.5 rounded-[3px] text-[9px] leading-[14px] text-center";
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-emerald-300/80">
      {voce(<span className={`${box} bg-emerald-700/70 text-emerald-50`}>2</span>, "torna (più chiaro = fascia più alta)")}
      {voce(<span className={`${box} bg-rose-500/75 text-white`}>1</span>, ETICHETTE_PROBLEMA.fascia)}
      {voce(<span className={`${box} border border-dashed border-rose-400/60 text-rose-300`}>·</span>, ETICHETTE_PROBLEMA.manca)}
      {voce(<span className={`${box} bg-sky-950/40 text-sky-200`} style={RIGHE_SPENTE}>—</span>, ETICHETTE_PROBLEMA.spenta)}
      {voce(<span className={`${box} relative bg-emerald-800/70`}><span className="absolute top-0.5 right-0.5 w-1 h-1 rounded-full bg-amber-400" /></span>, ETICHETTE_PROBLEMA.km)}
      {voce(<span className={`${box} bg-emerald-800/70 ring-1 ring-inset ring-violet-400`} />, ETICHETTE_PROBLEMA.forzata)}
    </div>
  );
}

function Dettaglio({ cella: c }: { cella: Cella }) {
  const voce = (nome: string, valore: React.ReactNode) => (
    <div><dt className="text-[10px] uppercase tracking-wider text-emerald-400/60">{nome}</dt><dd className="tabular-nums text-emerald-100">{valore}</dd></div>
  );
  return (
    <section aria-live="polite" className="rounded-xl border border-emerald-800/50 bg-emerald-950/40 p-3 space-y-2">
      <h3 className="text-[12px] font-semibold text-emerald-100">
        {c.da.nome} <span className="text-emerald-400/60">→</span> {c.a.nome}
        <span className="ml-2 font-mono text-[10px] text-emerald-400/60">{c.da.nodo} – {c.a.nodo}</span>
      </h3>
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[12px]">
        {voce("Fascia della riga", c.riga ? (c.fascia ? c.fascia : "senza fascia") : "nessuna riga")}
        {voce("Km della riga", c.riga ? km1(c.riga.km) : "—")}
        {voce("Km fra i punti", `${km1(c.kmPunti)} (${km1(c.da.km)} → ${km1(c.a.km)})`)}
        {voce("Fascia dei km", c.fasciaDeiKm ?? "—")}
        {c.riga && voce("Tariffario", c.riga.tariffario ?? "—")}
        {c.riga && voce("Scritta a mano", c.riga.forzata ? "sì" : "no")}
      </dl>
      {c.problemi.length === 0
        ? <p className="text-[12px] text-emerald-300">Questa coppia torna.</p>
        : (
          <ul className="space-y-1 text-[12px]">
            {spiegazioni(c).map((t, i) => <li key={i} className={COLORE_PROBLEMA[c.problemi[i]!]}>{t}</li>)}
          </ul>
        )}
    </section>
  );
}

const MASSIMO_ELENCO = 200;

/** Le coppie che non tornano, in fila; si filtrano per problema e si aprono nella matrice. */
function CosaNonTorna({ matrice, filtro, onFiltro, scelta, onScegli }: {
  matrice: MatriceBigliettazione; filtro: Problema | null; onFiltro: (p: Problema | null) => void;
  scelta: { r: number; c: number } | null; onScegli: (s: { r: number; c: number }) => void;
}) {
  const tutte = React.useMemo(() => caselleCheNonTornano(matrice), [matrice]);
  const visibili = filtro ? tutte.filter((c) => c.problemi.includes(filtro)) : tutte;
  const indice = React.useMemo(() => new Map(matrice.nodi.map((n, i) => [n.nodo, i])), [matrice]);
  if (tutte.length === 0) {
    return <p className="text-[12px] text-emerald-300">Tutte le coppie di questo percorso tornano.</p>;
  }
  const conta = (p: Problema) => tutte.filter((c) => c.problemi.includes(p)).length;
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[12px] font-semibold text-emerald-200">Cosa non torna</h3>
        <div role="group" aria-label="Filtra per problema" className="flex flex-wrap gap-1">
          <button type="button" onClick={() => onFiltro(null)} aria-pressed={filtro === null}
            className={`text-[11px] px-2.5 py-1 rounded-full border transition-colors ${filtro === null ? "bg-emerald-500/25 border-emerald-400/50 text-emerald-50" : "border-emerald-800/50 text-emerald-300/70 hover:bg-emerald-500/10"}`}>
            Tutte <span className="tabular-nums opacity-70">{tutte.length}</span>
          </button>
          {PROBLEMI.filter((p) => conta(p) > 0).map((p) => (
            <button key={p} type="button" onClick={() => onFiltro(p)} aria-pressed={filtro === p}
              className={`text-[11px] px-2.5 py-1 rounded-full border transition-colors ${filtro === p ? "bg-emerald-500/25 border-emerald-400/50 text-emerald-50" : "border-emerald-800/50 text-emerald-300/70 hover:bg-emerald-500/10"}`}>
              {ETICHETTE_PROBLEMA[p]} <span className="tabular-nums opacity-70">{conta(p)}</span>
            </button>
          ))}
        </div>
      </div>
      <ul className="rounded-xl border border-emerald-900/40 divide-y divide-emerald-900/30 text-[12px]">
        {visibili.slice(0, MASSIMO_ELENCO).map((c) => {
          const r = indice.get(c.a.nodo)!, k = indice.get(c.da.nodo)!;
          const scelto = scelta?.r === r && scelta?.c === k;
          return (
            <li key={`${c.da.nodo}-${c.a.nodo}`}>
              <button type="button" onClick={() => onScegli({ r, c: k })} aria-pressed={scelto}
                className={`w-full text-left px-3 py-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 hover:bg-emerald-500/10 ${scelto ? "bg-emerald-500/15" : ""}`}>
                <span className="text-emerald-100">{c.da.nome} <span className="text-emerald-400/60">→</span> {c.a.nome}</span>
                <span className="text-[11px] tabular-nums text-emerald-400/70">
                  {c.riga ? `riga ${km1(c.riga.km)} km, ${testoFascia(c.fascia)}` : "nessuna riga"} · punti {km1(c.kmPunti)} km{c.fasciaDeiKm != null ? `, fascia ${c.fasciaDeiKm}` : ""}
                </span>
                <span className="ml-auto flex gap-2 text-[11px]">
                  {c.problemi.map((p) => <span key={p} className={COLORE_PROBLEMA[p]}>{ETICHETTE_PROBLEMA[p]}</span>)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {visibili.length > MASSIMO_ELENCO && (
        <p className="text-[11px] text-emerald-400/60">Le prime {MASSIMO_ELENCO} di {visibili.length}: le altre si vedono nella matrice.</p>
      )}
    </section>
  );
}

/** Una linea senza punti tariffari: solo le sue righe, in tabella. */
function SoloRighe({ dettaglio }: { dettaglio: DettaglioLinea }) {
  const righe = dettaglio.righe.slice(0, MASSIMO_ELENCO);
  return (
    <section className="space-y-2">
      <p className="text-[12px] text-emerald-300/70">
        Questa linea non ha punti tariffari nella bigliettazione, quindi non c'è un percorso da disegnare: ha solo {dettaglio.righe.length} righe.
      </p>
      {righe.length > 0 && (
        <div className="rounded-xl border border-emerald-900/40 overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead className="text-[10px] uppercase tracking-wider text-emerald-400/60 bg-emerald-950/40">
              <tr>
                <th className="text-left font-semibold px-3 py-2">Da</th>
                <th className="text-left font-semibold px-3 py-2">A</th>
                <th className="text-right font-semibold px-3 py-2">Km</th>
                <th className="text-right font-semibold px-3 py-2">Fascia</th>
                <th className="text-left font-semibold px-3 py-2">Tariffario</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-emerald-900/30">
              {righe.map((x, i) => (
                <tr key={i}>
                  <td className="px-3 py-1 font-mono text-emerald-200">{x.da}</td>
                  <td className="px-3 py-1 font-mono text-emerald-200">{x.a}</td>
                  <td className="px-3 py-1 text-right tabular-nums">{km1(x.km)}</td>
                  <td className="px-3 py-1 text-right tabular-nums">{x.fascia ? x.fascia : "—"}{x.forzata && <span className="ml-1 text-[10px] text-violet-300">a mano</span>}</td>
                  <td className="px-3 py-1 text-emerald-300/80">{x.tariffario ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {dettaglio.righe.length > MASSIMO_ELENCO && <p className="text-[11px] text-emerald-400/60">Le prime {MASSIMO_ELENCO} di {dettaglio.righe.length}.</p>}
    </section>
  );
}
