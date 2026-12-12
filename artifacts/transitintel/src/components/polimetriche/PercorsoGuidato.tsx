/**
 * Il confronto con la bigliettazione passo per passo (tappa 7.48), in testa
 * alla pagina della polimetrica della bigliettazione: cinque passi in fila,
 * ognuno col suo stato, i suoi numeri e il pulsante per farlo. Il passo su
 * cui lavorare adesso è in evidenza. Gli stati li calcola
 * lib/polimetrica-percorso.ts dai dati della pagina; qui solo la figura.
 */
import React from "react";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { fattiSuTotale, passoDiAdesso, type IdPasso, type Passo, type StatoPasso } from "@/lib/polimetrica-percorso";

export interface AzionePasso { etichetta: string; onClick: () => void; principale?: boolean; disabilitata?: boolean }

const CHIAVE_CHIUSA = "cerbero.polimetrica.guida.chiusa";

/* chiusa o aperta resta com'era la volta prima, su questo browser; senza memoria del browser resta aperta */
function leggiChiusa(): boolean {
  try { return window.localStorage.getItem(CHIAVE_CHIUSA) === "1"; } catch { return false; }
}
function salvaChiusa(v: boolean) {
  try { window.localStorage.setItem(CHIAVE_CHIUSA, v ? "1" : "0"); } catch { /* senza memoria del browser non si ricorda */ }
}

const ETICHETTA_STATO: Record<StatoPasso, string> = {
  fatto: "fatto", daFare: "da fare", bloccato: "dopo", facoltativo: "facoltativo", pronto: "pronto",
};

export function PercorsoGuidato({ passi, azioni }: {
  passi: readonly Passo[];
  azioni: Partial<Record<IdPasso, AzionePasso[]>>;
}) {
  const [chiusa, setChiusa] = React.useState(leggiChiusa);
  const adesso = passoDiAdesso(passi);
  const { fatti, totale } = fattiSuTotale(passi);
  const passoAdesso = passi.find((p) => p.id === adesso);
  const cambia = () => setChiusa((v) => { salvaChiusa(!v); return !v; });

  return (
    <section aria-labelledby="guida-confronto-titolo" className="rounded-xl border border-emerald-800/50 bg-emerald-950/40 p-3 space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <h3 id="guida-confronto-titolo" className="text-[13px] font-semibold text-emerald-100">Il confronto passo per passo</h3>
        <div className="flex items-center gap-2 text-[11px] text-emerald-300/80">
          <span className="tabular-nums">{fatti} di {totale} passi</span>
          <span aria-hidden className="w-28 h-1.5 rounded-full bg-emerald-900/70 overflow-hidden">
            <span className="block h-full rounded-full bg-emerald-400 transition-[width]" style={{ width: `${totale ? (fatti / totale) * 100 : 0}%` }} />
          </span>
        </div>
        {chiusa && passoAdesso && (
          <span className="text-[11px] text-emerald-200">Adesso: <span className="font-semibold">{passoAdesso.titolo}</span></span>
        )}
        <button type="button" onClick={cambia} aria-expanded={!chiusa} aria-controls="guida-confronto-passi"
          className="ml-auto text-[11px] px-2 py-1 rounded-lg border border-emerald-700/50 text-emerald-300/80 hover:bg-emerald-500/10 flex items-center gap-1">
          {chiusa ? <><ChevronDown className="w-3 h-3" /> Mostra i passi</> : <><ChevronUp className="w-3 h-3" /> Nascondi</>}
        </button>
      </div>

      {!chiusa && (
        <ol id="guida-confronto-passi" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
          {passi.map((p, i) => {
            const qui = p.id === adesso;
            const bordo = qui ? "border-emerald-400/70 bg-emerald-500/10 ring-1 ring-emerald-400/30"
              : p.stato === "facoltativo" ? "border-dashed border-emerald-700/60 bg-emerald-950/30"
                : "border-emerald-800/50 bg-emerald-950/30";
            return (
              <li key={p.id} aria-current={qui ? "step" : undefined}
                className={`rounded-lg border p-2.5 flex flex-col gap-1.5 ${bordo} ${p.stato === "bloccato" ? "opacity-60" : ""}`}>
                <div className="flex items-center gap-2">
                  <span aria-hidden className={`shrink-0 w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-semibold tabular-nums ${
                    p.stato === "fatto" ? "bg-emerald-500 text-emerald-950" : qui ? "bg-emerald-300 text-emerald-950" : "border border-emerald-600/60 text-emerald-300"}`}>
                    {p.stato === "fatto" ? <Check className="w-3 h-3" /> : i + 1}
                  </span>
                  <span className="text-[12px] font-semibold text-emerald-50 leading-tight">{p.titolo}</span>
                  <span className={`ml-auto shrink-0 text-[10px] px-1.5 py-px rounded-full border ${
                    qui ? "border-emerald-300/60 text-emerald-100" : p.stato === "fatto" ? "border-emerald-600/50 text-emerald-300" : "border-emerald-800/60 text-emerald-400/70"}`}>
                    {qui ? "adesso" : ETICHETTA_STATO[p.stato]}
                  </span>
                </div>
                <p className="text-[11px] text-emerald-400/70">{p.spiegazione}</p>
                <p className="text-[11px] text-emerald-100">{p.testo}</p>
                {p.avanzamento && p.avanzamento.totale > 0 && (
                  <div className="flex items-center gap-2" aria-label={`${p.avanzamento.fatti} su ${p.avanzamento.totale}`}>
                    <span aria-hidden className="flex-1 h-1 rounded-full bg-emerald-900/70 overflow-hidden">
                      <span className="block h-full rounded-full bg-emerald-400" style={{ width: `${Math.min(100, (p.avanzamento.fatti / p.avanzamento.totale) * 100)}%` }} />
                    </span>
                    <span className="text-[10px] tabular-nums text-emerald-300/80">{p.avanzamento.fatti}/{p.avanzamento.totale}</span>
                  </div>
                )}
                {p.avviso && <p className="text-[11px] text-amber-200">{p.avviso}</p>}
                {p.stato !== "bloccato" && (azioni[p.id]?.length ?? 0) > 0 && (
                  <div className="mt-auto pt-1 flex flex-wrap gap-1.5">
                    {azioni[p.id]!.map((a) => (
                      <button key={a.etichetta} type="button" onClick={a.onClick} disabled={a.disabilitata}
                        className={`text-[11px] px-2.5 py-1 rounded-lg disabled:opacity-40 ${a.principale && qui
                          ? "bg-emerald-500 text-emerald-950 font-semibold hover:bg-emerald-400"
                          : "border border-emerald-700/50 text-emerald-200 hover:bg-emerald-500/10"}`}>
                        {a.etichetta}
                      </button>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
