/**
 * Il confronto di un percorso della bigliettazione col percorso del programma,
 * in figura (tappa 7.47). Tre disegni che si parlano:
 * - i due righelli dei km: in alto dove la bigliettazione mette ogni punto, in
 *   basso dove cade la sua fermata coi km del programma, e una linea fra i due;
 * - la matrice delle coppie di nodi, colorata con l'esito (uguale, cambia,
 *   senza fascia, manca) e con la fascia nuova;
 * - la mappa del percorso del programma, coi punti tariffari sulle fermate.
 * Toccando un punto o una casella si accende la stessa cosa negli altri due.
 *
 * La mappa legge GET /api/fares/polimetriche/imports/:id/percorso (fermate con
 * le coordinate e tracciato); niente mappe esterne. I conti in
 * lib/polimetrica-confronto-grafico.ts.
 */
import React from "react";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { ETICHETTE_ESITO, type Confronto, type Esito, type FermataPercorso, type PercorsoAzienda, type RigaCoppia, type RigaPunto } from "@/lib/polimetrica-confronto";
import {
  coordinataValida, coordinateDeiPunti, ETICHETTE_STATO_PUNTO, matriceDelConfronto, proiezione, righeDelleEtichette, scalaDeiKm, statoDelPunto, versoDelCambio,
  type MatriceDelConfronto, type PuntoGeo, type StatoPunto,
} from "@/lib/polimetrica-confronto-grafico";

const km1 = (n: number | null) => (n == null ? "—" : n.toLocaleString("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 2 }));
const conSegno = (n: number | null) => (n == null ? "—" : `${n > 0 ? "+" : ""}${km1(n)}`);

type Scelto = { tipo: "punto"; ordine: number } | { tipo: "coppia"; da: string; a: string } | null;

const COLORE_PUNTO: Record<StatoPunto, { linea: string; pieno: string }> = {
  vicino: { linea: "stroke-emerald-400", pieno: "fill-emerald-400" },
  lontano: { linea: "stroke-amber-400", pieno: "fill-amber-400" },
  fuoriOrdine: { linea: "stroke-rose-400", pieno: "fill-rose-400" },
  senzaFermata: { linea: "stroke-emerald-700", pieno: "fill-emerald-950" },
};
const CASELLA_ESITO: Record<Esito, string> = {
  uguale: "bg-emerald-800/70 text-emerald-50",
  cambia: "bg-amber-400/85 text-amber-950 font-semibold",
  spenta: "bg-sky-950/40 text-sky-200",
  manca: "border border-dashed border-rose-400/60 text-rose-300",
};
const RIGHE_SPENTE = { backgroundImage: "repeating-linear-gradient(45deg, transparent, transparent 3px, rgba(125,211,252,0.25) 3px, rgba(125,211,252,0.25) 6px)" };

/** Attiva un elemento disegnato anche da tastiera. */
const daTastiera = (fai: () => void) => (e: React.KeyboardEvent) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fai(); }
};

interface Geometria { fermate: (PuntoGeo & { stopId: string; nome: string })[]; forma: PuntoGeo[] }

