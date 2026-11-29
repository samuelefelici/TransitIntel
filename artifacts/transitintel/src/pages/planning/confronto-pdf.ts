/**
 * Il Confronto Scenari come documento da stampare o salvare in PDF: le stesse
 * righe della pagina (confronto-righe.ts), con la coppa accanto a chi vince
 * ogni riga, la colonna «Vince», le differenze dal piano A, gli avvisi e la
 * nota sui costi. Documento autonomo: lo stampa lib/stampa-documento.ts.
 */
import {
  LETTERE, chiVince, vincitori, avvisiDelConfronto, NOTA_COSTI,
  type Gruppo, type Piano, type Riga,
} from "./confronto-righe";

const esc = (s: unknown) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const COPPA = "🏆";

function riga(r: Riga): string {
  const w = new Set(vincitori(r));
  const unico = w.size === 1;
  const rif = r.valori[0];
  const celle = r.valori.map((v, i) => {
    const delta = i > 0 && v != null && rif != null ? v - rif : null;
    const vince = unico && w.has(i);
    const pari = !unico && w.has(i);
    return `<td class="num${vince ? " vince" : ""}${pari ? " pari" : ""}">`
      + `${vince ? `<span class="coppa">${COPPA}</span> ` : ""}${v == null ? "–" : esc(r.fmt(v))}`
      + (delta != null && delta !== 0 ? `<span class="d">${delta > 0 ? "+" : "−"}${esc(r.fmt(Math.abs(delta)).replace(/^−/, ""))} su A</span>` : "")
      + `</td>`;
  }).join("");
  const chi = chiVince(r);
  return `<tr><td>${esc(r.label)}${r.hint ? `<span class="h">${esc(r.hint)}</span>` : ""}</td>${celle}`
    + `<td class="chi${chi.unico ? " vince" : ""}">${chi.unico ? `${COPPA} ` : ""}${esc(chi.testo)}</td></tr>`;
}

export function confrontoHtml(piani: Piano[], gruppi: Gruppo[], verdetto: { per: Record<string, number[]>; tot: number[]; vincitore: number | null }, generatoIl = new Date()): string {
  const quando = generatoIl.toLocaleString("it-IT", { dateStyle: "long", timeStyle: "short" });
  const testa = `<tr><th>Indicatore</th>${piani.map((p, i) => `<th class="num" title="${esc(p.nome)}">${LETTERE[i]}</th>`).join("")}<th class="chi">Vince</th></tr>`;
  const legenda = piani.map((p, i) => `<tr${verdetto.vincitore === i ? ' class="vince"' : ""}>`
    + `<td class="lettera">${LETTERE[i]}${verdetto.vincitore === i ? ` ${COPPA}` : ""}</td>`
    + `<td><b>${esc(p.nome)}</b><span class="h">${esc(p.progetto.name)} · ${esc(p.turniMacchina.name)}${p.turniGuida ? "" : " · solo turni macchina"}</span></td>`
    + `<td class="num">${verdetto.tot[i] ?? 0}</td></tr>`).join("");
  const avvisi = avvisiDelConfronto(piani).map((a) => `<p class="avviso">${esc(a)}</p>`).join("");
  const corpo = gruppi.map((g) => {
    const v = verdetto.per[g.chiave] ?? [];
    return `<h2>${esc(g.titolo)}<span class="conta">${piani.map((_, i) => `${LETTERE[i]} ${v[i] ?? 0}`).join(" · ")}</span></h2>`
      + g.sezioni.map((s) => `<h3>${esc(s.titolo)}</h3><table>${testa}${s.righe.map(riga).join("")}</table>`).join("")
      + (g.chiave === "turni" ? `<p class="nota">${esc(NOTA_COSTI)}</p>` : "");
  }).join("");
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Confronto Scenari</title><style>
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: #1f1f1f; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
.pagina { max-width: 1000px; margin: 0 auto; padding: 28px 32px 48px; }
h1 { font-size: 24px; margin: 0 0 4px; }
.meta { color: #6b6b6b; font-size: 12px; margin: 0 0 18px; }
h2 { font-size: 17px; margin: 28px 0 8px; padding-top: 10px; border-top: 1px solid #ddd; display: flex; align-items: baseline; gap: 12px; }
h2 .conta { margin-left: auto; font-size: 12px; font-weight: 400; color: #6b6b6b; }
h3 { font-size: 14px; margin: 18px 0 6px; color: #444; }
table { width: 100%; border-collapse: collapse; margin: 4px 0 10px; font-size: 12.5px; break-inside: auto; }
tr { break-inside: avoid; page-break-inside: avoid; }
th, td { padding: 5px 8px; border-bottom: 1px solid #e6e4df; text-align: left; vertical-align: top; }
th { background: #f3f2ee; color: #555; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.vince { color: #0b6b2e; font-weight: 700; }
td.pari { color: #0b6b2e; }
td.chi, th.chi { text-align: center; white-space: nowrap; width: 72px; }
.h { display: block; font-size: 10.5px; color: #777; font-weight: 400; }
.d { display: block; font-size: 10px; color: #777; font-weight: 400; }
.coppa { font-size: 12px; }
.legenda td.lettera { width: 46px; font-weight: 700; }
.legenda tr.vince td { background: #edf7f0; }
.avviso { border: 1px solid #e0b35a; background: #fff8e6; padding: 8px 12px; border-radius: 6px; margin: 8px 0; font-size: 12.5px; }
.nota { color: #555; font-size: 11.5px; margin: 6px 0 0; }
.piede { color: #888; font-size: 11px; margin-top: 26px; }
@media print { @page { size: A4 portrait; margin: 14mm 12mm 16mm; } .pagina { padding: 0; max-width: none; } h2 { break-after: avoid; } h3 { break-after: avoid; } }
</style></head><body><div class="pagina">
<h1>Confronto Scenari</h1>
<p class="meta">${piani.length} piani a confronto · il piano A fa da riferimento per le differenze · ${esc(quando)}</p>
<table class="legenda"><tr><th>Piano</th><th>Turni</th><th class="num">Indicatori vinti</th></tr>${legenda}</table>
${avvisi}
${corpo}
<p class="nota">${COPPA} accanto al valore del piano che vince la riga e, nell'ultima colonna, chi vince; «A = B» se sono pari, «—» se l'indicatore è solo informativo. La pianificazione di ogni piano viene dalle corse che i suoi turni coprono.</p>
<p class="piede">Documento generato da Cerbero · Confronto Scenari</p>
</div></body></html>`;
}
