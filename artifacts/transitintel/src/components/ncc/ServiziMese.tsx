/**
 * NCC: i servizi di un mese. Il costo di ogni servizio lo calcola l'API con
 * le tariffe in vigore quel giorno e il contratto del conducente; finché il
 * mese è aperto si ricalcola a ogni lettura, alla chiusura si congela.
 *
 *   - il riepilogo per conducente (quello che va alle paghe) e l'esportazione;
 *   - la verifica servizio per servizio (la colonna di controllo del foglio);
 *   - i viaggi di più giorni: una riga per giornata, e si tolgono interi;
 *   - i consuntivi scritti dal calendario (NCC 6/6): si correggono qui come
 *     gli altri; togliendoli, l'incarico torna da consuntivare;
 *   - le destinazioni da riconoscere: senza la provincia l'inoperoso non si
 *     calcola, e la scheda Località le fa scegliere;
 *   - chiudere e riaprire il mese: solo l'amministratore.
 */
import { Fragment, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Download, Lock, LockOpen, MapPin, Pencil, Plus, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { SeScrive } from "@/hooks/use-sola-lettura";
import {
  VOCI, csvRiepilogo, csvServizi, durata, euro, giorno, giornoDelViaggio, luogoLeggibile, mesiDaMostrare, meseDi, nomeMese, orario, ruoliNccUtente,
  type ConducenteNcc, type MeseInElenco, type MeseNcc, type ServizioNcc, type ViaggioNcc,
} from "@/lib/ncc";
import { ServizioDialog } from "./ServizioDialog";
import { CHIAVE, btn, btnPericolo, btnPrimario, campoStretto, rileggi, scarica, tabella, td, th } from "./comune";

export function ServiziMese({ onRiconosci }: { onRiconosci: (testo: string) => void }) {
  const qc = useQueryClient();
  const { isAdmin, user } = useAuth();
  /* il mese lo chiude Accounting (l'amministratore ha tutti i ruoli NCC); lo riapre solo l'amministratore */
  const chiude = ruoliNccUtente(user).includes("accounting");
  const [mese, setMese] = useState(() => meseDi(new Date()));
  const [aperta, setAperta] = useState<string | null>(null);
  const [modulo, setModulo] = useState<{ aperto: boolean; servizio: ServizioNcc | null }>({ aperto: false, servizio: null });
  const [chi, setChi] = useState("");
  const [soloDaVerificare, setSoloDaVerificare] = useState(false);
  const [soloAvvisi, setSoloAvvisi] = useState(false);

  const mesi = useQuery({ queryKey: [...CHIAVE, "mesi"], queryFn: () => apiFetch<{ mesi: MeseInElenco[] }>("/api/ncc/mesi").then(r => r.mesi) });
  const dati = useQuery({ queryKey: [...CHIAVE, "mese", mese], queryFn: () => apiFetch<MeseNcc>(`/api/ncc/servizi?mese=${mese}`) });
  const conducenti = useQuery({ queryKey: [...CHIAVE, "conducenti"], queryFn: () => apiFetch<{ conducenti: ConducenteNcc[] }>("/api/ncc/conducenti").then(r => r.conducenti) });

  const fatto = (testo: string) => async () => { toast.success(testo); await rileggi(qc); };
  const errore = (e: Error) => toast.error(e.message);
  const verifica = useMutation({
    mutationFn: (x: { id: string; verificato: boolean }) => apiFetch(`/api/ncc/servizi/${x.id}/verifica`, { method: "POST", body: JSON.stringify({ verificato: x.verificato }) }),
    onSuccess: () => rileggi(qc), onError: errore,
  });
  const cancella = useMutation({
    /* una giornata di un viaggio non si toglie da sola: si toglie il viaggio intero */
    mutationFn: (s: ServizioNcc) => s.viaggioId
      ? apiFetch(`/api/ncc/viaggi/${s.viaggioId}`, { method: "DELETE" })
      : apiFetch(`/api/ncc/servizi/${s.id}`, { method: "DELETE" }),
    onSuccess: (_r, s) => fatto(s.viaggioId ? "Viaggio tolto" : "Servizio tolto")(), onError: errore,
  });
  const chiudi = useMutation({
    mutationFn: () => apiFetch<{ servizi: number; totale: number }>(`/api/ncc/mesi/${mese}/chiusura`, { method: "POST" }),
    onSuccess: async (r) => { toast.success(`${nomeMese(mese)} chiuso: ${r.servizi} servizi, ${euro(r.totale)}`); await rileggi(qc); },
    onError: errore,
  });
  const riapri = useMutation({
    mutationFn: () => apiFetch(`/api/ncc/mesi/${mese}/chiusura`, { method: "DELETE" }),
    onSuccess: fatto(`${nomeMese(mese)} riaperto: i costi si ricalcolano`), onError: errore,
  });

  const m = dati.data;
  const viaggi = useMemo(() => new Map<string, ViaggioNcc>((m?.viaggi ?? []).map(v => [v.id, v])), [m]);
  const viaggioDi = (s: ServizioNcc) => (s.viaggioId ? viaggi.get(s.viaggioId) ?? null : null);
  const righe = useMemo(() => (m?.righe ?? []).filter(r =>
    (!chi || r.servizio.conducenteId === chi) && (!soloDaVerificare || !r.servizio.verificato) && (!soloAvvisi || r.costo.avvisi.length > 0)), [m, chi, soloDaVerificare, soloAvvisi]);
  const ignote = useMemo(() => {
    const conta = new Map<string, number>();
    for (const r of m?.righe ?? []) for (const t of r.luogo.ignote) if (t) conta.set(t, (conta.get(t) ?? 0) + 1);
    return [...conta].sort((a, b) => b[1] - a[1]);
  }, [m]);
  const daVerificare = (m?.righe ?? []).filter(r => !r.servizio.verificato).length;
  const conAvvisi = (m?.righe ?? []).filter(r => r.costo.avvisi.length > 0).length;
  const elenco = mesiDaMostrare(mesi.data ?? [], new Date());
  const chiuso = m?.chiuso ?? false;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1">
          <span className="text-[11px] text-muted-foreground block">Mese</span>
          <select className={`${campoStretto} w-72`} value={mese} onChange={e => { setMese(e.target.value); setAperta(null); }}>
            {elenco.map(x => (
              <option key={x.mese} value={x.mese}>
                {nomeMese(x.mese)} · {x.servizi} servizi{x.chiusoIl ? " · chiuso" : x.daVerificare ? ` · ${x.daVerificare} da verificare` : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="flex-1" />
        <SeScrive>
          <button className={btnPrimario} disabled={chiuso} title={chiuso ? "Il mese è chiuso" : undefined}
            onClick={() => setModulo({ aperto: true, servizio: null })}>
            <Plus className="w-3.5 h-3.5" /> Nuovo servizio o viaggio
          </button>
        </SeScrive>
        <button className={btn} disabled={!m?.righe.length} onClick={() => m && scarica(`ncc-riepilogo-${mese}.csv`, csvRiepilogo(m))}>
          <Download className="w-3.5 h-3.5" /> Riepilogo CSV
        </button>
        <button className={btn} disabled={!m?.righe.length} onClick={() => m && scarica(`ncc-servizi-${mese}.csv`, csvServizi(m))}>
          <Download className="w-3.5 h-3.5" /> Servizi CSV
        </button>
        {m && (chiuso ? isAdmin && (
          <button className={btn} disabled={riapri.isPending}
            onClick={() => { if (confirm(`Riaprire ${nomeMese(mese)}? I costi tornano a ricalcolarsi con le tariffe e i contratti di oggi, e il mese accetta di nuovo modifiche.`)) riapri.mutate(); }}>
            <LockOpen className="w-3.5 h-3.5" /> Riapri il mese
          </button>
        ) : chiude && (
          <button className={btnPericolo} disabled={chiudi.isPending || !m.righe.length}
            onClick={() => { if (confirm(`Chiudere ${nomeMese(mese)}? I costi si congelano (${m.righe.length} servizi, ${euro(m.totale)}) e il mese non accetta più modifiche finché ${isAdmin ? "non lo riapri" : "l'amministratore non lo riapre"}.${daVerificare ? `\n\nAttenzione: ${daVerificare} servizi non sono verificati.` : ""}`)) chiudi.mutate(); }}>
            <Lock className="w-3.5 h-3.5" /> Chiudi il mese
          </button>
        ))}
      </div>

      {dati.isLoading && <p className="text-[12px] text-muted-foreground">Carico i servizi…</p>}
      {dati.error && <p className="text-[12px] text-rose-300">{(dati.error as Error).message}</p>}

      {m && (
        <>
          <p className="text-[12px] text-muted-foreground">
            {chiuso
              ? <><Lock className="w-3.5 h-3.5 inline -mt-0.5" /> Mese chiuso: i costi sono quelli congelati alla chiusura.</>
              : m.parametri.length
                ? <>Mese aperto: i costi si ricalcolano con le tariffe in vigore (dal {m.parametri.map(p => p.split("-").reverse().join("/")).join(", dal ")}) e i contratti di oggi.</>
                : null}
          </p>
          {!chiuso && m.righe.length > 0 && m.parametri.length === 0 && (
            <p role="alert" className="text-[12px] text-amber-200 border border-amber-500/30 bg-amber-500/10 rounded-lg px-3 py-2">
              <AlertTriangle className="w-3.5 h-3.5 inline -mt-0.5" /> Nessuna tariffa in vigore per questo mese: i costi sono a zero.
              L'amministratore le inserisce nella scheda «Tariffe».
            </p>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              ["Servizi", String(m.righe.length)],
              ["Da verificare", String(daVerificare)],
              ["Con avvisi", String(conAvvisi)],
              ["Costo del mese", euro(m.totale)],
            ].map(([n, v]) => (
              <div key={n} className="rounded-xl border border-border/50 bg-white/[0.02] px-3 py-2">
                <div className="text-[11px] text-muted-foreground">{n}</div>
                <div className="text-base font-semibold tabular-nums">{v}</div>
              </div>
            ))}
          </div>

          {ignote.length > 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 space-y-1.5">
              <p className="text-[12px] text-amber-200">
                <MapPin className="w-3.5 h-3.5 inline -mt-0.5" /> Destinazioni da riconoscere: senza la provincia l'inoperoso di questi servizi non si calcola.
              </p>
              <div className="flex flex-wrap gap-1.5">
                {ignote.map(([t, n]) => (
                  <button key={t} className="text-[11px] px-2 py-0.5 rounded-full border border-amber-500/40 hover:bg-amber-500/10"
                    onClick={() => onRiconosci(t)} title="Scegli il comune nella scheda Località">
                    {t || "(vuota)"} · {n}
                  </button>
                ))}
              </div>
            </div>
          )}

          {m.riepilogo.length > 0 && (
            <section className="space-y-1.5">
              <h2 className="text-[13px] font-semibold">Riepilogo per conducente</h2>
              <div className="overflow-x-auto rounded-lg border border-border/40">
                <table className={tabella}>
                  <thead className="bg-white/[0.03]">
                    <tr>
                      <th className={th}>Conducente</th><th className={`${th} text-right`}>Servizi</th>
                      <th className={`${th} text-right`}>Lavoro</th><th className={`${th} text-right`}>Notturno</th><th className={`${th} text-right`}>Festivo</th>
                      {VOCI.map(v => <th key={v.voce} className={`${th} text-right`}>{v.nome}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {m.riepilogo.map(r => (
                      <tr key={r.conducenteId} className="border-t border-border/30">
                        <td className={`${td} whitespace-nowrap`}>{r.conducente}</td>
                        <td className={`${td} text-right tabular-nums`}>{r.servizi}</td>
                        <td className={`${td} text-right tabular-nums`}>{durata(r.minutiLavoro)}</td>
                        <td className={`${td} text-right tabular-nums`}>{durata(r.minutiNotturno)}</td>
                        <td className={`${td} text-right tabular-nums`}>{durata(r.minutiFestivo)}</td>
                        {VOCI.map(v => <td key={v.voce} className={`${td} text-right tabular-nums ${v.voce === "totale" ? "font-semibold" : ""}`}>{euro(r.euro[v.voce])}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-[13px] font-semibold">Servizi</h2>
              <select className={`${campoStretto} w-48`} value={chi} onChange={e => setChi(e.target.value)} aria-label="Filtra per conducente">
                <option value="">Tutti i conducenti</option>
                {m.riepilogo.map(r => <option key={r.conducenteId} value={r.conducenteId}>{r.conducente}</option>)}
              </select>
              <label className="text-[12px] flex items-center gap-1.5"><input type="checkbox" checked={soloDaVerificare} onChange={e => setSoloDaVerificare(e.target.checked)} /> solo da verificare</label>
              <label className="text-[12px] flex items-center gap-1.5"><input type="checkbox" checked={soloAvvisi} onChange={e => setSoloAvvisi(e.target.checked)} /> solo con avvisi</label>
            </div>
            {m.righe.length === 0 ? (
              <p className="text-[12px] text-muted-foreground">Nessun servizio in {nomeMese(mese)}. Si aggiungono a mano o dalla scheda «Import».</p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border/40">
                <table className={tabella}>
                  <thead className="bg-white/[0.03]">
                    <tr>
                      <th className={th}>Giorno</th><th className={th}>Conducente</th><th className={th}>Destinazione</th><th className={th}>Orario</th>
                      <th className={`${th} text-right`}>Lavoro</th><th className={`${th} text-right`}>Costo</th><th className={th}>Avvisi</th>
                      <th className={th}>Verificato</th><th className={th}><span className="sr-only">Comandi</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {righe.map(({ servizio: s, luogo, costo: c }) => (
                      <Fragment key={s.id}>
                        <tr className="border-t border-border/30 hover:bg-white/[0.03] cursor-pointer" onClick={() => setAperta(aperta === s.id ? null : s.id)}>
                          <td className={`${td} whitespace-nowrap tabular-nums`}>{giorno(s.data)}</td>
                          <td className={td}>
                            <div>{s.conducente}</div>
                            {s.incaricoId && <div className="text-[10px] text-sky-300">consuntivo dal calendario</div>}
                          </td>
                          <td className={td}>
                            <div>{s.destinazione || <span className="text-muted-foreground">—</span>}</div>
                            {luogo.ignote.length > 0
                              ? <div className="text-[10px] text-amber-300">da riconoscere: {luogo.ignote.filter(Boolean).join(", ") || "destinazione vuota"}</div>
                              : <div className="text-[10px] text-muted-foreground">{luogoLeggibile(luogo)}</div>}
                          </td>
                          <td className={`${td} whitespace-nowrap tabular-nums`}>
                            {viaggioDi(s) ? <span className="text-sky-300">{giornoDelViaggio(s.data, viaggioDi(s)!)}</span> : orario(s)}
                          </td>
                          <td className={`${td} text-right tabular-nums`}>{durata(c.minuti.lavoro)}</td>
                          <td className={`${td} text-right tabular-nums font-medium`}>{euro(c.euro.totale)}</td>
                          <td className={td}>
                            {c.avvisi.length > 0 && (
                              <span className="inline-flex items-center gap-1 text-amber-300" title={c.avvisi.join("\n")}>
                                <AlertTriangle className="w-3.5 h-3.5" /> {c.avvisi.length}
                              </span>
                            )}
                          </td>
                          <td className={td} onClick={e => e.stopPropagation()}>
                            <SeScrive>
                              <input type="checkbox" aria-label={`Verificato: ${s.conducente} ${giorno(s.data)}`} /* mentre la richiesta è in corso si vede già la scelta, non il valore di prima */
                                checked={verifica.isPending && verifica.variables?.id === s.id ? verifica.variables.verificato : s.verificato}
                                disabled={chiuso || verifica.isPending} onChange={e => verifica.mutate({ id: s.id, verificato: e.target.checked })} />
                            </SeScrive>
                          </td>
                          <td className={`${td} whitespace-nowrap`} onClick={e => e.stopPropagation()}>
                            {!chiuso && (
                              <>
                                <SeScrive nascosto>
                                  <button className="p-1 rounded hover:bg-white/10" title="Correggi" aria-label="Correggi il servizio" onClick={() => setModulo({ aperto: true, servizio: s })}>
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                </SeScrive>
                                <SeScrive nascosto>
                                  <button className="p-1 rounded hover:bg-rose-500/20 text-rose-300" title={s.viaggioId ? "Togli il viaggio intero" : "Togli"}
                                    aria-label={s.viaggioId ? "Togli il viaggio intero" : "Togli il servizio"} disabled={cancella.isPending}
                                    onClick={() => {
                                      const v = viaggioDi(s);
                                      const domanda = (v
                                        ? `Togliere il viaggio di ${s.conducente} dal ${giorno(v.dal)} al ${giorno(v.al)} (${v.giorni} giornate, anche quelle degli altri mesi)? Non si recupera.`
                                        : `Togliere il servizio di ${s.conducente} del ${giorno(s.data)}? Non si recupera.`)
                                        + (s.incaricoId ? "\n\nÈ il consuntivo di un incarico del calendario: l'incarico torna da consuntivare." : "");
                                      if (confirm(domanda)) cancella.mutate(s);
                                    }}>
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </SeScrive>
                              </>
                            )}
                          </td>
                        </tr>
                        {aperta === s.id && (
                          <tr className="bg-white/[0.02]">
                            <td colSpan={9} className="px-3 py-2">
                              <div className="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-1 text-[11px]">
                                <div>Nastro <b className="tabular-nums">{durata(c.minuti.nastro)}</b></div>
                                <div>Effettivo <b className="tabular-nums">{durata(c.minuti.effettivo)}</b></div>
                                <div>Pasti <b className="tabular-nums">{durata(c.minuti.pasti)}</b></div>
                                <div>Inoperoso <b className="tabular-nums">{durata(c.minuti.inoperoso)}</b></div>
                                <div>Notturno <b className="tabular-nums">{durata(c.minuti.notturno + c.minuti.festivoNotturno)}</b></div>
                                <div>Festivo <b className="tabular-nums">{durata(c.minuti.festivo + c.minuti.festivoNotturno)}</b></div>
                                <div>Ore supplementari <b className="tabular-nums">{durata(c.minuti.supplementari)}</b>
                                  {/* CCNL art. 28 c. 6: le maggiorazioni non si sommano, il 10% resta sotto quella più alta */}
                                  {c.minuti.supplementari > 0 && c.euro.supplementari === 0 && <span className="text-muted-foreground"> (assorbite dalla maggiorazione più alta)</span>}
                                </div>
                                <div>Tariffe dal <b>{c.parametriDal ? c.parametriDal.split("-").reverse().join("/") : "— nessuna"}</b></div>
                                {VOCI.filter(v => v.voce !== "totale").map(v => (
                                  <div key={v.voce}>{v.nome} <b className="tabular-nums">{euro(c.euro[v.voce])}</b></div>
                                ))}
                                {s.speseSenzaRicevuta > 0 && <div>Spese senza ricevuta (non rimborsate) <b className="tabular-nums">{euro(s.speseSenzaRicevuta)}</b></div>}
                                {s.costoFoglio !== null && <div>Costo nel foglio importato <b className="tabular-nums">{euro(s.costoFoglio)}</b></div>}
                                {s.aziendaFatturatrice && <div>Azienda fatturatrice <b>{s.aziendaFatturatrice}</b></div>}
                                {viaggioDi(s) && <div className="col-span-2">Viaggio dal <b>{giorno(viaggioDi(s)!.dal)}</b> al <b>{giorno(viaggioDi(s)!.al)}</b>: {viaggioDi(s)!.giorni} giornate convenzionali</div>}
                                {s.nota && <div className="col-span-2">Nota: {s.nota}</div>}
                              </div>
                              {c.avvisi.length > 0 && (
                                <ul className="mt-1.5 text-[11px] text-amber-200 list-disc pl-4">{c.avvisi.map(a => <li key={a}>{a}</li>)}</ul>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      <ServizioDialog aperto={modulo.aperto} mese={mese} servizio={modulo.servizio}
        viaggio={modulo.servizio ? viaggioDi(modulo.servizio) : null} conducenti={conducenti.data ?? []}
        onClose={() => setModulo({ aperto: false, servizio: null })} />
    </div>
  );
}
