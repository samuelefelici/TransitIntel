/**
 * Un percorso della bigliettazione accanto al percorso dell'azienda (tappa
 * 7.50): a sinistra i punti tariffari coi km della bigliettazione, a destra
 * le fermate coi km del programma, e una linea da ogni punto alla sua
 * fermata. Si clicca un punto, poi la fermata dove sta: è lo stesso
 * abbinamento della tabella dei punti, fatto guardando i due percorsi.
 *
 * Dove va ogni riga: lib/polimetrica-affianca.ts.
 */
import React from "react";
import { X } from "lucide-react";
import type { Confronto, FermataPercorso } from "@/lib/polimetrica-confronto";
import { ETICHETTE_STATO_PUNTO, type StatoPunto } from "@/lib/polimetrica-confronto-grafico";
import { affianca, ALTEZZA_RIGA, testoDegliAbbinati } from "@/lib/polimetrica-affianca";

const LARGHEZZA_LEGAMI = 96;
const km1 = (n: number) => n.toLocaleString("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 2 });

const TRATTO: Record<StatoPunto, string> = {
  vicino: "stroke-emerald-400/80",
  lontano: "stroke-amber-400",
  fuoriOrdine: "stroke-rose-400",
  senzaFermata: "stroke-transparent",
};
const PALLINO: Record<StatoPunto, string> = {
  vicino: "bg-emerald-400",
  lontano: "bg-amber-400",
  fuoriOrdine: "bg-rose-400",
  senzaFermata: "border border-emerald-500/60",
};

export function AffiancaPercorsi({ confronto, fermate, titoloSinistra, titoloDestra, onScegli }: {
  confronto: Confronto;
  /** le fermate del percorso dell'azienda, nel verso scelto */
  fermate: readonly FermataPercorso[];
  titoloSinistra: string;
  titoloDestra: string;
  /** mette il punto sulla fermata (null: il punto resta senza fermata) */
  onScegli: (ordine: number, stopId: string | null) => void;
}) {
  const a = React.useMemo(() => affianca(confronto.punti, fermate), [confronto, fermate]);
  const [scelto, setScelto] = React.useState<number | null>(null);
  const puntoScelto = scelto == null ? null : a.punti.find((p) => p.ordine === scelto) ?? null;
  React.useEffect(() => { if (scelto != null && !a.punti.some((p) => p.ordine === scelto)) setScelto(null); }, [a, scelto]);

  const h = ALTEZZA_RIGA;
  const metti = (stopId: string | null) => {
    if (scelto == null) return;
    onScegli(scelto, stopId);
    /* passa al punto dopo: di solito si abbinano in fila */
    const i = a.punti.findIndex((p) => p.ordine === scelto);
    setScelto(a.punti[i + 1]?.ordine ?? null);
  };

  return (
    <section className="rounded-xl border border-emerald-900/40 bg-emerald-950/30 p-3 space-y-2"
      onKeyDown={(e) => { if (e.key === "Escape") setScelto(null); }}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="text-[12px] font-semibold text-emerald-200">I due percorsi affiancati</h3>
        <p className="text-[11px] text-emerald-300/70">{testoDegliAbbinati(a)}</p>
        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-emerald-300/70">
          {(["vicino", "lontano", "fuoriOrdine", "senzaFermata"] as const).map((s) => (
            <span key={s} className="flex items-center gap-1"><span className={`w-2 h-2 rounded-full ${PALLINO[s]}`} />{ETICHETTE_STATO_PUNTO[s]}</span>
          ))}
        </div>
      </div>

      <div aria-live="polite" className="min-h-7 flex flex-wrap items-center gap-2 text-[11px]">
        {puntoScelto ? (
          <>
            <span className="text-sky-100">
              Punto {puntoScelto.ordine} «{puntoScelto.nome}»: clicca la fermata del tuo percorso dove sta.
            </span>
            <button type="button" onClick={() => metti(null)}
              className="px-2 py-0.5 rounded-md border border-amber-500/40 text-amber-200 hover:bg-amber-500/10">
              Senza fermata
            </button>
            <button type="button" onClick={() => setScelto(null)} aria-label="Annulla la scelta del punto"
              className="p-1 rounded-md text-emerald-300/70 hover:bg-emerald-500/10"><X className="w-3 h-3" /></button>
          </>
        ) : (
          <span className="text-emerald-300/60">Clicca un punto della bigliettazione, poi la fermata del tuo percorso dove sta. Le modifiche si salvano con «Salva l'abbinamento».</span>
        )}
      </div>

      <div className="grid text-[10px] uppercase tracking-wider text-emerald-400/60" style={{ gridTemplateColumns: `minmax(0,1fr) ${LARGHEZZA_LEGAMI}px minmax(0,1fr)` }}>
        <span className="truncate">{titoloSinistra}</span>
        <span />
        <span className="truncate">{titoloDestra}</span>
      </div>

      <div className="max-h-[560px] overflow-y-auto rounded-lg border border-emerald-900/40 bg-emerald-950/40">
        <div className="grid" style={{ gridTemplateColumns: `minmax(0,1fr) ${LARGHEZZA_LEGAMI}px minmax(0,1fr)`, height: a.altezza }}>
          {/* i punti della bigliettazione */}
          <div className="relative" role="group" aria-label={titoloSinistra}>
            {a.punti.map((p) => {
              const attivo = p.ordine === scelto;
              return (
                <button key={p.ordine} type="button" onClick={() => setScelto(attivo ? null : p.ordine)}
                  aria-pressed={attivo}
                  title={`${p.nome} (${p.codice}) · km ${km1(p.km)} · ${ETICHETTE_STATO_PUNTO[p.stato]}`}
                  style={{ top: p.y, height: h }}
                  className={`absolute inset-x-0 flex items-center gap-2 px-2 text-left text-[11px] transition-colors ${attivo ? "bg-sky-500/20 text-sky-50" : "text-emerald-100 hover:bg-emerald-500/10"}`}>
                  <span className="w-5 shrink-0 text-right tabular-nums text-emerald-400/60">{p.ordine}</span>
                  <span className={`w-2 h-2 shrink-0 rounded-full ${PALLINO[p.stato]}`} />
                  <span className="truncate flex-1">{p.nome}</span>
                  <span className="shrink-0 tabular-nums text-emerald-300/70">{km1(p.km)}</span>
                </button>
              );
            })}
          </div>

          {/* le linee */}
          <svg width={LARGHEZZA_LEGAMI} height={a.altezza} aria-hidden="true" className="block">
            {a.legami.map((l) => (
              <line key={l.ordine} x1={0} y1={l.y1} x2={LARGHEZZA_LEGAMI} y2={l.y2}
                strokeWidth={l.ordine === scelto ? 3 : 1.5} strokeDasharray={l.stato === "fuoriOrdine" ? "4 3" : undefined}
                className={l.ordine === scelto ? "stroke-sky-300" : TRATTO[l.stato]} />
            ))}
          </svg>

          {/* le fermate del percorso dell'azienda */}
          <div className="relative" role="group" aria-label={titoloDestra}>
            {a.fermate.map((f) => {
              const qui = scelto != null && puntoScelto?.indice === f.indice;
              return (
                <button key={`${f.stopId}-${f.indice}`} type="button"
                  onClick={() => (scelto != null ? metti(f.stopId) : f.ordini[0] != null && setScelto(f.ordini[0]))}
                  title={scelto != null ? `Metti il punto ${scelto} su ${f.nome}` : `${f.nome} (${f.stopId}) · km ${km1(f.km)}`}
                  style={{ top: f.y, height: h }}
                  className={`absolute inset-x-0 flex items-center gap-2 px-2 text-left text-[11px] transition-colors ${qui ? "bg-sky-500/20 text-sky-50" : scelto != null ? "text-emerald-100 hover:bg-sky-500/15 cursor-copy" : "text-emerald-100 hover:bg-emerald-500/10"}`}>
                  <span className="w-12 shrink-0 text-right tabular-nums text-emerald-300/70">{km1(f.km)}</span>
                  <span className="truncate flex-1">{f.nome}</span>
                  {f.ordini.map((o) => (
                    <span key={o} className="shrink-0 text-[10px] px-1 rounded bg-emerald-500/15 text-emerald-200 tabular-nums">{o}</span>
                  ))}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
