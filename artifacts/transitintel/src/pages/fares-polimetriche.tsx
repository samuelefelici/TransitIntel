/**
 * Polimetriche — Area di lavoro (Fares Engine).
 *
 * Flusso:
 *   1. Import ZIP GTFS dedicato (isolato dal feed di Bigliettazione).
 *   2. Estrazione percorsi univoci, categorizzati per LINEA extraurbana
 *      (urbana o extraurbana la dicono le reti dell'azienda).
 *   3. Area di lavoro: selezioni linea → percorso → direzione; vedi la
 *      polilinea (fermate + distanze) e la POLIMETRICA generata in automatico
 *      come banda di tratte colorate: una tratta per ogni fascia chilometrica
 *      dell'azienda, contata dal capolinea. L'utente può allargare/restringere
 *      le tratte (partizioni contigue, non sovrapponibili) spostando i confini
 *      sulle fermate, e scegliere il punto tariffario di ogni nodo.
 *   4. Salva → DB delle polimetriche; si procede una linea/percorso alla volta.
 *
 * La fascia fra due nodi è quella dei km fra i loro punti tariffari, letta
 * dalle fasce dell'azienda (tappa 6.33, lib/polimetrica.ts): niente più 6 km
 * scritti qui.
 */
import React from "react";
import { getApiBase } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { km as kmScritti, type FasciaKm } from "@/lib/fasce-km";
import {
  conPuntoScelto, confiniDalleFasce, fasciaDeiKm, matriceDelleFasce, nodiSalvati, puntiDelleTratte, trattaDelleFermate,
} from "@/lib/polimetrica";
import { PolimetricaUfficiale } from "@/components/polimetriche/PolimetricaUfficiale";
import type { NodiDaApplicare } from "@/components/polimetriche/ConfrontoLinea";
import {
  Camera, CalendarClock, FileArchive, Trash2, Route as RouteIcon, MapPin, Ruler, Save,
  ChevronRight, ChevronDown, Scissors, ArrowLeftRight, Check, Loader2,
  RefreshCw, ArrowRight, ListChecks, X, Milestone, ArrowUp, ArrowDown, Layers,
  Download, GripHorizontal, Filter, Ticket, ArrowLeft,
} from "lucide-react";

const API = () => getApiBase();

/* ── Palette tratte (ordine richiesto: 1→9) ──────────────────── */
const TRATTA_PALETTE = [
  "#38bdf8", // 1 Azzurro
  "#ef4444", // 2 Rosso
  "#22c55e", // 3 Verde
  "#eab308", // 4 Giallo
  "#2563eb", // 5 Blu
  "#8b4513", // 6 Marrone
  "#ec4899", // 7 Rosa
  "#9ca3af", // 8 Grigio
  "#8b5cf6", // 9 Viola
];
const trattaColor = (i: number) => TRATTA_PALETTE[i % TRATTA_PALETTE.length];

/**
 * Il numero di una tratta: la fascia, dal capolinea, della sua prima fermata
 * (con fasce da 6 km: km 0 → 1, fino a 6 → 1, fino a 12 → 2, …). Il numero
 * salta quando fra due fermate c'è più di una fascia. Senza le fasce
 * dell'azienda vale il posto della tratta nel percorso.
 */
const numeroTratta = (km: number, posto: number, fasce: readonly FasciaKm[]): number => fasciaDeiKm(km, fasce) ?? posto + 1;

/* ── Tipi ─────────────────────────────────────────────────────── */
type StatoProgramma = "in esercizio" | "programmato" | "bozza";
/** una fotografia di un programma (tappa 6.36), o un GTFS caricato a mano prima */
interface ImportSummary {
  id: string; filename: string; agencyName: string | null;
  lineCount: number; percorsoCount: number; createdAt: string;
  fonte: "gtfs" | "programma"; progettoNome: string | null; statoProgramma: StatoProgramma | null; salvate: number;
}
/** un programma di Planning Studio da cui si può fare una fotografia */
interface ProgrammaPerPolimetriche {
  id: string; nome: string; stato: StatoProgramma; dal: string | null; aggiornato: string | null; ultimaFotografia: string | null;
}
interface EsitoFotografia {
  importId: string; lineCount: number; percorsoCount: number;
  lavoro: { da: { importId: string; nome: string } | null; polimetriche: number; nonPortate: { linea: string | null; nome: string | null; motivo: string }[]; decisioni: number; decisioniSenzaPercorso: number };
}
interface PercorsoMeta {
  variantId: string; routeId: string; directionId: number | null;
  tripCount: number;
  firstStopName: string; lastStopName: string; stopCount: number;
  totalKm: number; distanceMethod: "shape" | "haversine";
  savedAB: boolean; savedBA: boolean;
}
interface LineMeta { lineCode: string; lineName: string; routeIds: string[]; percorsi: PercorsoMeta[]; }
interface ImportTree {
  id: string; filename: string; agencyName: string | null;
  lineCount: number; percorsoCount: number; lines: LineMeta[];
  createdAt?: string; fonte?: "gtfs" | "programma"; progettoNome?: string | null; statoProgramma?: StatoProgramma | null;
}
interface PStop { stopId: string; stopName: string; lat: number; lon: number; km: number; distPrev: number; }
interface PercorsoDetail {
  lineCode: string; lineName: string;
  variantId: string; routeId: string; routeIds: string[];
  directionId: number | null;
  tripCount: number; firstStopName: string; lastStopName: string;
  stopCount: number; totalKm: number; distanceMethod: "shape" | "haversine";
  stops: PStop[]; shape: [number, number][] | null;
}

const dirLabel = (d: number | null): string => d === 0 ? "Andata" : d === 1 ? "Ritorno" : "—";
interface Tratta {
  index: number; number: number; label: string; color: string; nodeName: string;
  fromStopIdx: number; toStopIdx: number;
  fromStopName: string; toStopName: string;
  fromKm: number; toKm: number; km: number; stopCount: number;
  /** il punto tariffario del nodo: la fermata da cui si misurano i km verso gli altri nodi */
  puntoStopIdx: number; puntoStopName: string; puntoKm: number;
}

const fmtKm = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/* I confini automatici (una tratta per fascia dal capolinea) e la tratta di
   ogni fermata stanno in lib/polimetrica.ts: confiniDalleFasce, trattaDelleFermate. */

/* ── Costruisce le tratte a partire dai confini ─────────────────── */
function buildTratte(
  stops: PStop[], boundaries: number[], fasce: readonly FasciaKm[],
  nodeNames?: Record<number, string>, scelte: readonly number[] = [],
): Tratta[] {
  const bounds = [...new Set(boundaries)].filter(i => i > 0 && i < stops.length).sort((a, b) => a - b);
  const starts = [0, ...bounds];
  const punti = puntiDelleTratte(trattaDelleFermate(stops.length, bounds), scelte);
  const tratte: Tratta[] = [];
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : stops.length - 1;
    const fromKm = stops[from].km;
    const toKm = stops[to].km;
    // numero di tratta = fascia dal capolinea della fermata d'inizio (può saltare se fra due fermate c'è più di una fascia)
    const number = numeroTratta(fromKm, k, fasce);
    const punto = punti[k] ?? from;
    tratte.push({
      index: k,
      number,
      label: `Tratta ${number}`,
      color: trattaColor(number - 1),
      nodeName: nodeNames?.[k] ?? "",
      fromStopIdx: from,
      toStopIdx: to,
      fromStopName: stops[from].stopName,
      toStopName: stops[to].stopName,
      fromKm, toKm, km: Math.round((toKm - fromKm) * 100) / 100,
      stopCount: to - from + 1,
      puntoStopIdx: punto, puntoStopName: stops[punto].stopName, puntoKm: stops[punto].km,
    });
  }
  return tratte;
}

/** Il testo quando l'azienda non ha scritto le fasce: lo stesso che dà l'API alle altre rotte delle tariffe. */
const SENZA_FASCE = "Mancano le fasce chilometriche dell'extraurbano: le scrive l'amministratore in Amministrazione › Azienda, scheda «Fasce chilometriche»";

/* ════════════════════════════════════════════════════════════════
 *  PAGINA
 * ════════════════════════════════════════════════════════════════ */