export function ConfrontoGrafico({ importId, confronto, aziendale, fermate }: {
  importId: string; confronto: Confronto; aziendale: PercorsoAzienda;
  /** le fermate del percorso del programma nel verso scelto */
  fermate: readonly FermataPercorso[];
}) {
  const [scelto, setScelto] = React.useState<Scelto>(null);
  const [geo, setGeo] = React.useState<Geometria | null>(null);
  const [erroreGeo, setErroreGeo] = React.useState<string | null>(null);

  React.useEffect(() => { setScelto(null); }, [aziendale.routeId, aziendale.variantId]);
  React.useEffect(() => {
    let vivo = true;
    setGeo(null); setErroreGeo(null);
    const q = new URLSearchParams({ routeId: aziendale.routeId, variantId: aziendale.variantId });
    apiFetch<{ stops?: unknown; shape?: unknown }>(`/api/fares/polimetriche/imports/${encodeURIComponent(importId)}/percorso?${q}`)
      .then((d) => {
        if (!vivo) return;
        const stops = Array.isArray(d.stops) ? d.stops : [];
        const forma = Array.isArray(d.shape) ? d.shape : [];
        setGeo({
          fermate: stops.map((s: any) => ({ stopId: String(s?.stopId ?? ""), nome: String(s?.stopName ?? ""), lat: Number(s?.lat), lon: Number(s?.lon) })).filter(coordinataValida),
          forma: forma.map((x: any) => ({ lon: Number(x?.[0]), lat: Number(x?.[1]) })).filter(coordinataValida),
        });
      })
      .catch((e: any) => { if (vivo) setErroreGeo(e?.message || "Percorso non leggibile"); });
    return () => { vivo = false; };
  }, [importId, aziendale.routeId, aziendale.variantId]);

  const matrice = React.useMemo(() => matriceDelConfronto(confronto), [confronto]);
  const coppiaScelta = scelto?.tipo === "coppia"
    ? confronto.coppie.find((x) => (x.da === scelto.da && x.a === scelto.a) || (x.da === scelto.a && x.a === scelto.da)) ?? null : null;
  const puntoScelto = scelto?.tipo === "punto" ? confronto.punti.find((x) => x.ordine === scelto.ordine) ?? null : null;
  const acceso = (p: RigaPunto) =>
    scelto?.tipo === "punto" ? p.ordine === scelto.ordine : scelto?.tipo === "coppia" ? p.nodo === scelto.da || p.nodo === scelto.a : false;

  return (
    <section className="rounded-xl border border-emerald-900/40 bg-emerald-950/20 p-3 space-y-3">
      <div>
        <h3 className="text-[12px] font-semibold text-emerald-200">Il confronto in figura</h3>
        <p className="text-[11px] text-emerald-300/70 max-w-3xl">
          In alto dove la bigliettazione mette ogni punto, in basso dove cade la sua fermata coi km del programma. Più la linea è storta, più i km sono cambiati.
          Tocca un punto o una casella: si accende anche negli altri disegni.
        </p>
      </div>

      <Righelli confronto={confronto} acceso={acceso} onScegli={(ordine) => setScelto({ tipo: "punto", ordine })} />
      <LegendaPunti />

      <div className="flex flex-col xl:flex-row gap-3 items-start">
        <MatriceConfronto matrice={matrice} scelto={scelto} onScegli={(da, a) => setScelto({ tipo: "coppia", da, a })} />
        <Mappa confronto={confronto} fermate={fermate} geo={geo} errore={erroreGeo} acceso={acceso} onScegli={(ordine) => setScelto({ tipo: "punto", ordine })} />
      </div>

      <div aria-live="polite" className="text-[12px] min-h-5">
        {puntoScelto && <DettaglioPunto p={puntoScelto} />}
        {coppiaScelta && <DettaglioCoppia x={coppiaScelta} />}
        {!puntoScelto && !coppiaScelta && <p className="text-[11px] text-emerald-400/60 italic">Tocca un punto o una casella per vederne i numeri.</p>}
      </div>
    </section>
  );
}

/* ── I due righelli ─────────────────────────────────────────────────────── */

const W = 1000, SINISTRA = 104, DESTRA = 16, Y_SU = 50, Y_GIU = 116, ALTEZZA = 152;

