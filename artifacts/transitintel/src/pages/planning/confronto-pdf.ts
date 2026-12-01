/**
 * Il Confronto Scenari come documento da stampare o salvare in PDF.
 *
 * Prima pagina: la classifica (medagliere, confronto-righe.ts), i piani in
 * sintesi con i numeri principali e gli avvisi. Dalla seconda: le stesse
 * righe della pagina, con la coppa accanto a chi vince ogni riga, la colonna
 * «Vince», le differenze dal piano A e la nota sui costi. Documento autonomo:
 * lo stampa lib/stampa-documento.ts. Ogni testo che viene dai dati passa da
 * esc().
 */
import {
  LETTERE, chiVince, vincitori, avvisiDelConfronto, classificaDelConfronto, regolaDellaClassifica, NOTA_COSTI,
  eur, eur2, nf, nf1,
  type Classifica, type Gruppo, type Piano, type Riga,
} from "./confronto-righe";

const esc = (s: unknown) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const COPPA = "🏆";
const MEDAGLIE = ["🥇", "🥈", "🥉"];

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

/** Il podio: un piano per riga, dal primo. */
function podio(piani: Piano[], c: Classifica): string {
  const o = (x: number | null | undefined, f: (v: number) => string) => (x == null ? "–" : esc(f(x)));
  return c.posti.map((p) => {
    const piano = piani[p.piano]!;
    const m = piano.metriche;
    const dato = (etichetta: string, valore: string) => `<div class="dato"><span>${etichetta}</span><b>${valore}</b></div>`;
    return `<div class="posto p${Math.min(p.posizione, 4)}">`
      + `<div class="numero">${p.posizione}°</div>`
      + `<div class="chi-e"><div class="nome"><span class="lettera">${LETTERE[p.piano]}</span> ${esc(piano.nome)}</div>`
      + `<div class="h">${esc(piano.progetto.name)} · ${esc(piano.turniMacchina.name)}${piano.turniGuida ? "" : " · solo turni macchina"}</div>`
      + `<div class="h">${nf(m.corse)} corse · ${nf(m.vetture)} vetture · ${nf(m.persone ?? m.turni)} persone</div></div>`
      + `<div class="medaglie"><span title="ori">${MEDAGLIE[0]} ${p.ori}</span><span title="argenti">${MEDAGLIE[1]} ${p.argenti}</span>`
      + `<span title="bronzi">${MEDAGLIE[2]} ${p.bronzi}</span></div>`
      + `<div class="dati">${dato("Costo per km", o(m.costoPerKm, eur2))}${dato("Margine per km", o(m.marginePerKm, eur2))}`
      + `${dato("Km per persona", o(m.kmPerPersona, nf1))}${dato("Carico medio", o(m.caricoMedio, nf1))}</div>`
      + `</div>`;
  }).join("");
}

/** I numeri principali di ogni piano, uno sotto l'altro. */
function sintesi(piani: Piano[]): string {
  const voci: [string, (p: Piano) => number | null | undefined, (v: number) => string][] = [
    ["Corse coperte", (p) => p.metriche.corse, nf],
    ["Vetture", (p) => p.metriche.vetture, nf],
    ["Persone in servizio", (p) => p.metriche.persone ?? p.metriche.turni, nf],
    ["Ore di servizio", (p) => p.metriche.oreServizio, nf1],
    ["Km in linea", (p) => p.metriche.kmLinea || null, nf1],
    ["Km a vuoto", (p) => p.metriche.kmVuoto, nf1],
    ["Ore di lavoro", (p) => p.metriche.oreLavoro, nf1],
    ["Cambi in linea", (p) => p.metriche.cambi, nf],
    ["Costo giornaliero", (p) => p.metriche.costoTotale, eur],
    ["Incasso giornaliero", (p) => p.metriche.incasso, eur],
    ["Margine giornaliero", (p) => p.metriche.margine, eur],
  ];
  const testa = `<colgroup><col class="c-sint">${piani.map(() => "<col>").join("")}</colgroup>`
    + `<thead><tr><th></th>${piani.map((p, i) => `<th class="num">${LETTERE[i]}<span class="h">${esc(p.nome)}</span></th>`).join("")}</tr></thead>`;
  const righe = voci.map(([etichetta, f, fmt]) => `<tr><td>${etichetta}</td>${piani.map((p) => {
    const v = f(p);
    return `<td class="num">${v == null ? "–" : esc(fmt(v))}</td>`;
  }).join("")}</tr>`).join("");
  return `<table class="sintesi fissa">${testa}<tbody>${righe}</tbody></table>`;
}