export default function FaresPolimetrichePage() {
  const { toast } = useToast();
  const [imports, setImports] = React.useState<ImportSummary[]>([]);
  const [importId, setImportId] = React.useState<string | null>(null);
  const [tree, setTree] = React.useState<ImportTree | null>(null);
  const [loadingTree, setLoadingTree] = React.useState(false);

  const [sel, setSel] = React.useState<{ lineCode: string; routeId: string; variantId: string } | null>(null);
  const [detail, setDetail] = React.useState<PercorsoDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = React.useState(false);

  // le fasce chilometriche dell'azienda: null finché non arrivano; vuoto se non le ha scritte
  const [fasce, setFasce] = React.useState<FasciaKm[] | null>(null);
  const [fasceNonLette, setFasceNonLette] = React.useState(false); // la lettura è fallita: non è che l'azienda non le abbia
  React.useEffect(() => {
    fetch(`${API()}/api/fares/polimetriche/fasce`)
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((d) => setFasce(Array.isArray(d?.fasce) ? d.fasce : []))
      .catch(() => { setFasce([]); setFasceNonLette(true); });
  }, []);
  const senzaFasce = fasceNonLette ? "Le fasce chilometriche non si sono caricate: ricarica la pagina" : SENZA_FASCE;

  // l'area di lavoro dei percorsi, oppure la polimetrica della bigliettazione da confrontare (tappa 6.34a)
  const [vista, setVista] = React.useState<"lavoro" | "bigliettazione">("lavoro");
  // i nodi fatti coi punti della bigliettazione, da mettere nel percorso che si apre (tappa 6.34b)
  const [daApplicare, setDaApplicare] = React.useState<NodiDaApplicare | null>(null);
  // da quale percorso della bigliettazione vengono i nodi aperti nell'editor: un avviso lo dice e riporta al banco (tappa 7.50)
  const [provenienza, setProvenienza] = React.useState<NodiDaApplicare | null>(null);
  const usaNodi = React.useCallback((n: NodiDaApplicare) => {
    setDaApplicare(n);
    setProvenienza(n.origine ? n : null);
    setSel({ lineCode: n.lineCode, routeId: n.routeId, variantId: n.variantId });
    setVista("lavoro");
  }, []);
  // la sezione della bigliettazione, una volta aperta, resta montata: tornando dall'editor il banco è com'era (tappa 7.50)
  const [bigliettazioneDi, setBigliettazioneDi] = React.useState<string | null>(null);
  React.useEffect(() => { if (vista === "bigliettazione" && importId) setBigliettazioneDi(importId); }, [vista, importId]);
  const montaBigliettazione = importId != null && (vista === "bigliettazione" || bigliettazioneDi === importId);

  // larghezza ridimensionabile della sidebar linee
  const [railWidth, setRailWidth] = React.useState(300);
  const startRailDrag = React.useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = railWidth;
    const onMove = (ev: PointerEvent) => {
      const w = Math.min(640, Math.max(200, startW + (ev.clientX - startX)));
      setRailWidth(w);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [railWidth]);

  const refetchImports = React.useCallback(() => {
    fetch(`${API()}/api/fares/polimetriche/imports`)
      .then(r => r.ok ? r.json() : [])
      .then((d) => setImports(Array.isArray(d) ? d : []))
      .catch(() => setImports([]));
  }, []);
  React.useEffect(() => { refetchImports(); }, [refetchImports]);

  const loadTree = React.useCallback((id: string) => {
    setLoadingTree(true);
    fetch(`${API()}/api/fares/polimetriche/imports/${id}`)
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((d: ImportTree) => setTree(d))
      .catch(() => { toast({ title: "Errore", description: "Import non caricabile", variant: "destructive" }); setTree(null); })
      .finally(() => setLoadingTree(false));
  }, [toast]);

  React.useEffect(() => {
    if (importId) loadTree(importId); else { setTree(null); setSel(null); setDetail(null); }
  }, [importId, loadTree]);

  const loadDetail = React.useCallback((routeId: string, variantId: string) => {
    if (!importId) return;
    setLoadingDetail(true);
    fetch(`${API()}/api/fares/polimetriche/imports/${importId}/percorso?routeId=${encodeURIComponent(routeId)}&variantId=${encodeURIComponent(variantId)}`)
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((d: PercorsoDetail) => setDetail(d))
      .catch(() => { toast({ title: "Errore", description: "Percorso non caricabile", variant: "destructive" }); setDetail(null); })
      .finally(() => setLoadingDetail(false));
  }, [importId, toast]);

  React.useEffect(() => {
    if (sel) loadDetail(sel.routeId, sel.variantId); else setDetail(null);
  }, [sel, loadDetail]);

  // flat list dei percorsi per "procedi una ad una"
  const flatPercorsi = React.useMemo(() => {
    if (!tree) return [] as { lineCode: string; routeId: string; variantId: string; meta: PercorsoMeta }[];
    const out: { lineCode: string; routeId: string; variantId: string; meta: PercorsoMeta }[] = [];
    for (const l of tree.lines) for (const p of l.percorsi) out.push({ lineCode: l.lineCode, routeId: p.routeId, variantId: p.variantId, meta: p });
    return out;
  }, [tree]);

  const savedCount = flatPercorsi.filter(p => p.meta.savedAB || p.meta.savedBA).length;

  const gotoNext = React.useCallback(() => {
    if (!sel || flatPercorsi.length === 0) return;
    const idx = flatPercorsi.findIndex(p => p.routeId === sel.routeId && p.variantId === sel.variantId);
    // prossimo non salvato dopo l'indice corrente, altrimenti il successivo qualsiasi
    let next = flatPercorsi.slice(idx + 1).find(p => !p.meta.savedAB && !p.meta.savedBA)
      || flatPercorsi.find(p => !p.meta.savedAB && !p.meta.savedBA)
      || flatPercorsi[(idx + 1) % flatPercorsi.length];
    if (next) setSel({ lineCode: next.lineCode, routeId: next.routeId, variantId: next.variantId });
  }, [sel, flatPercorsi]);

  // elimina (pulisci) percorsi dall'elenco — aggiornamento OTTIMISTICO:
  // non ricarico l'albero (evita lo spinner che smonta la rail e perde la
  // posizione/scroll), rimuovo localmente e persisto in background.
  const deletePercorsi = React.useCallback((items: { routeId: string; variantId: string }[]) => {
    if (!importId || items.length === 0) return;
    const keys = new Set(items.map(i => `${i.routeId}::${i.variantId}`));
    setTree(prev => prev ? {
      ...prev,
      lines: prev.lines
        .map(l => ({ ...l, percorsi: l.percorsi.filter(p => !keys.has(`${p.routeId}::${p.variantId}`)) }))
        .filter(l => l.percorsi.length > 0),
    } : prev);
    if (sel && keys.has(`${sel.routeId}::${sel.variantId}`)) { setSel(null); setDetail(null); }
    fetch(`${API()}/api/fares/polimetriche/imports/${importId}/percorsi/delete`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items }),
    })
      .then(r => { if (!r.ok) throw new Error(); })
      .catch(() => { toast({ title: "Errore", description: "Eliminazione non riuscita, ricarico", variant: "destructive" }); loadTree(importId); });
  }, [importId, sel, loadTree, toast]);
  const deletePercorso = React.useCallback((routeId: string, variantId: string) =>
    deletePercorsi([{ routeId, variantId }]), [deletePercorsi]);

  // Convalida generale: esporta TUTTI i percorsi in PDF (matrice a gradoni).
  // Dove esiste una polimetrica salvata la uso (con nomi nodo), altrimenti
  // genero le tratte in automatico (una per fascia dal capolinea), anche senza salvataggio/nomi.
  const [exporting, setExporting] = React.useState(false);
  const exportGradoni = React.useCallback(async () => {
    if (!importId || !fasce) return;
    if (fasce.length === 0) {
      toast({ title: "Mancano le fasce", description: senzaFasce, variant: "destructive" });
      return;
    }
    setExporting(true);
    try {
      const [full, savedRows, logo] = await Promise.all([
        fetch(`${API()}/api/fares/polimetriche/imports/${importId}/full`).then(r => r.ok ? r.json() : null),
        fetch(`${API()}/api/fares/polimetriche/saved?importId=${importId}`).then(r => r.ok ? r.json() : []),
        fetchLogoDataUrl(),
      ]);
      if (!full || !Array.isArray(full.lines) || full.lines.length === 0) {
        toast({ title: "Nessun percorso", description: "Import vuoto.", variant: "destructive" });
        return;
      }
      // mappa salvati per percorso (preferisci direzione AB)
      const savedMap = new Map<string, SavedPolimetrica>();
      for (const s of (Array.isArray(savedRows) ? savedRows : [])) {
        const key = `${s.routeId}::${s.variantId}`;
        if (!savedMap.has(key) || s.direction === "AB") savedMap.set(key, s);
      }
      const items: SavedPolimetrica[] = [];
      for (const line of full.lines) {
        for (const p of line.percorsi) {
          const key = `${p.routeId}::${p.variantId}`;
          const saved = savedMap.get(key);
          if (saved) { items.push(saved); continue; }
          // auto: una tratta per fascia dal capolinea, nessun nome nodo
          const st = (p.stops || []) as PStop[];
          if (st.length < 2) continue;
          const b = confiniDalleFasce(st, fasce);
          const tr = buildTratte(st, b, fasce);
          const tof = trattaDelleFermate(st.length, b);
          items.push({
            id: key, routeId: p.routeId, lineCode: line.lineCode, lineName: line.lineName,
            variantId: p.variantId, direction: "AB", name: null,
            totalKm: p.totalKm, stopCount: st.length, trattaCount: tr.length,
            stops: st.map((s, i) => ({ stopName: s.stopName, km: s.km, tratta: tof[i] })),
            tratte: tr.map(t => ({ index: t.index, number: t.number, nodeName: t.nodeName, label: t.label, km: t.km })),
          });
        }
      }
      if (items.length === 0) {
        toast({ title: "Nessun percorso valido", description: "Niente da esportare.", variant: "destructive" });
        return;
      }
      openGradoniExport(items, full.agencyName ?? null, full.filename ?? "", logo, fasce);
    } catch {
      toast({ title: "Errore", description: "Export non riuscito", variant: "destructive" });
    } finally {
      setExporting(false);
    }
  }, [importId, toast, fasce, senzaFasce]);

  /* ── Schermata import ──────────────────────────────────────── */
  if (!importId) {
    return (
      <ProgrammaScreen
        imports={imports}
        onImported={(id) => { refetchImports(); setImportId(id); }}
        onSelect={(id, v) => { setImportId(id); setVista(v ?? "lavoro"); }}
        onDelete={(id) => {
          fetch(`${API()}/api/fares/polimetriche/imports/${id}`, { method: "DELETE" })
            .then(() => refetchImports());
        }}
        toast={toast}
      />
    );
  }

  /* ── Workspace ─────────────────────────────────────────────── */
  return (
    <div className="h-full flex flex-col text-emerald-50">
      {/* Header import */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 pb-3 mb-3 border-b border-emerald-900/40">
        <Milestone className="w-5 h-5 text-emerald-400" />
        <div className="min-w-0">
          <h1 className="text-lg font-bold text-emerald-200 leading-tight">Polimetriche — Area di lavoro</h1>
          <p className="text-[11px] text-emerald-400/60 font-mono truncate">
            {tree?.agencyName ? `${tree.agencyName} · ` : ""}{tree?.filename}
            {tree?.fonte === "programma" && tree.createdAt ? ` · fotografia del ${new Date(tree.createdAt).toLocaleDateString("it-IT")}` : ""}
            {tree?.fonte === "gtfs" ? " · GTFS caricato a mano" : ""} · {tree?.lineCount ?? 0} linee · {tree?.percorsoCount ?? 0} percorsi
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <span className="text-[11px] text-emerald-300/70 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20">
            <ListChecks className="w-3.5 h-3.5" /> {savedCount}/{flatPercorsi.length} salvati
          </span>
          <button
            onClick={exportGradoni}
            disabled={exporting || flatPercorsi.length === 0 || !fasce?.length}
            title="Convalida ed esporta TUTTI i percorsi in PDF (matrice a gradoni). Usa le polimetriche salvate dove presenti, altrimenti le genera in automatico."
            className="text-[12px] px-3 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-40 transition-colors flex items-center gap-1.5"
          >
            {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} Convalida & Esporta PDF
          </button>
          <button
            onClick={() => setVista(v => v === "lavoro" ? "bigliettazione" : "lavoro")}
            aria-pressed={vista === "bigliettazione"}
            title="La polimetrica che sta nel sistema di bigliettazione: vederla, abbinare le sue linee a quelle del programma e confrontarle."
            className={`text-[12px] px-3 py-1.5 rounded-lg border transition-colors flex items-center gap-1.5 ${vista === "bigliettazione" ? "border-emerald-700/50 text-emerald-300/80 hover:bg-emerald-500/10" : "bg-sky-500/15 border-sky-400/50 text-sky-100 font-semibold hover:bg-sky-500/25"}`}
          >
            {vista === "bigliettazione"
              ? <><ArrowLeftRight className="w-3.5 h-3.5" /> Torna ai percorsi</>
              : <><Ticket className="w-3.5 h-3.5" /> Polimetrica della bigliettazione</>}
          </button>
          <button
            onClick={() => { setImportId(null); setSel(null); setDetail(null); setVista("lavoro"); setProvenienza(null); }}
            className="text-[12px] px-3 py-1.5 rounded-lg border border-emerald-700/50 text-emerald-300/80 hover:bg-emerald-500/10 transition-colors"
          >
            Cambia fotografia
          </button>
        </div>
      </div>

      {fasce && fasce.length === 0 && (
        <div role="alert" className="mb-3 px-3 py-2 rounded-lg border border-amber-500/40 bg-amber-500/10 text-[12px] text-amber-200">
          {senzaFasce}. Senza, le tratte e la matrice delle fasce non si possono calcolare.
        </div>
      )}

      {montaBigliettazione && (
        <div className={vista === "bigliettazione" ? "flex-1 min-h-0 rounded-xl border border-emerald-900/40 bg-emerald-950/20 overflow-hidden" : "hidden"}>
          {fasce
            ? <PolimetricaUfficiale key={importId} importId={importId} fasce={fasce} onUsaNodi={usaNodi} />
            : <div className="h-full flex items-center justify-center text-emerald-400/50"><Loader2 className="w-6 h-6 animate-spin" /></div>}
        </div>
      )}

      {vista === "lavoro" && provenienza?.origine && sel?.routeId === provenienza.routeId && sel?.variantId === provenienza.variantId && (
        <div role="status" className="mb-3 px-3 py-2 rounded-lg border border-sky-500/40 bg-sky-500/10 text-[12px] text-sky-100 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Ticket className="w-4 h-4 shrink-0 text-sky-300" />
          <span className="min-w-0 flex-1">
            Nodi presi dalla linea <span className="font-mono font-semibold">{provenienza.origine.linea}</span> della bigliettazione
            (percorso {provenienza.origine.percorso}, direzione {provenienza.origine.direzione}): controllali qui sotto e salva la polimetrica.
          </span>
          <button type="button" onClick={() => setVista("bigliettazione")}
            className="text-[12px] px-2.5 py-1 rounded-lg border border-sky-400/50 text-sky-100 hover:bg-sky-500/15 flex items-center gap-1.5">
            <ArrowLeft className="w-3.5 h-3.5" /> Torna all'affiancamento
          </button>
          <button type="button" onClick={() => setProvenienza(null)} aria-label="Chiudi l'avviso"
            className="p-1 rounded-md text-sky-200/80 hover:bg-sky-500/15"><X className="w-3.5 h-3.5" /></button>
        </div>
      )}

      <div className={vista === "lavoro" ? "flex-1 min-h-0 flex" : "hidden"}>
        {/* Rail linee (ridimensionabile) */}
        <div style={{ width: railWidth }} className="shrink-0 min-h-0 rounded-xl border border-emerald-900/40 bg-emerald-950/30 overflow-hidden flex flex-col">
          <div className="px-3 py-2 border-b border-emerald-900/40 text-[11px] font-semibold uppercase tracking-wider text-emerald-400/60 flex items-center gap-2">
            <Layers className="w-3.5 h-3.5" /> Linee extraurbane
          </div>
          {loadingTree ? (
            <div className="flex-1 flex items-center justify-center text-emerald-400/50"><Loader2 className="w-5 h-5 animate-spin" /></div>
          ) : (
            <LinesRail lines={tree?.lines || []} sel={sel} onSelect={setSel} onDeletePercorso={deletePercorso} onDeleteMany={deletePercorsi} />
          )}
        </div>

        {/* Splitter trascinabile */}
        <div
          onPointerDown={startRailDrag}
          title="Trascina per ridimensionare la sidebar"
          className="group/split w-2 mx-1 shrink-0 cursor-col-resize rounded flex items-center justify-center hover:bg-emerald-500/15 transition-colors"
        >
          <span className="w-[3px] h-10 rounded-full bg-emerald-800/50 group-hover/split:bg-emerald-400/60 transition-colors" />
        </div>

        {/* Workspace percorso */}
        <div className="flex-1 min-w-0 min-h-0 rounded-xl border border-emerald-900/40 bg-emerald-950/20 overflow-hidden">
          {!sel ? (
            <div className="h-full flex flex-col items-center justify-center text-center text-emerald-400/50 gap-3 px-6">
              <RouteIcon className="w-10 h-10 opacity-40" />
              <p className="text-sm">Seleziona una linea e un percorso a sinistra<br />per generare e modificare la polimetrica.</p>
            </div>
          ) : loadingDetail || !detail || !fasce ? (
            <div className="h-full flex items-center justify-center text-emerald-400/50"><Loader2 className="w-6 h-6 animate-spin" /></div>
          ) : (
            <Workspace
              key={`${detail.routeId}:${detail.variantId}`}
              importId={importId}
              detail={detail}
              fasce={fasce}
              daApplicare={daApplicare && daApplicare.routeId === detail.routeId && daApplicare.variantId === detail.variantId ? daApplicare : null}
              onApplicato={() => setDaApplicare(null)}
              savedAB={sel ? (tree?.lines.flatMap(l => l.percorsi).find(p => p.routeId === sel.routeId && p.variantId === sel.variantId)?.savedAB ?? false) : false}
              savedBA={sel ? (tree?.lines.flatMap(l => l.percorsi).find(p => p.routeId === sel.routeId && p.variantId === sel.variantId)?.savedBA ?? false) : false}
              onSaved={() => { if (importId) loadTree(importId); }}
              onNext={gotoNext}
              toast={toast}
            />
          )}
        </div>
      </div>
    </div>
  );
}

