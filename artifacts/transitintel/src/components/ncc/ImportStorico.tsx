/**
 * NCC: l'import del foglio aziendale dei noleggi, in due passi.
 *   1. Prova: l'API legge il file e risponde con quello che succederebbe
 *      (servizi, conducenti nuovi, nomi simili, destinazioni da riconoscere,
 *      il costo del foglio contro quello ricalcolato), senza scrivere niente.
 *   2. Applica: conducenti nuovi e servizi in una volta sola. Si può ripetere:
 *      un servizio già importato (stesso foglio e riga) non entra due volte, e
 *      i mesi chiusi si saltano.
 * I nomi simili si uniscono solo se lo sceglie chi importa.
 */
import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Loader2, Upload } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { SeScrive } from "@/hooks/use-sola-lettura";
import { euro, nomeMese, unioniScelte, type EsitoImport, type ProvaImport } from "@/lib/ncc";
import { btn, btnPrimario, rileggi, tabella, td, th } from "./comune";

export function ImportStorico({ onRiconosci }: { onRiconosci: (testo: string) => void }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [prova, setProva] = useState<ProvaImport | null>(null);
  const [unisci, setUnisci] = useState<Set<number>>(new Set());
  const [esito, setEsito] = useState<EsitoImport | null>(null);

  const corpo = (scelte: Set<number>) => {
    const fd = new FormData();
    fd.append("file", file!);
    if (prova) fd.append("scelte", JSON.stringify({ unisci: unioniScelte(prova, scelte) }));
    return fd;
  };

  const provaFile = useMutation({
    mutationFn: (scelte: Set<number>) => apiFetch<ProvaImport>("/api/ncc/import/prova", { method: "POST", body: corpo(scelte) }),
    onSuccess: (r) => { setProva(r); setEsito(null); },
    onError: (e: Error) => toast.error(e.message),
  });
  const applica = useMutation({
    mutationFn: () => apiFetch<EsitoImport>("/api/ncc/import/applica", { method: "POST", body: corpo(unisci) }),
    onSuccess: async (r) => { setEsito(r); toast.success(`Import fatto: ${r.serviziNuovi} servizi nuovi`); await rileggi(qc); },
    onError: (e: Error) => toast.error(e.message),
  });

  const scegliFile = (f: File | null) => { setFile(f); setProva(null); setUnisci(new Set()); setEsito(null); };
  const daApplicare = prova ? prova.servizi - prova.giaImportati - prova.mesi.filter(m => prova.mesiChiusi.includes(m.mese)).reduce((t, m) => t + m.servizi, 0) : 0;
  const nuovi = prova?.conducenti.filter(c => !c.inArchivio) ?? [];

  return (
    <div className="space-y-4">
      <p className="text-[12px] text-muted-foreground max-w-3xl">
        Il foglio Excel dei noleggi, un foglio per mese: le colonne si riconoscono dal nome (data, operatore, destinazione, inizio, fine, tempi, spese, costo).
        La prova non scrive niente; l'import si può ripetere senza doppioni.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={e => scegliFile(e.target.files?.[0] ?? null)} />
        <button className={btn} onClick={() => fileRef.current?.click()}><FileSpreadsheet className="w-3.5 h-3.5" /> {file ? file.name : "Scegli il file .xlsx"}</button>
        <SeScrive>
          <button className={btnPrimario} disabled={!file || provaFile.isPending} onClick={() => provaFile.mutate(unisci)}>
            {provaFile.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} {prova ? "Riprova" : "Prova"}
          </button>
        </SeScrive>
      </div>

      {prova && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              ["Servizi nel file", String(prova.servizi)],
              ["Già importati", String(prova.giaImportati)],
              ["Conducenti nuovi", String(nuovi.length)],
              ["Righe scartate", String(prova.scartate.length)],
            ].map(([n, v]) => (
              <div key={n} className="rounded-xl border border-border/50 bg-white/[0.02] px-3 py-2">
                <div className="text-[11px] text-muted-foreground">{n}</div>
                <div className="text-base font-semibold tabular-nums">{v}</div>
              </div>
            ))}
          </div>

          {prova.senzaTariffe && (
            <p className="text-[12px] text-amber-200"><AlertTriangle className="w-3.5 h-3.5 inline -mt-0.5" /> Non ci sono tariffe: il costo ricalcolato è a zero. Si importa lo stesso; i costi arrivano quando l'amministratore le inserisce.</p>
          )}
          {prova.mesiChiusi.length > 0 && (
            <p className="text-[12px] text-amber-200"><AlertTriangle className="w-3.5 h-3.5 inline -mt-0.5" /> Mesi chiusi, che l'import salta: {prova.mesiChiusi.map(nomeMese).join(", ")}.</p>
          )}

          {prova.simili.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-[13px] font-semibold">Nomi simili: sono la stessa persona?</h3>
              <p className="text-[11px] text-muted-foreground">Spunta le coppie da unire (resta il nome con più servizi), poi «Riprova» per vedere il risultato.</p>
              {prova.simili.map((s, i) => (
                <label key={`${s.a}-${s.b}`} className="flex items-center gap-2 text-[12px]">
                  <input type="checkbox" checked={unisci.has(i)} onChange={e => {
                    const x = new Set(unisci);
                    if (e.target.checked) x.add(i); else x.delete(i);
                    setUnisci(x);
                  }} />
                  «{s.a}» e «{s.b}»
                </label>
              ))}
            </section>
          )}

          <section className="space-y-1.5">
            <h3 className="text-[13px] font-semibold">Il costo mese per mese</h3>
            <p className="text-[11px] text-muted-foreground">
              Il foglio aggiungeva il 10% al costo: il confronto è col costo del foglio senza quel 10%. Il ricalcolo usa le tariffe e i contratti in archivio
              (i conducenti nuovi contano a tempo pieno, con la trasferta e senza residenza di servizio, finché l'amministratore non decide il contratto;
              cognome e nome vengono dal nome del foglio, l'ultima parola è il nome).
            </p>
            <div className="overflow-x-auto rounded-lg border border-border/40">
              <table className={tabella}>
                <thead className="bg-white/[0.03]">
                  <tr>
                    <th className={th}>Mese</th><th className={`${th} text-right`}>Servizi</th><th className={`${th} text-right`}>Senza costo nel foglio</th>
                    <th className={`${th} text-right`}>Foglio</th><th className={`${th} text-right`}>Foglio senza +10%</th>
                    <th className={`${th} text-right`}>Ricalcolato</th><th className={`${th} text-right`}>Differenza</th>
                  </tr>
                </thead>
                <tbody>
                  {prova.mesi.map(m => (
                    <tr key={m.mese} className={`border-t border-border/30 ${prova.mesiChiusi.includes(m.mese) ? "opacity-50" : ""}`}>
                      <td className={td}>{nomeMese(m.mese)}</td>
                      <td className={`${td} text-right tabular-nums`}>{m.servizi}</td>
                      <td className={`${td} text-right tabular-nums ${m.costiMancanti ? "text-amber-300" : ""}`}>{m.costiMancanti}</td>
                      <td className={`${td} text-right tabular-nums`}>{euro(m.costoFoglio)}</td>
                      <td className={`${td} text-right tabular-nums`}>{euro(m.costoFoglioNetto)}</td>
                      <td className={`${td} text-right tabular-nums`}>{euro(m.costo)}</td>
                      <td className={`${td} text-right tabular-nums ${m.differenza > 0 ? "text-amber-300" : m.differenza < 0 ? "text-sky-300" : ""}`}>{euro(m.differenza)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid md:grid-cols-2 gap-4">
            {prova.destinazioniIgnote.length > 0 && (
              <section className="space-y-1.5">
                <h3 className="text-[13px] font-semibold">Destinazioni da riconoscere</h3>
                <div className="flex flex-wrap gap-1.5">
                  {prova.destinazioniIgnote.slice(0, 60).map(d => (
                    <button key={d.testo} className="text-[11px] px-2 py-0.5 rounded-full border border-amber-500/40 hover:bg-amber-500/10" onClick={() => onRiconosci(d.testo)}>
                      {d.testo || "(vuota)"} · {d.volte}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {prova.avvisi.length > 0 && (
              <section className="space-y-1.5">
                <h3 className="text-[13px] font-semibold">Avvisi del ricalcolo</h3>
                <ul className="text-[12px] list-disc pl-4">{prova.avvisi.map(a => <li key={a.testo}>{a.testo} <span className="text-muted-foreground">· {a.volte}</span></li>)}</ul>
              </section>
            )}
            {(prova.scartate.length > 0 || prova.saltati.length > 0) && (
              <section className="space-y-1.5">
                <h3 className="text-[13px] font-semibold">Fuori dall'import</h3>
                <ul className="text-[12px] list-disc pl-4">
                  {prova.saltati.map(s => <li key={s.foglio}>foglio «{s.foglio}»: {s.motivo}</li>)}
                  {prova.scartate.slice(0, 30).map(s => <li key={`${s.foglio}!${s.riga}`}>«{s.foglio}» riga {s.riga}: {s.motivo}</li>)}
                </ul>
              </section>
            )}
            {nuovi.length > 0 && (
              <section className="space-y-1.5">
                <h3 className="text-[13px] font-semibold">Conducenti che entrano</h3>
                <p className="text-[12px]">{nuovi.map(c => `${c.varianti[0]} (${c.servizi})`).join(", ")}</p>
              </section>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 border-t border-border/40 pt-3">
            <SeScrive>
              <button className={btnPrimario} disabled={applica.isPending || provaFile.isPending || daApplicare <= 0 || esito !== null}
                onClick={() => {
                  if (confirm(`Importare ${daApplicare} servizi${nuovi.length ? ` e ${nuovi.length} conducenti nuovi` : ""}? Si può ripetere senza doppioni; i servizi importati si correggono o si tolgono uno per uno.`)) applica.mutate();
                }}>
                {applica.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} Importa {daApplicare > 0 ? daApplicare : ""} servizi
              </button>
            </SeScrive>
            {unisci.size > 0 && <span className="text-[11px] text-muted-foreground">con {unisci.size} unioni di nomi</span>}
            {esito && (
              <span className="text-[12px] text-emerald-300 inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" />
                {esito.serviziNuovi} servizi e {esito.conducentiNuovi} conducenti nuovi; {esito.giaPresenti} già presenti; {esito.neiMesiChiusi} nei mesi chiusi. «Riprova» per rileggere il file.
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