function Righelli({ confronto, acceso, onScegli }: {
  confronto: Confronto; acceso: (p: RigaPunto) => boolean; onScegli: (ordine: number) => void;
}) {
  const { massimo, tacche } = React.useMemo(() => scalaDeiKm(confronto), [confronto]);
  const x = (km: number) => SINISTRA + (Math.max(0, km) / massimo) * (W - SINISTRA - DESTRA);
  /* i numeri dei punti sopra il righello, su più righe dove sono fitti */
  const righe = righeDelleEtichette(confronto.punti.map((p) => x(p.kmUfficiale)), 18);

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${ALTEZZA}`} className="block w-full min-w-[640px]" role="group" aria-label="I km della bigliettazione e quelli del programma, punto per punto">
        <text x={8} y={Y_SU + 4} className="fill-emerald-200 text-[13px]">Bigliettazione</text>
        <text x={8} y={Y_GIU + 4} className="fill-emerald-200 text-[13px]">Programma</text>
        <line x1={SINISTRA} x2={W - DESTRA} y1={Y_SU} y2={Y_SU} className="stroke-emerald-700" strokeWidth={2} />
        <line x1={SINISTRA} x2={W - DESTRA} y1={Y_GIU} y2={Y_GIU} className="stroke-emerald-700" strokeWidth={2} />
        {tacche.map((k) => (
          <g key={k}>
            <line x1={x(k)} x2={x(k)} y1={Y_SU - 4} y2={Y_SU + 4} className="stroke-emerald-700" />
            <line x1={x(k)} x2={x(k)} y1={Y_GIU - 4} y2={Y_GIU + 4} className="stroke-emerald-700" />
            <text x={x(k)} y={Y_GIU + 22} textAnchor="middle" className="fill-emerald-400/70 text-[11px]">{k} km</text>
          </g>
        ))}
        {confronto.punti.map((p, i) => {
          const stato = statoDelPunto(p), c = COLORE_PUNTO[stato], on = acceso(p);
          const xs = x(p.kmUfficiale), xg = p.kmNuovo == null ? null : x(p.kmNuovo);
          const etichetta = `Punto ${p.ordine}, ${p.nome ?? p.codice}: ${ETICHETTE_STATO_PUNTO[stato]}`;
          return (
            <g key={p.ordine} role="button" tabIndex={0} aria-label={etichetta} aria-pressed={on}
              onClick={() => onScegli(p.ordine)} onKeyDown={daTastiera(() => onScegli(p.ordine))} className="cursor-pointer focus:outline-none">
              <title>{`${p.ordine}. ${p.nome ?? p.codice} · bigliettazione ${km1(p.kmUfficiale)} km · ${p.fermata ? `programma ${km1(p.kmNuovo)} km (${conSegno(p.differenza)})` : "senza fermata"}`}</title>
              {xg != null && (
                <>
                  <line x1={xs} y1={Y_SU} x2={xg} y2={Y_GIU} stroke="transparent" strokeWidth={10} />
                  <line x1={xs} y1={Y_SU} x2={xg} y2={Y_GIU} className={c.linea} strokeWidth={on ? 3 : 1.5} strokeDasharray={stato === "fuoriOrdine" ? "4 3" : undefined} />
                  <circle cx={xg} cy={Y_GIU} r={on ? 5.5 : 4} className={`${c.pieno} stroke-emerald-950`} strokeWidth={1} />
                </>
              )}
              <circle cx={xs} cy={Y_SU} r={on ? 5.5 : 4} className={`${c.pieno} ${stato === "senzaFermata" ? "stroke-emerald-500" : "stroke-emerald-950"}`} strokeWidth={stato === "senzaFermata" ? 1.5 : 1} />
              <text x={xs} y={Y_SU - 12 - (righe[i] ?? 0) * 13} textAnchor="middle"
                className={`text-[11px] tabular-nums ${on ? "fill-white font-semibold" : "fill-emerald-300/80"}`}>{p.ordine}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function LegendaPunti() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-emerald-300/80">
      {(Object.keys(COLORE_PUNTO) as StatoPunto[]).map((s) => (
        <span key={s} className="flex items-center gap-1.5">
          <svg width="22" height="10" aria-hidden className="shrink-0">
            {s === "senzaFermata"
              ? <circle cx="11" cy="5" r="3.5" className="fill-emerald-950 stroke-emerald-500" strokeWidth={1.5} />
              : <line x1="1" y1="5" x2="21" y2="5" className={COLORE_PUNTO[s].linea} strokeWidth={2} strokeDasharray={s === "fuoriOrdine" ? "4 3" : undefined} />}
          </svg>
          {ETICHETTE_STATO_PUNTO[s]}
        </span>
      ))}
    </div>
  );
}

/* ── La matrice delle coppie ────────────────────────────────────────────── */

function MatriceConfronto({ matrice, scelto, onScegli }: {
  matrice: MatriceDelConfronto; scelto: Scelto; onScegli: (da: string, a: string) => void;
}) {
  const { nodi, celle } = matrice;
  const scelta = (x: RigaCoppia | null) =>
    !!x && scelto?.tipo === "coppia" && ((x.da === scelto.da && x.a === scelto.a) || (x.da === scelto.a && x.a === scelto.da));
  return (
    <div className="w-full xl:w-auto xl:max-w-[55%] space-y-2">
      <h4 className="text-[11px] font-semibold text-emerald-300/80">Le coppie: la fascia nuova, col colore dell'esito</h4>
      {nodi.length < 2 ? (
        <p className="text-[12px] text-emerald-300/70">Servono almeno due nodi con la loro fermata.</p>
      ) : (
        <div className="rounded-xl border border-emerald-900/40 bg-emerald-950/30 p-2 overflow-auto max-h-[60vh]">
          <table className="border-separate" style={{ borderSpacing: 2 }} aria-label="Matrice del confronto delle fasce">
            <thead>
              <tr>
                <th className="sticky left-0 top-0 z-20 bg-emerald-950" />
                {nodi.slice(0, -1).map((n) => (
                  <th key={n.nodo} scope="col" title={n.nome} className="sticky top-0 z-10 bg-emerald-950 w-[22px] min-w-[22px] text-[9px] font-normal tabular-nums text-emerald-400/60">{n.ordine}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {nodi.slice(1).map((n, i) => (
                <tr key={n.nodo}>
                  <th scope="row" title={`${n.nome} · ${km1(n.kmNuovo)} km nuovi`} className="sticky left-0 z-10 bg-emerald-950 pr-1.5 text-left font-normal text-[10px] whitespace-nowrap text-emerald-300/80">
                    <span className="tabular-nums text-emerald-500/70 mr-1">{n.ordine}</span>
                    <span className="inline-block max-w-36 truncate align-bottom">{n.nome}</span>
                  </th>
                  {celle[i + 1]!.map((x, c) => {
                    if (!x) return <td key={c} className="p-0"><span className="block w-[22px] h-[22px] rounded-[3px] bg-emerald-950/40" /></td>;
                    const verso = versoDelCambio(x), on = scelta(x);
                    const titolo = `${x.nomeDa} → ${x.nomeA} · bigliettazione ${km1(x.kmUfficiale)} km, fascia ${x.fasciaUfficiale ?? "—"} · programma ${km1(x.kmNuovo)} km, fascia ${x.fasciaNuova ?? "—"} · ${ETICHETTE_ESITO[x.esito]}`;
                    return (
                      <td key={c} className="p-0">
                        <button type="button" onClick={() => onScegli(x.da, x.a)} title={titolo} aria-label={titolo} aria-pressed={on}
                          style={x.esito === "spenta" ? RIGHE_SPENTE : undefined}
                          className={`relative block w-[22px] h-[22px] rounded-[3px] text-[10px] leading-[22px] text-center tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${CASELLA_ESITO[x.esito]} ${on ? "ring-2 ring-white" : ""}`}>
                          {x.fasciaNuova ?? "·"}
                          {verso && <span aria-hidden className="absolute -top-px right-0.5 text-[8px] leading-none">{verso === "sale" ? "▴" : "▾"}</span>}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-emerald-300/80">
        {(Object.keys(CASELLA_ESITO) as Esito[]).map((e) => (
          <span key={e} className="flex items-center gap-1.5">
            <span className={`inline-block w-3.5 h-3.5 rounded-[3px] ${CASELLA_ESITO[e]}`} style={e === "spenta" ? RIGHE_SPENTE : undefined} />
            {ETICHETTE_ESITO[e]}
          </span>
        ))}
        <span>▴ ▾ la fascia sale o scende</span>
      </div>
    </div>
  );
}

/* ── La mappa ───────────────────────────────────────────────────────────── */

const MW = 600, MH = 380, MARGINE = 28;

function Mappa({ confronto, fermate, geo, errore, acceso, onScegli }: {
  confronto: Confronto; fermate: readonly FermataPercorso[]; geo: Geometria | null; errore: string | null;
  acceso: (p: RigaPunto) => boolean; onScegli: (ordine: number) => void;
}) {
  const dove = React.useMemo(() => (geo ? coordinateDeiPunti(confronto, geo.fermate) : new Map<number, PuntoGeo>()), [confronto, geo]);
  /* le fermate nel verso scelto, con la loro coordinata */
  const inFila = React.useMemo(() => {
    if (!geo) return [];
    const perId = new Map(geo.fermate.map((f) => [f.stopId, f]));
    return fermate.flatMap((f) => { const g = perId.get(f.stopId); return g ? [g] : []; });
  }, [geo, fermate]);
  const proietta = React.useMemo(() => (geo ? proiezione([...geo.forma, ...geo.fermate], MW, MH, MARGINE) : null), [geo]);

  const cornice = (contenuto: React.ReactNode) => (
    <div className="w-full xl:flex-1 min-w-0 space-y-2">
      <h4 className="text-[11px] font-semibold text-emerald-300/80">Il percorso del programma, coi punti tariffari sulle fermate</h4>
      {contenuto}
    </div>
  );
  if (errore) return cornice(<p className="text-[12px] text-amber-200">Mappa non disponibile: {errore}</p>);
  if (!geo) return cornice(<div className="h-40 flex items-center justify-center text-emerald-400/50"><Loader2 className="w-5 h-5 animate-spin" aria-label="Carico la mappa" /></div>);
  if (!proietta) return cornice(<p className="text-[12px] text-emerald-300/70">Questa fotografia del programma non ha le coordinate delle fermate: la mappa non si può disegnare.</p>);

  const punto = (g: PuntoGeo) => proietta(g);
  const linea = (geo.forma.length > 1 ? geo.forma : inFila).map((g) => punto(g).join(",")).join(" ");
  const senza = confronto.punti.filter((p) => !dove.has(p.ordine)).length;
  /*
   * il nome di un capolinea: sotto il punto se la linea parte verso l'alto, sopra
   * se parte verso il basso, centrato ma sempre dentro il disegno (6 unità per lettera)
   */
  const capolinea = (f: PuntoGeo & { nome: string }, verso: PuntoGeo | undefined, chiave: string) => {
    const [cx, cy] = punto(f);
    const vy = verso ? punto(verso)[1] : cy;
    const largo = Math.min(f.nome.length * 6, MW - 8);
    const x = Math.min(Math.max(cx, largo / 2 + 4), MW - largo / 2 - 4);
    const y = Math.min(Math.max(vy < cy ? cy + 22 : cy - 14, 12), MH - 6);
    return <text key={chiave} x={x} y={y} textAnchor="middle" className="fill-emerald-200/80 text-[11px]">{f.nome}</text>;
  };
  /* i punti accesi per ultimi, sopra gli altri (due punti possono stare sulla stessa fermata) */
  const inOrdine = [...confronto.punti].sort((x, y) => Number(acceso(x)) - Number(acceso(y)));

  return cornice(
    <>
      <div className="rounded-xl border border-emerald-900/40 bg-black/30 overflow-hidden">
        <svg viewBox={`0 0 ${MW} ${MH}`} className="block w-full" role="group" aria-label="Mappa del percorso del programma">
          <polyline points={linea} fill="none" className="stroke-emerald-500/40" strokeWidth={4} strokeLinejoin="round" strokeLinecap="round"
            strokeDasharray={geo.forma.length > 1 ? undefined : "6 5"} />
          {inFila.map((f, i) => {
            const [cx, cy] = punto(f);
            return <circle key={`${f.stopId}-${i}`} cx={cx} cy={cy} r={2} className="fill-emerald-300/50"><title>{f.nome}</title></circle>;
          })}
          {inFila.length > 0 && capolinea(inFila[0]!, inFila[1], "primo")}
          {inFila.length > 1 && capolinea(inFila[inFila.length - 1]!, inFila[inFila.length - 2], "ultimo")}
          {inOrdine.map((p) => {
            const g = dove.get(p.ordine);
            if (!g) return null;
            const [cx, cy] = punto(g), stato = statoDelPunto(p), on = acceso(p);
            return (
              <g key={p.ordine} role="button" tabIndex={0} aria-label={`Punto ${p.ordine}, ${p.nome ?? p.codice}: ${ETICHETTE_STATO_PUNTO[stato]}`} aria-pressed={on}
                onClick={() => onScegli(p.ordine)} onKeyDown={daTastiera(() => onScegli(p.ordine))} className="cursor-pointer focus:outline-none">
                <title>{`${p.ordine}. ${p.nome ?? p.codice} → ${p.fermata?.nome ?? ""} · ${conSegno(p.differenza)} km`}</title>
                <circle cx={cx} cy={cy} r={on ? 10 : 8} className={`${COLORE_PUNTO[stato].pieno} ${on ? "stroke-white" : "stroke-emerald-950"}`} strokeWidth={on ? 2.5 : 1.5} />
                <text x={cx} y={cy + 3.5} textAnchor="middle" className="fill-emerald-950 text-[9px] font-semibold tabular-nums pointer-events-none">{p.ordine}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="text-[10px] text-emerald-400/60">
        {geo.forma.length > 1 ? "Il tracciato del programma." : "Senza tracciato: le fermate unite in linea d'aria."}
        {senza === 1 && " 1 punto non è sulla mappa: non ha una fermata, o la sua fermata non ha le coordinate."}
        {senza > 1 && ` ${senza} punti non sono sulla mappa: non hanno una fermata, o la loro fermata non ha le coordinate.`}
      </p>
    </>,
  );
}

/* ── Il dettaglio di quello che si è toccato ────────────────────────────── */

function DettaglioPunto({ p }: { p: RigaPunto }) {
  const stato = statoDelPunto(p);
  return (
    <p className="text-emerald-100">
      <span className="font-semibold">{p.ordine}. {p.nome ?? p.codice}</span>
      <span className="text-emerald-300/80"> · nella bigliettazione a {km1(p.kmUfficiale)} km</span>
      {p.fermata
        ? <span className="text-emerald-300/80"> · fermata {p.fermata.nome} <span className="font-mono text-[10px]">({p.fermata.stopId})</span> a {km1(p.kmNuovo)} km nel programma, <span className={stato === "vicino" ? "" : "text-amber-300"}>{conSegno(p.differenza)} km</span></span>
        : <span className="text-amber-300"> · senza fermata</span>}
      {p.fuoriOrdine && <span className="text-rose-300"> · la fermata viene prima di quella del punto precedente</span>}
    </p>
  );
}

function DettaglioCoppia({ x }: { x: RigaCoppia }) {
  const colore = x.esito === "uguale" ? "text-emerald-300" : x.esito === "cambia" ? "text-amber-300" : x.esito === "spenta" ? "text-sky-300" : "text-rose-300";
  return (
    <p className="text-emerald-100">
      <span className="font-semibold">{x.nomeDa} → {x.nomeA}</span>
      <span className="text-emerald-300/80"> · bigliettazione {km1(x.kmUfficiale)} km, fascia {x.fasciaUfficiale ?? "—"} · programma {km1(x.kmNuovo)} km, fascia {x.fasciaNuova ?? "—"}</span>
      <span className={`ml-1.5 ${colore}`}>· {ETICHETTE_ESITO[x.esito]}</span>
      {x.forzata && <span className="ml-1.5 text-violet-300">· scritta a mano</span>}
    </p>
  );
}