const COLORE_STATO: Record<StatoProgramma, string> = {
  "in esercizio": "bg-emerald-500/20 text-emerald-100 border-emerald-400/40",
  programmato: "bg-amber-500/10 text-amber-200 border-amber-500/30",
  bozza: "bg-emerald-950/60 text-emerald-300/70 border-emerald-800/60",
};
const dataIt = (s: string | null) => (s ? new Date(s).toLocaleDateString("it-IT") : "");
const quante = (n: number, una: string, tante: string) => `${n} ${n === 1 ? una : tante}`;

/** Quello che è passato sulla fotografia nuova, in una frase. */
function testoDelLavoro(l: EsitoFotografia["lavoro"]): string {
  let t = l.polimetriche ? `Portate ${quante(l.polimetriche, "polimetrica salvata", "polimetriche salvate")} da «${l.da?.nome ?? ""}».` : "Nessuna polimetrica salvata da portare.";
  if (l.nonPortate.length) t += ` ${quante(l.nonPortate.length, "polimetrica rimasta indietro", "polimetriche rimaste indietro")} (percorso cambiato).`;
  if (l.decisioni) t += ` ${l.decisioni === 1 ? "1 decisione del confronto vale" : `${l.decisioni} decisioni del confronto valgono`} anche qui.`;
  if (l.decisioniSenzaPercorso) t += ` ${quante(l.decisioniSenzaPercorso, "decisione", "decisioni")} del confronto senza il percorso: qui torna la proposta.`;
  return t;
}

/* ════════════════════════════════════════════════════════════════
 *  Schermata iniziale: il programma e le sue fotografie (tappa 6.36)
 * ════════════════════════════════════════════════════════════════ */