export function confrontoHtml(
  piani: Piano[], gruppi: Gruppo[],
  verdetto: { per: Record<string, number[]>; tot: number[]; vincitore: number | null },
  opzioni: { classifica?: Classifica; generatoIl?: Date } = {},
): string {
  const classifica = opzioni.classifica ?? classificaDelConfronto(gruppi, piani);
  const quando = (opzioni.generatoIl ?? new Date()).toLocaleString("it-IT", { dateStyle: "long", timeStyle: "short" });
  // colonne fisse: le stesse larghezze in ogni tabella, i valori di un piano uno sotto l'altro
  const colonne = `<colgroup><col class="c-ind">${piani.map(() => `<col class="c-piano">`).join("")}<col class="c-chi"></colgroup>`;
  const testa = `<thead><tr><th>Indicatore</th>${piani.map((p, i) => `<th class="num" title="${esc(p.nome)}">${LETTERE[i]}</th>`).join("")}<th class="chi">Vince</th></tr></thead>`;
  const avvisi = avvisiDelConfronto(piani).map((a) => `<p class="avviso">${esc(a)}</p>`).join("");
  const corpo = gruppi.map((g, k) => {
    const v = verdetto.per[g.chiave] ?? [];
    // ogni sezione (titolo + tabella) resta su una pagina: niente intestazioni rimaste in fondo da sole
    return `<h2>${esc(g.titolo)}<span class="conta">righe vinte · ${piani.map((_, i) => `${LETTERE[i]} ${v[i] ?? 0}`).join(" · ")}</span></h2>`
      + g.sezioni.map((s) => `<section class="blocco"><h3>${esc(s.titolo)}</h3><table class="fissa">${colonne}${testa}<tbody>${s.righe.map(riga).join("")}</tbody></table></section>`).join("")
      + (g.chiave === "turni" ? `<p class="nota">${esc(NOTA_COSTI)}</p>` : "");
  }).join("");
  const primo = classifica.vincitore != null ? piani[classifica.vincitore] : null;
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Confronto Scenari</title><style>
:root { color-scheme: light; --oro: #e9b949; --argento: #c3c7cc; --bronzo: #d89a6a; --verde: #0b6b2e; --linea: #e6e4df; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: #1f1f1f; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
.pagina { max-width: 1000px; margin: 0 auto; padding: 28px 32px 48px; }
.testata { display: flex; align-items: flex-end; gap: 16px; padding-bottom: 12px; border-bottom: 3px solid #1f1f1f; margin-bottom: 18px; }
.testata .marchio { font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: #6b6b6b; }
h1 { font-size: 26px; margin: 2px 0 0; }
.testata .meta { margin-left: auto; text-align: right; color: #6b6b6b; font-size: 12px; }
.esito { font-size: 15px; margin: 0 0 12px; }
.esito b { color: var(--verde); }
h2 { font-size: 17px; margin: 26px 0 8px; padding-top: 10px; border-top: 1px solid #ddd; display: flex; align-items: baseline; gap: 12px; }
h2 .conta { margin-left: auto; font-size: 11.5px; font-weight: 400; color: #6b6b6b; }
h2.primo { border-top: 0; padding-top: 0; margin-top: 8px; }
h3 { font-size: 14px; margin: 18px 0 6px; color: #444; }
.posto { display: grid; grid-template-columns: 54px minmax(0, 1fr) auto; grid-template-areas: "n chi med" "n dati dati"; gap: 4px 16px;
  align-items: center; border: 1px solid var(--linea); border-radius: 10px; padding: 12px 16px; margin: 0 0 10px; break-inside: avoid; }
.posto .numero { grid-area: n; width: 46px; height: 46px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  font-size: 18px; font-weight: 800; background: #eee; }
.posto.p1 { border-color: var(--oro); background: #fffaf0; }
.posto.p1 .numero { background: var(--oro); }
.posto.p2 .numero { background: var(--argento); }
.posto.p3 .numero { background: var(--bronzo); }
.posto .chi-e { grid-area: chi; min-width: 0; }
.posto .nome { font-size: 15px; font-weight: 700; }
.posto .lettera { display: inline-block; min-width: 22px; text-align: center; font-size: 11px; padding: 1px 5px; border-radius: 4px; background: #1f1f1f; color: #fff; vertical-align: 2px; }
.posto .medaglie { grid-area: med; display: flex; gap: 14px; font-size: 16px; font-weight: 700; white-space: nowrap; }
.posto .dati { grid-area: dati; display: flex; flex-wrap: wrap; gap: 6px 22px; padding-top: 6px; border-top: 1px dashed var(--linea); }
.posto .dato span { display: block; font-size: 10px; text-transform: uppercase; letter-spacing: .05em; color: #777; }
.posto .dato b { font-variant-numeric: tabular-nums; font-size: 13.5px; }
.regola { color: #555; font-size: 11.5px; margin: 4px 0 0; }
table { width: 100%; border-collapse: collapse; margin: 4px 0 10px; font-size: 12.5px; break-inside: auto; }
table.fissa { table-layout: fixed; }
col.c-ind { width: 40%; }
col.c-chi { width: 76px; }
col.c-sint { width: 30%; }
td { overflow-wrap: anywhere; }
.blocco { break-inside: avoid; page-break-inside: avoid; }
tr { break-inside: avoid; page-break-inside: avoid; }
th, td { padding: 5px 8px; border-bottom: 1px solid var(--linea); text-align: left; vertical-align: top; }
th { background: #f3f2ee; color: #555; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
table.sintesi th.num .h { text-transform: none; letter-spacing: 0; font-weight: 400; white-space: normal; max-width: 180px; margin-left: auto; }
td.vince { color: var(--verde); font-weight: 700; }
td.pari { color: var(--verde); }
td.chi, th.chi { text-align: center; white-space: nowrap; width: 72px; }
.h { display: block; font-size: 10.5px; color: #777; font-weight: 400; }
.d { display: block; font-size: 10px; color: #777; font-weight: 400; }
.coppa { font-size: 12px; }
.avviso { border: 1px solid #e0b35a; background: #fff8e6; padding: 8px 12px; border-radius: 6px; margin: 8px 0; font-size: 12px; }
.nota { color: #555; font-size: 11.5px; margin: 6px 0 0; }
.piede { color: #888; font-size: 11px; margin-top: 26px; }
@media print {
  @page { size: A4 portrait; margin: 14mm 12mm 16mm; }
  .pagina { padding: 0; max-width: none; }
  h2, h3 { break-after: avoid; }
}
</style></head><body><div class="pagina">
<div class="testata"><div><div class="marchio">Cerbero · Planning</div><h1>Confronto Scenari</h1></div>
<div class="meta">${piani.length} piani a confronto<br>${esc(quando)}</div></div>
${primo ? `<p class="esito">Primo in classifica: <b>${LETTERE[classifica.vincitore!]} · ${esc(primo.nome)}</b></p>` : `<p class="esito">Primo posto a pari merito.</p>`}
<h2 class="primo">Classifica<span class="conta">medagliere su ${classifica.righeContate} indicatori</span></h2>
${podio(piani, classifica)}
<p class="regola">${esc(regolaDellaClassifica(classifica))}</p>
<section class="blocco"><h2>I piani in sintesi<span class="conta">il piano A fa da riferimento per le differenze</span></h2>
${sintesi(piani)}
${avvisi}</section>
${corpo}
<p class="nota">${COPPA} accanto al valore del piano che vince la riga e, nell'ultima colonna, chi vince; «A = B» se sono pari, «—» se l'indicatore è solo informativo. La pianificazione di ogni piano viene dalle corse che i suoi turni coprono.</p>
<p class="piede">Documento generato da Cerbero · Confronto Scenari · ${esc(quando)}</p>
</div></body></html>`;
}
