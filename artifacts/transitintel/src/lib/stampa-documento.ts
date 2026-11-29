/**
 * Stampare (o salvare in PDF) un documento HTML autonomo — la relazione di
 * processo, il confronto dei programmi — nel modo che regge in ogni browser:
 * in una FINESTRA SUA, non dal riquadro dentro la pagina.
 *
 * Stampare un <iframe srcdoc> con contentWindow.print() dava pagine bianche
 * (a seconda del browser stampava il riquadro vuoto, o la pagina di Cerbero
 * intorno). Gli altri export di Cerbero (fogli turno, report di linea,
 * percorrenze) aprono già una finestra e stampano lì: qui si fa lo stesso.
 *
 * Nella finestra: il documento com'è, una barra «Stampa / Salva PDF» che in
 * stampa non c'è, i colori di sfondo stampati come a schermo (mappe, tabelle),
 * e la stampa che parte da sola quando immagini e caratteri sono caricati.
 */

const SEGNO = "data-cerbero-stampa";

const BARRA = `<div ${SEGNO} class="cerbero-stampa" style="position:sticky;top:0;z-index:9999;display:flex;gap:8px;align-items:center;justify-content:flex-end;padding:8px 14px;background:#f3f2ee;border-bottom:1px solid #d9d7d0;font:13px system-ui,sans-serif">`
  + `<span style="margin-right:auto;color:#555">Nella finestra di stampa scegli «Salva come PDF».</span>`
  + `<button type="button" onclick="window.print()" style="font:inherit;padding:5px 12px;border:1px solid #888;border-radius:6px;background:#fff;cursor:pointer">Stampa / Salva PDF</button>`
  + `</div>`;

const STILE = `<style ${SEGNO}>`
  + `@media print{.cerbero-stampa{display:none!important}}`
  + `*{-webkit-print-color-adjust:exact;print-color-adjust:exact}`
  + `</style>`;

const AVVIO = (automatica: boolean) => `<script ${SEGNO}>`
  + (automatica
    ? `window.addEventListener("load",function(){var f=document.fonts&&document.fonts.ready?document.fonts.ready:Promise.resolve();`
      + `f.then(function(){setTimeout(function(){window.print();},400);});});`
    : "")
  + `</script>`;

/**
 * Il documento pronto per la sua finestra di stampa. Idempotente: un documento
 * già preparato non riceve una seconda barra.
 */
export function documentoPerLaStampa(html: string, opzioni: { automatica?: boolean } = {}): string {
  if (html.includes(SEGNO)) return html;
  const automatica = opzioni.automatica !== false;
  const inTesta = STILE;
  const inCorpo = BARRA;
  const inCoda = AVVIO(automatica);
  let out = html;
  // la barra subito dopo <body ...> (o in cima, se manca)
  out = /<body[^>]*>/i.test(out) ? out.replace(/<body[^>]*>/i, (m) => `${m}${inCorpo}`) : inCorpo + out;
  // lo stile in <head> (o prima di tutto, se manca)
  out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, () => `${inTesta}</head>`) : inTesta + out;
  // l'avvio della stampa prima dell'ultimo </body> (o in fondo)
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>(?![\s\S]*<\/body>)/i, () => `${inCoda}</body>`) : out + inCoda;
  return out;
}

/**
 * Apre il documento in una finestra nuova e ne avvia la stampa. Va chiamata
 * dal clic (altrimenti il browser blocca la finestra). Rende false se il
 * browser ha bloccato la finestra.
 */
export function stampaInFinestra(html: string, titolo = "Documento"): boolean {
  const w = window.open("", "_blank");
  if (!w) return false;
  w.document.open();
  w.document.write(documentoPerLaStampa(html));
  w.document.close();
  try { if (!w.document.title) w.document.title = titolo; } catch { /* finestra già altrove */ }
  return true;
}