function ProgrammaScreen({ imports, onImported, onSelect, onDelete, toast }: {
  imports: ImportSummary[];
  onImported: (id: string) => void;
  /** apre la fotografia; con "bigliettazione" la apre già sulla polimetrica della bigliettazione */
  onSelect: (id: string, vista?: "lavoro" | "bigliettazione") => void;
  onDelete: (id: string) => void;
  toast: ReturnType<typeof useToast>["toast"];
}) {
  const [programmi, setProgrammi] = React.useState<ProgrammaPerPolimetriche[] | null>(null);
  const [errore, setErrore] = React.useState(false);
  const [inCorso, setInCorso] = React.useState<string | null>(null);
  React.useEffect(() => {
    fetch(`${API()}/api/fares/polimetriche/programmi`)
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((d) => setProgrammi(Array.isArray(d?.programmi) ? d.programmi : []))
      .catch(() => { setProgrammi([]); setErrore(true); });
  }, []);

  const fotografa = async (p: ProgrammaPerPolimetriche) => {
    setInCorso(p.id);
    try {
      const r = await fetch(`${API()}/api/fares/polimetriche/programmi/${p.id}/fotografia`, { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.error || "Fotografia non riuscita");
      const e = d as EsitoFotografia;
      toast({ title: `Fotografia di «${p.nome}»`, description: `${e.lineCount} linee extraurbane · ${e.percorsoCount} percorsi. ${testoDelLavoro(e.lavoro)}` });
      onImported(e.importId);
    } catch (e: any) {
      toast({ title: "Fotografia non riuscita", description: e.message, variant: "destructive" });
    } finally {
      setInCorso(null);
    }
  };

  return (
    <div className="h-full max-w-3xl mx-auto flex flex-col gap-6 py-4 overflow-y-auto">
      <div className="text-center">
        <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 mb-3">
          <Milestone className="w-7 h-7 text-emerald-400" />
        </div>
        <h1 className="text-2xl font-black text-emerald-200">Polimetriche</h1>
        <p className="text-sm text-emerald-300/60 mt-1 max-w-xl mx-auto">
          Le polimetriche si fanno su un programma di esercizio di Planning Studio. Si parte da una fotografia del programma:
          le linee extraurbane, le loro varianti, le fermate coi km. Il lavoro fatto (polimetriche salvate, confronto con la
          bigliettazione) passa alla fotografia nuova sui percorsi con le stesse fermate.
        </p>
      </div>

      {/* Dove si trova la polimetrica della bigliettazione (tappa 7.49) */}
      <div className="rounded-xl border border-sky-500/30 bg-sky-500/5 px-4 py-3 flex items-start gap-3">
        <Ticket className="w-5 h-5 text-sky-300 shrink-0 mt-0.5" />
        <div className="text-[12px] text-sky-100/80 leading-relaxed">
          <p className="text-sm font-semibold text-sky-100">Polimetrica della bigliettazione</p>
          {imports.length > 0 ? (
            <p>
              Si apre da una fotografia: premi <span className="font-semibold text-sky-100">Bigliettazione</span> accanto
              alla fotografia qui sotto. Dentro l'area di lavoro c'è anche il pulsante
              «Polimetrica della bigliettazione» in alto a destra.
            </p>
          ) : (
            <p>
              Si apre da una fotografia del programma: premi <span className="font-semibold text-sky-100">Fotografa</span> sul
              programma qui sotto, poi nell'area di lavoro premi «Polimetrica della bigliettazione» in alto a destra.
            </p>
          )}
        </div>
      </div>

      {/* I programmi */}
      <section className="rounded-xl border border-emerald-900/40 bg-emerald-950/30 overflow-hidden" aria-label="Programmi">
        <div className="px-4 py-2.5 border-b border-emerald-900/40 text-[11px] font-semibold uppercase tracking-wider text-emerald-400/60">
          Programmi di Planning Studio
        </div>
        {programmi === null ? (
          <div className="px-4 py-6 flex justify-center text-emerald-400/50"><Loader2 className="w-5 h-5 animate-spin" /></div>
        ) : errore ? (
          <p role="alert" className="px-4 py-4 text-[12px] text-red-300">I programmi non si sono caricati: ricarica la pagina.</p>
        ) : programmi.length === 0 ? (
          <p className="px-4 py-4 text-[12px] text-emerald-300/70">
            Nessun programma: in Planning Studio non c'è un programma in esercizio, e non hai bozze da aprire.
          </p>
        ) : (
          <div className="divide-y divide-emerald-900/30">
            {programmi.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3">
                <CalendarClock className="w-4 h-4 text-emerald-500/60 shrink-0" />
                <div className="flex-1 min-w-[12rem]">
                  <p className="text-sm text-emerald-100 flex flex-wrap items-center gap-2">
                    <span className="truncate">{p.nome}</span>
                    <span className={`text-[10px] px-1.5 py-0.5 rounded border whitespace-nowrap ${COLORE_STATO[p.stato]}`}>
                      {p.stato}{p.stato === "programmato" && p.dal ? ` dal ${dataIt(p.dal)}` : ""}
                    </span>
                  </p>
                  <p className="text-[11px] text-emerald-400/50">
                    {p.aggiornato ? `aggiornato il ${dataIt(p.aggiornato)} · ` : ""}
                    {p.ultimaFotografia ? `ultima fotografia il ${dataIt(p.ultimaFotografia)}` : "mai fotografato"}
                  </p>
                </div>
                <button onClick={() => fotografa(p)} disabled={inCorso !== null}
                  title="Fa una fotografia del programma com'è adesso e la apre. Le polimetriche salvate e le decisioni del confronto passano sui percorsi con le stesse fermate."
                  className={`text-[12px] px-3 py-1.5 rounded-lg flex items-center gap-1.5 disabled:opacity-40 transition-colors ${p.stato === "in esercizio" ? "bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400" : "bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"}`}>
                  {inCorso === p.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />} Fotografa
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Le fotografie */}
      {imports.length > 0 && (
        <section className="rounded-xl border border-emerald-900/40 bg-emerald-950/30 overflow-hidden" aria-label="Fotografie">
          <div className="px-4 py-2.5 border-b border-emerald-900/40 text-[11px] font-semibold uppercase tracking-wider text-emerald-400/60">
            Fotografie
          </div>
          <div className="divide-y divide-emerald-900/30">
            {imports.map((im) => (
              <div key={im.id} className="group flex items-center gap-3 px-4 py-3 hover:bg-emerald-500/5 transition-colors">
                {im.fonte === "programma" ? <Camera className="w-4 h-4 text-emerald-500/60 shrink-0" /> : <FileArchive className="w-4 h-4 text-emerald-500/40 shrink-0" />}
                <button onClick={() => onSelect(im.id)} className="flex-1 min-w-0 text-left">
                  <p className="text-sm text-emerald-100 truncate flex items-center gap-2">
                    <span className="truncate">{im.progettoNome ?? im.filename}</span>
                    {im.fonte === "programma" && im.statoProgramma
                      ? <span className={`text-[10px] px-1.5 py-0.5 rounded border whitespace-nowrap ${COLORE_STATO[im.statoProgramma]}`}>{im.statoProgramma}</span>
                      : <span className="text-[10px] px-1.5 py-0.5 rounded border border-emerald-900/60 text-emerald-400/60 whitespace-nowrap">GTFS caricato a mano</span>}
                  </p>
                  <p className="text-[11px] text-emerald-400/50 font-mono">
                    {new Date(im.createdAt).toLocaleString("it-IT")} · {im.lineCount} linee · {im.percorsoCount} percorsi · {quante(im.salvate, "polimetrica salvata", "polimetriche salvate")}
                  </p>
                </button>
                <button onClick={() => onSelect(im.id, "bigliettazione")}
                  title="Apre la fotografia sulla polimetrica della bigliettazione: vederla e confrontarla col programma."
                  aria-label={`Polimetrica della bigliettazione, con la fotografia ${im.progettoNome ?? im.filename}`}
                  className="text-[12px] px-3 py-1.5 rounded-lg border border-sky-400/40 text-sky-100 hover:bg-sky-500/15 transition-colors flex items-center gap-1.5">
                  <Ticket className="w-3.5 h-3.5" /> <span className="hidden sm:inline">Bigliettazione</span>
                </button>
                <button onClick={() => onSelect(im.id)}
                  className="text-[12px] px-3 py-1.5 rounded-lg bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 transition-colors flex items-center gap-1">
                  Apri <ChevronRight className="w-3.5 h-3.5" />
                </button>
                <button onClick={() => onDelete(im.id)} title="Elimina la fotografia e le sue polimetriche salvate"
                  aria-label={`Elimina la fotografia ${im.progettoNome ?? im.filename}`}
                  className="p-1.5 rounded-lg text-emerald-400/40 hover:text-red-400 hover:bg-red-500/10 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-all">
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════
 *  Rail linee → percorsi
 * ════════════════════════════════════════════════════════════════ */
function LinesRail({ lines, sel, onSelect, onDeletePercorso, onDeleteMany }: {
  lines: LineMeta[];
  sel: { lineCode: string; routeId: string; variantId: string } | null;
  onSelect: (s: { lineCode: string; routeId: string; variantId: string }) => void;
  onDeletePercorso: (routeId: string, variantId: string) => void;
  onDeleteMany: (items: { routeId: string; variantId: string }[]) => void;
}) {
  const [open, setOpen] = React.useState<Set<string>>(() => new Set(sel ? [sel.lineCode] : []));
  React.useEffect(() => { if (sel) setOpen(prev => new Set(prev).add(sel.lineCode)); }, [sel]);
  const toggle = (code: string) => setOpen(prev => { const n = new Set(prev); n.has(code) ? n.delete(code) : n.add(code); return n; });

  const [dirFilter, setDirFilter] = React.useState<"all" | "0" | "1">("all");
  const [confirmDel, setConfirmDel] = React.useState<string | null>(null); // `${routeId}:${variantId}`
  const [marked, setMarked] = React.useState<Set<string>>(new Set()); // multi-selezione `${routeId}::${variantId}`
  const [confirmBulk, setConfirmBulk] = React.useState(false);
  const mk = (routeId: string, variantId: string) => `${routeId}::${variantId}`;
  const toggleMark = (routeId: string, variantId: string) =>
    setMarked(prev => { const n = new Set(prev); const k = mk(routeId, variantId); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const bulkDelete = () => {
    if (!confirmBulk) { setConfirmBulk(true); setTimeout(() => setConfirmBulk(false), 3000); return; }
    const items = [...marked].map(k => { const [routeId, variantId] = k.split("::"); return { routeId, variantId }; });
    onDeleteMany(items);
    setMarked(new Set());
    setConfirmBulk(false);
  };

  // applica filtro direzione
  const filteredLines = React.useMemo(() => {
    if (dirFilter === "all") return lines;
    const want = parseInt(dirFilter, 10);
    return lines
      .map(l => ({ ...l, percorsi: l.percorsi.filter(p => p.directionId === want) }))
      .filter(l => l.percorsi.length > 0);
  }, [lines, dirFilter]);

  const FILTERS: { key: "all" | "0" | "1"; label: string }[] = [
    { key: "all", label: "Tutti" }, { key: "0", label: "Andata" }, { key: "1", label: "Ritorno" },
  ];

  return (
    <div className="flex-1 overflow-y-auto py-1">
      {/* Filtro direzione */}
      <div className="px-2 pb-2 flex items-center gap-1">
        <Filter className="w-3 h-3 text-emerald-400/40 shrink-0 ml-1 mr-0.5" />
        {FILTERS.map(f => (
          <button key={f.key} onClick={() => setDirFilter(f.key)}
            className={`text-[10px] px-2 py-1 rounded-md transition-colors ${
              dirFilter === f.key ? "bg-emerald-500/25 text-emerald-100" : "text-emerald-400/60 hover:bg-emerald-500/10"
            }`}>
            {f.label}
          </button>
        ))}
      </div>

      {/* Barra multi-selezione */}
      {marked.size > 0 && (
        <div className="mx-2 mb-2 px-2 py-1.5 rounded-lg bg-emerald-900/40 border border-emerald-700/50 flex items-center gap-2">
          <span className="text-[11px] text-emerald-200 flex-1">{marked.size} selezionati</span>
          <button onClick={bulkDelete}
            className={`text-[11px] px-2 py-1 rounded flex items-center gap-1 transition-colors ${
              confirmBulk ? "bg-red-500/30 text-red-200" : "bg-red-500/15 text-red-300 hover:bg-red-500/25"
            }`}>
            <Trash2 className="w-3 h-3" /> {confirmBulk ? "Conferma" : "Elimina"}
          </button>
          <button onClick={() => { setMarked(new Set()); setConfirmBulk(false); }}
            className="text-[11px] px-2 py-1 rounded text-emerald-400/70 hover:bg-emerald-500/10">Annulla</button>
        </div>
      )}

      {filteredLines.map((l) => {
        const isOpen = open.has(l.lineCode);
        const lineSaved = l.percorsi.filter(p => p.savedAB || p.savedBA).length;
        return (
          <div key={l.lineCode}>
            <button onClick={() => toggle(l.lineCode)}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-emerald-500/5 transition-colors text-left">
              <ChevronDown className={`w-3.5 h-3.5 text-emerald-400/50 shrink-0 transition-transform ${isOpen ? "" : "-rotate-90"}`} />
              <span className="inline-flex items-center justify-center min-w-[1.75rem] h-6 px-1.5 rounded bg-emerald-500/15 text-emerald-200 text-[12px] font-bold shrink-0">
                {l.lineCode}
              </span>
              <span className="flex-1 min-w-0 text-[12px] text-emerald-200/80 truncate">{l.lineName || "—"}</span>
              <span className="text-[10px] text-emerald-400/40 font-mono shrink-0">{lineSaved}/{l.percorsi.length}</span>
            </button>
            {isOpen && (
              <div className="pl-7 pr-2 pb-1 space-y-0.5">
                {l.percorsi.map((p) => {
                  const active = sel?.routeId === p.routeId && sel?.variantId === p.variantId;
                  const done = p.savedAB || p.savedBA;
                  const key = `${p.routeId}:${p.variantId}`;
                  const confirming = confirmDel === key;
                  return (
                    <div key={key}
                      className={`group/p flex items-start gap-1 px-2 py-1.5 rounded-lg transition-colors ${
                        active ? "bg-emerald-500/20 text-emerald-100" : "text-emerald-300/70 hover:bg-emerald-500/8"
                      }`}>
                      <input
                        type="checkbox"
                        checked={marked.has(mk(p.routeId, p.variantId))}
                        onChange={(e) => { e.stopPropagation(); toggleMark(p.routeId, p.variantId); }}
                        title="Seleziona per eliminazione multipla"
                        className="mt-1 shrink-0 accent-emerald-500 cursor-pointer"
                      />
                      <button onClick={() => onSelect({ lineCode: l.lineCode, routeId: p.routeId, variantId: p.variantId })}
                        className="flex items-start gap-2 flex-1 min-w-0 text-left">
                        {done
                          ? <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                          : <RouteIcon className="w-3.5 h-3.5 text-emerald-500/40 shrink-0 mt-0.5" />}
                        <div className="min-w-0 flex-1">
                          <p className="text-[11px] leading-tight truncate">{p.firstStopName} → {p.lastStopName}</p>
                          <p className="text-[9px] text-emerald-400/40 font-mono flex items-center gap-1">
                            {p.directionId != null && (
                              <span className="px-1 rounded bg-emerald-500/15 text-emerald-300/80">{dirLabel(p.directionId)}</span>
                            )}
                            {p.stopCount} ferm · {fmtKm(p.totalKm)} km · {p.tripCount} corse
                          </p>
                        </div>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirming) { onDeletePercorso(p.routeId, p.variantId); setConfirmDel(null); }
                          else { setConfirmDel(key); setTimeout(() => setConfirmDel(prev => prev === key ? null : prev), 3000); }
                        }}
                        title={confirming ? "Conferma eliminazione" : "Elimina percorso dall'elenco"}
                        className={`shrink-0 p-1 rounded transition-all ${
                          confirming
                            ? "text-red-300 bg-red-500/25 opacity-100"
                            : "text-emerald-400/40 hover:text-red-400 hover:bg-red-500/10 opacity-0 group-hover/p:opacity-100"
                        }`}>
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
      {filteredLines.length === 0 && (
        <p className="px-3 py-4 text-[12px] text-emerald-400/40 italic">
          {lines.length === 0 ? "Nessuna linea extraurbana in questa fotografia." : "Nessun percorso per il filtro selezionato."}
        </p>
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════
 *  Workspace di un percorso
 * ════════════════════════════════════════════════════════════════ */
function Workspace({ importId, detail, fasce, daApplicare, onApplicato, savedAB, savedBA, onSaved, onNext, toast }: {
  importId: string;
  detail: PercorsoDetail;
  fasce: FasciaKm[];
  /** i nodi da mettere all'apertura al posto di quelli salvati o fatti dal programma (dal confronto con la bigliettazione) */
  daApplicare: NodiDaApplicare | null;
  onApplicato: () => void;
  savedAB: boolean; savedBA: boolean;
  onSaved: () => void;
  onNext: () => void;
  toast: ReturnType<typeof useToast>["toast"];
}) {
  /* i nodi da applicare si tengono qui dal primo disegno: chi li ha mandati li dimentica subito, e valgono finché non si cambia verso */
  const applicare = React.useRef(daApplicare);
  React.useEffect(() => { if (applicare.current) onApplicato(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const [direction, setDirection] = React.useState<"AB" | "BA">(daApplicare?.direction ?? "AB");

  // fermate nell'orientamento corrente (BA = invertito con km ricalcolato dall'altro capo)
  const stops = React.useMemo<PStop[]>(() => {
    if (direction === "AB") return detail.stops;
    const total = detail.totalKm;
    const rev = [...detail.stops].reverse();
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    return rev.map((s, i) => ({
      ...s,
      km: r3(total - s.km),
      // distPrev = km nuovo[i] - km nuovo[i-1] = rev[i-1].km - rev[i].km
      distPrev: i === 0 ? 0 : r3(rev[i - 1].km - rev[i].km),
    }));
  }, [detail, direction]);

  // boundaries: ricalcola auto al cambio percorso/direzione (carica salvato se presente)
  const [boundaries, setBoundaries] = React.useState<number[]>([]);
  const [nodeNames, setNodeNames] = React.useState<Record<number, string>>({}); // nodo tariffario per tratta (per indice)
  const [scelte, setScelte] = React.useState<number[]>([]); // fermate scelte come punto tariffario (indici); le altre tratte usano la loro prima fermata
  const [name, setName] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [loadedSaved, setLoadedSaved] = React.useState(false);

  React.useEffect(() => {
    // i nodi arrivati dal confronto con la bigliettazione valgono al posto dei salvati, in quel verso
    const nodi = applicare.current;
    if (nodi && nodi.direction === direction) {
      const dentro = (i: number) => Number.isInteger(i) && i >= 0 && i < stops.length;
      setBoundaries(nodi.boundaries.filter((i) => dentro(i) && i > 0));
      setScelte(nodi.scelte.filter(dentro));
      setNodeNames(nodi.nodeNames);
      setName("");
      setLoadedSaved(true);
      return;
    }
    applicare.current = null;
    // prova a caricare una polimetrica salvata per questo percorso+direzione
    let cancelled = false;
    setLoadedSaved(false);
    fetch(`${API()}/api/fares/polimetriche/saved?importId=${importId}`)
      .then(r => r.ok ? r.json() : [])
      .then((rows: any[]) => {
        if (cancelled) return;
        const match = rows.find(x => x.routeId === detail.routeId && x.variantId === detail.variantId && x.direction === direction);
        if (match && Array.isArray(match.boundaries)) {
          setBoundaries(match.boundaries.filter((i: number) => i > 0 && i < stops.length));
          setName(match.name || "");
          // ripristina i nomi-nodo dalle tratte salvate (per indice)
          const nn: Record<number, string> = {};
          if (Array.isArray(match.tratte)) for (const t of match.tratte) if (t?.nodeName) nn[t.index] = t.nodeName;
          setNodeNames(nn);
          // i punti tariffari scelti: le fermate salvate col segno «punto»
          const salvate: unknown[] = Array.isArray(match.stops) ? match.stops : [];
          setScelte(salvate.flatMap((f: any, i) => (f?.punto === true && i < stops.length ? [i] : [])));
        } else {
          setBoundaries(confiniDalleFasce(stops, fasce));
          setName("");
          setNodeNames({});
          setScelte([]);
        }
        setLoadedSaved(true);
      })
      .catch(() => { if (!cancelled) { setBoundaries(confiniDalleFasce(stops, fasce)); setNodeNames({}); setScelte([]); setLoadedSaved(true); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importId, detail.routeId, detail.variantId, direction]);

  const tratte = React.useMemo(() => buildTratte(stops, boundaries, fasce, nodeNames, scelte), [stops, boundaries, fasce, nodeNames, scelte]);
  const trattaOf = React.useMemo(() => trattaDelleFermate(stops.length, boundaries), [stops, boundaries]);
  // il punto tariffario di ogni tratta (indice di fermata)
  const punti = React.useMemo(() => tratte.map(t => t.puntoStopIdx), [tratte]);
  // numero (fascia dal capolinea) per indice-gruppo: usato per colore/etichetta delle tratte
  const groupNumbers = React.useMemo(() => {
    const arr: number[] = [];
    for (const t of tratte) arr[t.index] = t.number;
    return arr;
  }, [tratte]);

  const moveBoundary = (i: number, dir: -1 | 1) => {
    const ni = i + dir;
    if (ni <= 0 || ni >= stops.length) return;
    setBoundaries(prev => {
      if (prev.includes(ni)) return prev; // non collassare due confini
      return prev.map(x => x === i ? ni : x).sort((a, b) => a - b);
    });
  };

  const save = async (advance: boolean) => {
    setSaving(true);
    try {
      // il segno «punto» va solo sulle fermate scelte che valgono: le altre tratte usano la loro prima fermata
      const stopsPayload = stops.map((s, i) => ({
        ...s, tratta: trattaOf[i], ...(scelte.includes(i) && punti[trattaOf[i]] === i ? { punto: true } : {}),
      }));
      const body = {
        importId, routeId: detail.routeId, lineCode: detail.lineCode, lineName: detail.lineName,
        variantId: detail.variantId, direction,
        name: name || `${detail.lineCode} · ${stops[0].stopName} → ${stops[stops.length - 1].stopName}`,
        totalKm: stops[stops.length - 1]?.km ?? 0,
        boundaries, tratte, stops: stopsPayload,
      };
      const r = await fetch(`${API()}/api/fares/polimetriche/saved`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error((await r.json())?.error || "Salvataggio fallito");
      toast({ title: "Polimetrica salvata", description: `${tratte.length} tratte · ${fmtKm(body.totalKm)} km` });
      onSaved();
      if (advance) onNext();
    } catch (e: any) {
      toast({ title: "Errore", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const savedThis = direction === "AB" ? savedAB : savedBA;

  return (
    <div className="h-full flex flex-col">
      {/* Header percorso */}
      <div className="px-4 py-3 border-b border-emerald-900/40 flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="inline-flex items-center justify-center h-7 px-2 rounded bg-emerald-500/20 text-emerald-100 text-sm font-bold">{detail.lineCode}</span>
        <div className="min-w-0">
          <p className="text-sm text-emerald-100 font-medium leading-tight truncate">
            {stops[0]?.stopName} <ArrowRight className="w-3.5 h-3.5 inline mx-0.5 text-emerald-400/60" /> {stops[stops.length - 1]?.stopName}
          </p>
          <p className="text-[10px] text-emerald-400/50 font-mono flex items-center gap-1.5 flex-wrap">
            {detail.directionId != null && (
              <span className="px-1 rounded bg-emerald-500/15 text-emerald-300/80">verso GTFS: {dirLabel(detail.directionId)}</span>
            )}
            {detail.stopCount} fermate · {fmtKm(stops[stops.length - 1]?.km ?? 0)} km · {detail.tripCount} corse · km via {detail.distanceMethod === "shape" ? "shape GTFS" : "haversine"}
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          {/* Orientamento polimetrica: stesso percorso, diretto o invertito */}
          <button onClick={() => setDirection(d => d === "AB" ? "BA" : "AB")}
            title="Costruisci la polimetrica per lo stesso percorso in senso diretto (Andata) o invertito (Ritorno). Si salvano separatamente."
            className="flex items-center gap-1.5 text-[12px] px-2.5 py-1.5 rounded-lg border border-emerald-700/50 text-emerald-200 hover:bg-emerald-500/10 transition-colors">
            <ArrowLeftRight className="w-3.5 h-3.5" /> {direction === "AB" ? "Andata (diretto)" : "Ritorno (invertito)"}
          </button>
          {savedThis && (
            <span className="text-[11px] px-2 py-1 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1">
              <Check className="w-3 h-3" /> salvata
            </span>
          )}
        </div>
      </div>

      {/* Toolbar tratte */}
      <div className="px-4 py-2 border-b border-emerald-900/30 flex flex-wrap items-center gap-2 bg-emerald-950/30">
        <span className="text-[11px] text-emerald-400/60 font-semibold uppercase tracking-wider flex items-center gap-1.5">
          <Ruler className="w-3.5 h-3.5" /> Polimetrica · {tratte.length} tratte
        </span>
        <button onClick={() => { setBoundaries(confiniDalleFasce(stops, fasce)); setNodeNames({}); setScelte([]); }}
          disabled={fasce.length === 0}
          title="Rifà le tratte: una per ogni fascia chilometrica dell'azienda, contata dal capolinea. Toglie i nomi dei nodi e i punti tariffari scelti."
          className="text-[11px] px-2 py-1 rounded-lg border border-emerald-700/50 text-emerald-300/80 hover:bg-emerald-500/10 disabled:opacity-40 flex items-center gap-1">
          <RefreshCw className="w-3 h-3" /> Rigenera dalle fasce
        </button>
        <input
          value={name} onChange={(e) => setName(e.target.value)} maxLength={200}
          placeholder="Nome polimetrica (opzionale)"
          className="text-[12px] px-2.5 py-1.5 rounded-lg bg-emerald-950/50 border border-emerald-800/50 text-emerald-100 placeholder:text-emerald-500/40 focus:outline-none focus:border-emerald-500/60 w-56"
        />
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => save(false)} disabled={saving}
            className="text-[12px] px-3 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-50 flex items-center gap-1.5 transition-colors">
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Salva
          </button>
          <button onClick={() => save(true)} disabled={saving}
            className="text-[12px] px-3 py-1.5 rounded-lg bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400 disabled:opacity-50 flex items-center gap-1.5 transition-colors">
            Salva e prossimo <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Corpo: tratte summary + preview + strip */}
      <div className="flex-1 min-h-0 grid grid-cols-1 xl:grid-cols-[1fr_280px] gap-0">
        {/* Strip diagram (polilinea + banda tratte editabile) */}
        <div className="min-h-0 overflow-y-auto p-4">
          {!loadedSaved ? (
            <div className="flex items-center justify-center py-10 text-emerald-400/40"><Loader2 className="w-5 h-5 animate-spin" /></div>
          ) : (
            <StripDiagram stops={stops} boundaries={boundaries} trattaOf={trattaOf}
              groupNumbers={groupNumbers} nodeNames={nodeNames} onSetBoundaries={setBoundaries}
              onSetNodeName={(idx, val) => setNodeNames(prev => ({ ...prev, [idx]: val }))}
              punti={punti} scelte={scelte}
              onPunto={(i) => setScelte(prev => conPuntoScelto(prev, i, trattaOf))} />
          )}
        </div>

        {/* Pannello laterale: preview geografica + elenco tratte */}
        <div className="min-h-0 overflow-y-auto border-l border-emerald-900/40 bg-emerald-950/20 p-3 space-y-3">
          <RoutePreviewSvg stops={stops} shape={direction === "AB" ? detail.shape : (detail.shape ? [...detail.shape].reverse() : null)} trattaOf={trattaOf} groupNumbers={groupNumbers} />
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-400/50 mb-1.5">Tratte</p>
            <div className="space-y-1.5">
              {tratte.map((t) => (
                <div key={t.index} className="px-2 py-1.5 rounded-lg bg-emerald-950/40 border border-emerald-900/40">
                  <div className="flex items-center gap-2">
                    <span className="w-3 h-3 rounded-sm shrink-0" style={{ background: t.color }} />
                    <div className="min-w-0 flex-1">
                      <p className="text-[11px] text-emerald-100 font-medium leading-tight">{t.label}</p>
                      <p className="text-[9px] text-emerald-400/50 font-mono truncate">
                        {fmtKm(t.km)} km · {t.stopCount} ferm · {fmtKm(t.fromKm)}→{fmtKm(t.toKm)}
                      </p>
                      <p className="text-[9px] text-emerald-300/60 truncate flex items-center gap-1" title="Punto tariffario: i km fra i nodi si misurano da questa fermata">
                        <MapPin className="w-2.5 h-2.5 shrink-0" /> {t.puntoStopName} · km {fmtKm(t.puntoKm)}
                      </p>
                    </div>
                    {t.index > 0 && (
                      <div className="flex flex-col shrink-0">
                        <button title="Sposta confine indietro" onClick={() => moveBoundary(t.fromStopIdx, -1)}
                          className="p-0.5 text-emerald-400/50 hover:text-emerald-200"><ArrowUp className="w-3 h-3" /></button>
                        <button title="Sposta confine avanti" onClick={() => moveBoundary(t.fromStopIdx, 1)}
                          className="p-0.5 text-emerald-400/50 hover:text-emerald-200"><ArrowDown className="w-3 h-3" /></button>
                      </div>
                    )}
                  </div>
                  {/* Nodo tariffario (modificabile nello strip a sinistra) */}
                  {nodeNames[t.index] && (
                    <p className="mt-1 text-[10px] text-emerald-300/80 truncate" style={{ borderLeft: `3px solid ${t.color}`, paddingLeft: 6 }}>
                      🏷 {nodeNames[t.index]}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
          <MatriceFasce tratte={tratte} fasce={fasce} />
        </div>
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════
 *  La matrice a gradoni del percorso aperto: per ogni coppia di nodi la
 *  fascia dei km fra i loro punti tariffari (lib/polimetrica.ts)
 * ════════════════════════════════════════════════════════════════ */
function MatriceFasce({ tratte, fasce }: { tratte: Tratta[]; fasce: readonly FasciaKm[] }) {
  const matrice = React.useMemo(() => matriceDelleFasce(tratte.map(t => t.puntoKm), fasce), [tratte, fasce]);
  if (tratte.length < 2) return null;
  const nome = (t: Tratta) => t.nodeName.trim() || `T${t.number}`;
  const massimo = Math.max(1, ...matrice.flat().filter((v): v is number => v != null));
  return (
    <div>
      <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-400/50 mb-1.5">Matrice delle fasce</p>
      <div className="overflow-x-auto">
        <table className="border-collapse text-[10px] font-mono">
          <tbody>
            {tratte.map((t, r) => (
              <tr key={t.index}>
                {matrice[r].map((v, c) => (
                  <td key={c}
                    title={`${nome(tratte[c])} → ${nome(t)}: ${fmtKm(Math.abs(t.puntoKm - tratte[c].puntoKm))} km`}
                    className="w-[18px] h-[18px] text-center text-emerald-50 border border-emerald-900/60"
                    style={{ background: `rgba(16,185,129,${v == null ? 0 : 0.12 + 0.5 * (massimo <= 1 ? 0 : (v - 1) / (massimo - 1))})` }}>
                    {v ?? "—"}
                  </td>
                ))}
                <td className="pl-1.5 text-left whitespace-nowrap" style={{ color: t.color }}>{nome(t)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1 text-[9px] text-emerald-400/40 leading-snug">
        La fascia dei km fra i punti tariffari dei due nodi, dalle fasce chilometriche dell'azienda.
      </p>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════
 *  Strip diagram — elenco fermate con banda tratte e confini editabili
 * ════════════════════════════════════════════════════════════════ */
function StripDiagram({ stops, boundaries, trattaOf, groupNumbers, nodeNames, onSetBoundaries, onSetNodeName, punti, scelte, onPunto }: {
  stops: PStop[]; boundaries: number[]; trattaOf: number[];
  groupNumbers: number[];
  nodeNames: Record<number, string>;
  onSetBoundaries: (b: number[]) => void;
  onSetNodeName: (idx: number, val: string) => void;
  /** il punto tariffario di ogni tratta (indice di fermata) */
  punti: number[];
  /** le fermate scelte a mano come punto tariffario */
  scelte: number[];
  onPunto: (stopIdx: number) => void;
}) {
  const numOf = (gi: number) => groupNumbers[gi] ?? gi + 1;
  const rowRefs = React.useRef<(HTMLDivElement | null)[]>([]);
  const dragRef = React.useRef<number | null>(null);          // confine in trascinamento (valore corrente)
  const boundsRef = React.useRef<number[]>(boundaries);       // copia autorevole durante il drag
  const [activeDrag, setActiveDrag] = React.useState<number | null>(null);
  // mantieni boundsRef allineato ai props quando NON stai trascinando
  if (dragRef.current == null) boundsRef.current = boundaries;

  const createBoundary = (i: number) => {
    if (i <= 0 || i >= stops.length) return;
    onSetBoundaries([...new Set([...boundaries, i])].sort((a, b) => a - b));
  };
  const removeBoundary = (i: number) => onSetBoundaries(boundaries.filter(x => x !== i));

  // drag: listener globali, attivi solo quando dragRef != null
  React.useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (cur == null) return;
      e.preventDefault();
      // gap più vicino (1..n-1) confrontando con il bordo superiore della riga
      let best = -1, bestD = Infinity;
      for (let g = 1; g < stops.length; g++) {
        const el = rowRefs.current[g];
        if (!el) continue;
        const top = el.getBoundingClientRect().top;
        const d = Math.abs(e.clientY - top);
        if (d < bestD) { bestD = d; best = g; }
      }
      if (best < 0) return;
      // non superare i confini adiacenti (partizioni: niente sovrapposizioni)
      const others = boundsRef.current.filter(b => b !== cur);
      const prev = others.filter(b => b < cur).reduce((m, b) => Math.max(m, b), 0);
      const nextArr = others.filter(b => b > cur);
      const next = nextArr.length ? Math.min(...nextArr) : stops.length;
      let g = Math.min(Math.max(best, prev + 1), next - 1);
      if (g < 1) g = 1; if (g > stops.length - 1) g = stops.length - 1;
      if (g === cur) return;
      const updated = [...others, g].sort((a, b) => a - b);
      boundsRef.current = updated;
      dragRef.current = g;
      setActiveDrag(g);
      onSetBoundaries(updated);
    };
    const onUp = () => { dragRef.current = null; setActiveDrag(null); };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp); };
  }, [stops.length, onSetBoundaries]);

  const startDrag = (i: number) => { dragRef.current = i; setActiveDrag(i); };

  return (
    <div className="max-w-2xl select-none">
      {stops.map((s, i) => {
        const tIdx = trattaOf[i];
        const tNum = numOf(tIdx);
        const color = trattaColor(tNum - 1);
        const isBoundary = boundaries.includes(i);
        const isFirstOfTratta = i === 0 || trattaOf[i - 1] !== tIdx;
        const isPunto = punti[tIdx] === i;
        const sceltoAMano = isPunto && scelte.includes(i);
        return (
          <div key={`${s.stopId}-${i}`} ref={(el) => { rowRefs.current[i] = el; }}>
            {/* Confine tra fermata i-1 e i */}
            {i > 0 && (
              isBoundary ? (
                <div className={`flex items-center gap-2 h-6 -my-px rounded ${activeDrag === i ? "bg-emerald-500/10" : ""}`}>
                  <span className="w-[3px] self-stretch shrink-0 bg-transparent" />
                  <div
                    onPointerDown={(e) => { e.preventDefault(); startDrag(i); }}
                    title="Trascina per spostare il confine di tratta"
                    className="flex-1 flex items-center gap-1.5 cursor-grab active:cursor-grabbing text-[9px] font-medium"
                    style={{ color }}
                  >
                    <span className="flex-1 border-t-2 border-dashed" style={{ borderColor: color }} />
                    <GripHorizontal className="w-3.5 h-3.5" />
                    <span className="uppercase tracking-wide">confine · trascina</span>
                    <span className="flex-1 border-t-2 border-dashed" style={{ borderColor: color }} />
                  </div>
                  <button onClick={() => removeBoundary(i)} title="Unisci alla tratta precedente"
                    className="shrink-0 p-0.5 rounded text-emerald-400/50 hover:text-red-400 hover:bg-red-500/10">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <button onClick={() => createBoundary(i)} title="Dividi: inizia una nuova tratta qui"
                  className="group/divider w-full flex items-center gap-2 h-4 -my-px">
                  <span className="w-[3px] self-stretch shrink-0" style={{ background: color }} />
                  <span className="flex-1 flex items-center gap-2 text-[9px] text-emerald-500/0 group-hover/divider:text-emerald-400/70 transition-opacity">
                    <span className="flex-1 border-t border-dashed border-emerald-700/0 group-hover/divider:border-emerald-600/50" />
                    <span className="flex items-center gap-1 opacity-0 group-hover/divider:opacity-100"><Scissors className="w-2.5 h-2.5" /> dividi qui</span>
                    <span className="flex-1 border-t border-dashed border-emerald-700/0 group-hover/divider:border-emerald-600/50" />
                  </span>
                </button>
              )
            )}
            {/* Header tratta: etichetta + NODO TARIFFARIO (editabile) */}
            {isFirstOfTratta && (
              <div className="flex items-center gap-2 mt-2 mb-1">
                <span className="w-[3px] self-stretch shrink-0" style={{ background: color }} />
                <span className="text-[10px] px-1.5 py-1 rounded font-bold shrink-0" style={{ background: `${color}22`, color }}>T{tNum}</span>
                <input
                  value={nodeNames[tIdx] ?? ""}
                  onChange={(e) => onSetNodeName(tIdx, e.target.value)} maxLength={120}
                  placeholder="Nome nodo tariffario…"
                  className="flex-1 min-w-0 text-[12px] px-2 py-1 rounded bg-emerald-950/60 border text-emerald-100 placeholder:text-emerald-500/40 focus:outline-none focus:border-emerald-400/70"
                  style={{ borderColor: `${color}66`, borderLeftWidth: 3, borderLeftColor: color }}
                />
              </div>
            )}
            {/* Fermata */}
            <div className="flex items-stretch gap-2">
              <span className="w-[3px] shrink-0" style={{ background: color }} />
              <div className="flex items-center gap-3 flex-1 py-1.5">
                <span className="relative flex items-center justify-center shrink-0">
                  <span className="w-2.5 h-2.5 rounded-full" style={{ background: color, boxShadow: `0 0 0 2px rgba(0,0,0,0.3)` }} />
                </span>
                <span className="text-[10px] text-emerald-500/40 font-mono w-6 text-right shrink-0">{i + 1}</span>
                <button type="button" onClick={() => onPunto(i)} aria-pressed={isPunto}
                  aria-label={isPunto ? `Punto tariffario del nodo: ${s.stopName}` : `Usa ${s.stopName} come punto tariffario del nodo`}
                  title={sceltoAMano
                    ? "Punto tariffario del nodo: i km fra i nodi si misurano da questa fermata. Clic per tornare alla prima fermata della tratta."
                    : isPunto ? "Punto tariffario del nodo: i km fra i nodi si misurano da questa fermata (la prima della tratta)."
                      : "Usa questa fermata come punto tariffario del nodo"}
                  className={`shrink-0 p-0.5 rounded focus:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400 ${isPunto ? "" : "text-emerald-500/25 hover:text-emerald-300"}`}
                  style={isPunto ? { color } : undefined}>
                  <MapPin className="w-3.5 h-3.5" fill={isPunto ? "currentColor" : "none"} fillOpacity={0.35} />
                </button>
                <span className="flex-1 min-w-0 text-[13px] text-emerald-100 truncate">{s.stopName}</span>
                <span className="text-[10px] text-emerald-300/70 font-mono w-16 text-right shrink-0">{fmtKm(s.km)} km</span>
                <span className="text-[10px] text-emerald-400/40 font-mono w-16 text-right shrink-0">
                  {i > 0 ? `+${fmtKm(s.distPrev)}` : "—"}
                </span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════
 *  Preview geografica SVG (no token mapbox) — polilinea colorata per tratta
 * ════════════════════════════════════════════════════════════════ */
function RoutePreviewSvg({ stops, shape, trattaOf, groupNumbers }: {
  stops: PStop[]; shape: [number, number][] | null; trattaOf: number[]; groupNumbers: number[];
}) {
  const colorOf = (gi: number) => trattaColor((groupNumbers[gi] ?? gi + 1) - 1);
  const W = 256, H = 200, pad = 10;
  const pts = React.useMemo(() => stops.map(s => ({ x: s.lon, y: s.lat })), [stops]);
  const all = shape && shape.length > 1 ? shape.map(([lon, lat]) => ({ x: lon, y: lat })) : pts;
  if (all.length < 2) return null;
  const xs = all.map(p => p.x), ys = all.map(p => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const spanX = maxX - minX || 1e-6, spanY = maxY - minY || 1e-6;
  const scale = Math.min((W - 2 * pad) / spanX, (H - 2 * pad) / spanY);
  const ox = (W - spanX * scale) / 2, oy = (H - spanY * scale) / 2;
  const tx = (x: number) => ox + (x - minX) * scale;
  const ty = (y: number) => H - (oy + (y - minY) * scale); // flip Y (lat su)

  return (
    <div className="rounded-lg border border-emerald-900/40 bg-black/30 overflow-hidden">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-400/50 px-2 pt-1.5">Polilinea</p>
      <svg width="100%" viewBox={`0 0 ${W} ${H}`} className="block">
        {/* shape di contesto */}
        {shape && shape.length > 1 && (
          <polyline points={shape.map(([lon, lat]) => `${tx(lon)},${ty(lat)}`).join(" ")}
            fill="none" stroke="#34d39933" strokeWidth={3} strokeLinejoin="round" strokeLinecap="round" />
        )}
        {/* segmenti fermata→fermata colorati per tratta */}
        {stops.slice(1).map((s, i) => {
          const a = stops[i], b = s;
          return <line key={i} x1={tx(a.lon)} y1={ty(a.lat)} x2={tx(b.lon)} y2={ty(b.lat)}
            stroke={colorOf(trattaOf[i + 1])} strokeWidth={2} strokeLinecap="round" />;
        })}
        {/* fermate */}
        {stops.map((s, i) => (
          <circle key={i} cx={tx(s.lon)} cy={ty(s.lat)} r={i === 0 || i === stops.length - 1 ? 3.2 : 1.8}
            fill={colorOf(trattaOf[i])} stroke="#000" strokeWidth={0.5} />
        ))}
      </svg>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════
 *  Export "a gradoni" — matrice triangolare delle polimetriche salvate
 * ════════════════════════════════════════════════════════════════ */
interface SavedPolimetrica {
  id: string; routeId: string; lineCode: string | null; lineName: string | null;
  variantId: string; direction: string; name: string | null;
  totalKm: number | null; stopCount: number | null; trattaCount: number | null;
  stops: { stopName: string; km: number; tratta: number; punto?: boolean }[] | null;
  tratte: { index: number; number?: number; nodeName?: string; label?: string; km?: number; fromStopName?: string; toStopName?: string }[] | null;
}

const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

/** colore cella in base alla fascia (più alta = più scuro). */
function gradoniCellColor(v: number, maxV: number): { bg: string; fg: string } {
  const t = maxV <= 1 ? 0 : (v - 1) / (maxV - 1);
  const L = Math.round(88 - t * 45); // 88% → 43%
  return { bg: `hsl(152,55%,${L}%)`, fg: L < 60 ? "#ffffff" : "#064e3b" };
}

function renderGradoniTable(p: SavedPolimetrica, fasce: readonly FasciaKm[]): string {
  // Matrice triangolare NODO TARIFFARIO × NODO TARIFFARIO (compatta) + colonna
  // laterale con tutte le fermate colorate per tratta (come nell'area di lavoro).
  const tratte = (p.tratte || []).slice().sort((a, b) => a.index - b.index);
  const stops = p.stops || [];
  if (tratte.length < 1) return `<p class="empty">Nessuna tratta definita.</p>`;
  const N = tratte.length;
  // di ogni nodo: la prima fermata (numero e colore della tratta) e il punto tariffario (i km della matrice).
  // Si ricalcolano dalle fermate salvate: un salvataggio di prima della 6.33 porta il numero a tratte da 6 km.
  const nodi = nodiSalvati(stops, N);
  const kmDi = (i: number | undefined): number | null => (i !== undefined && Number.isFinite(stops[i]?.km) ? stops[i].km : null);
  const numberOf = (i: number) => {                               // fascia dal capolinea
    const k = kmDi(nodi[i]?.prima);
    if (k != null) return numeroTratta(k, i, fasce);
    // senza km resta il numero salvato, ma solo se è un numero: finisce nell'HTML della stampa
    const salvato = Number(tratte[i].number);
    return Number.isInteger(salvato) && salvato > 0 ? salvato : i + 1;
  };
  const colorOf = (i: number) => trattaColor(numberOf(i) - 1);
  const nodeLabel = (i: number) => (tratte[i].nodeName || "").trim() || `Tratta ${numberOf(i)}`;
  const kmPunti = nodi.map(n => kmDi(n?.punto));
  const matrice = matriceDelleFasce(kmPunti, fasce);
  const maxV = Math.max(1, ...matrice.flat().filter((v): v is number => v != null));

  // ── Matrice a gradoni (nodo × nodo) ──
  let rows = "";
  for (let r = 0; r < N; r++) {
    let cells = "";
    for (let c = 0; c < r; c++) {
      const v = matrice[r][c]; // fascia dei km fra i punti tariffari del nodo c e del nodo r
      if (v == null) { cells += `<td class="v">—</td>`; continue; }
      const { bg, fg } = gradoniCellColor(v, maxV);
      cells += `<td class="v" style="background:${bg};color:${fg}">${v}</td>`;
    }
    const kmPunto = kmPunti[r];
    cells += `<td class="name"><span class="dot" style="background:${colorOf(r)}"></span>T${numberOf(r)} · ${esc(nodeLabel(r))}${kmPunto == null ? "" : ` <span class="pk">km ${fmtKm(kmPunto)}</span>`}</td>`;
    rows += `<tr>${cells}</tr>`;
  }

  // ── Colonna fermate colorate per tratta ──
  let stopRows = "";
  let prevG = -1;
  for (const [idx, s] of stops.entries()) {
    const gi = s.tratta;
    if (gi !== prevG) {
      const lbl = gi >= 0 && gi < N ? `T${numberOf(gi)} · ${esc(nodeLabel(gi))}` : `Tratta`;
      stopRows += `<div class="grp" style="border-left-color:${gi >= 0 && gi < N ? colorOf(gi) : "#ccc"}">${lbl}</div>`;
      prevG = gi;
    }
    const col = gi >= 0 && gi < N ? colorOf(gi) : "#ccc";
    const punto = nodi[gi]?.punto === idx;
    stopRows += `<div class="st${punto ? " pt" : ""}"><span class="d" style="background:${col}"></span><span class="nm">${punto ? "◆ " : ""}${esc(s.stopName)}</span><span class="km">${fmtKm(s.km)}</span></div>`;
  }

  const first = stops[0]?.stopName ?? nodeLabel(0);
  const last = stops[stops.length - 1]?.stopName ?? nodeLabel(N - 1);
  const codice = [p.routeId, p.variantId].filter(Boolean).join(" · ");
  return `
    <section class="poli">
      <h2>${esc(p.lineCode || "")} — ${esc(p.name || `${first} → ${last}`)}</h2>
      <p class="meta"><b>Cod. percorso:</b> ${esc(codice)} · ${fmtKm(p.totalKm ?? 0)} km · ${N} nodi tariffari${stops.length ? ` · ${stops.length} fermate` : ""}
        <span class="hint">— valore cella = fascia dei km fra i punti tariffari (◆) dei due nodi.</span></p>
      <div class="cols">
        <table class="grad"><tbody>${rows}</tbody></table>
        <div class="stoplist">${stopRows}</div>
      </div>
    </section>`;
}

/** Scarica il logo Fares Engine e lo converte in data URL (stampa affidabile). */
async function fetchLogoDataUrl(): Promise<string | null> {
  try {
    const r = await fetch("/faresengine.png");
    if (!r.ok) return null;
    const blob = await r.blob();
    return await new Promise<string | null>((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(typeof fr.result === "string" ? fr.result : null);
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch { return null; }
}

function openGradoniExport(rows: SavedPolimetrica[], agencyName: string | null, filename: string, logoDataUrl: string | null, fasce: readonly FasciaKm[]) {
  // ordina per linea/codice
  const sorted = [...rows].sort((a, b) =>
    (a.lineCode || "").localeCompare(b.lineCode || "", "it", { numeric: true }) ||
    (a.routeId || "").localeCompare(b.routeId || "") ||
    (a.variantId || "").localeCompare(b.variantId || ""));
  const body = sorted.map((r) => renderGradoniTable(r, fasce)).join("\n");
  // le fasce con cui sono fatte le matrici: chi convalida le ha sotto gli occhi
  const elencoFasce = fasce.map((f) => `${f.fascia}: fino a ${kmScritti(f.kmTo)} km`).join(" · ");
  const logoImg = logoDataUrl ? `<img src="${logoDataUrl}" alt="Fares Engine" />` : "";
  const html = `<!doctype html><html lang="it"><head><meta charset="utf-8">
<title>Polimetriche a gradoni${agencyName ? " — " + esc(agencyName) : ""}</title>
<style>
  @page{size:A3 landscape;margin:10mm 10mm 16mm 10mm}
  /* forza la stampa degli sfondi colorati (gradoni, pallini, banda tratte) */
  *{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;color-adjust:exact !important}
  :root{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  body{margin:0;padding:24px 24px 56px;color:#0f172a;background:#f8fafc}
  header{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:16px;border-bottom:2px solid #10b981;padding-bottom:10px}
  header h1{font-size:16px;margin:0;color:#065f46}
  header .sub{font-size:11px;color:#475569;margin-top:2px}
  .brand{display:flex;align-items:center;gap:9px}
  .brand img{height:36px;width:auto}
  .brand .bt{line-height:1.15}
  .brand .bt small{display:block;font-weight:600;color:#10b981;font-size:8px;letter-spacing:.1em;text-transform:uppercase}
  .brand .bt b{font-size:13px;font-weight:800;color:#065f46}
  button.print{background:#10b981;color:#053b2c;border:0;border-radius:8px;padding:8px 14px;font-weight:600;cursor:pointer}
  section.poli{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin-bottom:14px;break-inside:avoid;page-break-inside:avoid}
  section.poli h2{font-size:14px;margin:0 0 2px;color:#0f172a}
  .meta{font-size:10px;color:#64748b;margin:0 0 8px}
  .meta .hint{color:#94a3b8}
  .cols{display:flex;gap:24px;align-items:flex-start}
  table.grad{border-collapse:collapse;font-size:11px;flex:0 0 auto}
  table.grad td{border:1px solid #e2e8f0;text-align:center;height:18px;min-width:18px;padding:0 3px}
  table.grad td.v{font-variant-numeric:tabular-nums;font-weight:700}
  table.grad td.name{text-align:left;white-space:nowrap;padding:0 7px;font-weight:600;background:#fff;border-left:2px solid #cbd5e1}
  .name .dot{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px;vertical-align:middle}
  .name .pk{font-weight:400;color:#64748b;font-variant-numeric:tabular-nums;margin-left:4px}
  .fasce{font-size:10px;color:#475569;margin:0 0 12px}
  .fasce b{color:#065f46}
  /* colonna fermate colorate per tratta (A3 orizzontale → 3 colonne) */
  .stoplist{flex:1 1 auto;min-width:0;columns:3;column-gap:24px;font-size:10px}
  .stoplist .grp{break-inside:avoid;font-weight:700;color:#0f172a;background:#f1f5f9;border-left:3px solid #ccc;padding:2px 6px;margin:4px 0 2px}
  .stoplist .st{display:flex;align-items:center;gap:5px;padding:1px 2px;break-inside:avoid}
  .stoplist .st .d{width:7px;height:7px;border-radius:50%;flex:0 0 auto}
  .stoplist .st .nm{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .stoplist .st .km{color:#94a3b8;font-variant-numeric:tabular-nums;flex:0 0 auto}
  .stoplist .st.pt .nm{font-weight:700;color:#0f172a}
  .empty{color:#94a3b8;font-style:italic}
  /* footer di sponsorizzazione — ripetuto su ogni pagina in stampa */
  .brand-footer{position:fixed;left:0;right:0;bottom:4mm;display:flex;align-items:center;justify-content:center;gap:7px;font-size:9px;color:#64748b}
  .brand-footer img{height:14px;width:auto;opacity:.95}
  @media print{body{background:#fff;padding:8px 0 56px}button.print{display:none}header{position:static}}
</style></head>
<body>
  <header>
    <div>
      <h1>Polimetriche a gradoni${agencyName ? " · " + esc(agencyName) : ""}</h1>
      <div class="sub">${esc(filename || "")} · ${sorted.length} percorsi · generato il ${new Date().toLocaleString("it-IT")}</div>
    </div>
    <div style="display:flex;align-items:center;gap:14px">
      <div class="brand">${logoImg}<div class="bt"><small>Powered by</small><b>Cerbero Fares Engine</b></div></div>
      <button class="print" onclick="window.print()">Stampa / Salva PDF</button>
    </div>
  </header>
  <p class="fasce"><b>Fasce chilometriche</b> — ${esc(elencoFasce)}. In ogni cella la fascia dei km fra i punti tariffari (◆) dei due nodi; il punto di un nodo è la fermata scelta o, se non è stata scelta, la prima della tratta.</p>
  ${body || '<p class="empty">Nessun percorso.</p>'}
  <div class="brand-footer">${logoImg}<span>Powered by <b>Cerbero Fares Engine</b></span></div>
</body></html>`;
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.open();
  w.document.write(html);
  w.document.close();
}
