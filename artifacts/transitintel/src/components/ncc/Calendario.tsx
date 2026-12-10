/**
 * NCC: il calendario dei servizi venduti (NCC 5/6). Un mese, da lunedì a
 * domenica; ogni servizio nei giorni che tocca, colorato per stato (da
 * assegnare, assegnato, annullato). Sales ne mette di nuovi; Operations li
 * apre per assegnare conducenti e vetture; tutti allegano o scaricano i
 * documenti secondo il ruolo (PrenotazioneDialog). Accounting scrive da qui il
 * consuntivo di ogni incarico (ServizioDialog, già compilato) e nell'elenco
 * vede il costo dei conducenti e il margine (NCC 6/6).
 * Sotto la griglia lo stesso mese in elenco: si legge anche da telefono e con
 * un lettore di schermo.
 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import {
  NOMI_STATI, bozzaDaIncarico, daConsuntivare, euro, giorno, hhmm, meseDi, meseVicino, nomeMese, oggiISO, orarioNelGiorno,
  orarioPrenotazione, prenotazioniDelGiorno, ruoliNccUtente, senzaMargine, settimaneDelMese, totaliEconomia,
  type CalendarioNcc, type IncaricoNcc, type NomeConducente, type PrenotazioneNcc, type VetturaNcc,
} from "@/lib/ncc";
import { PrenotazioneDialog, CHIAVE_CALENDARIO } from "./PrenotazioneDialog";
import { ServizioDialog, type ConsuntivoDaScrivere } from "./ServizioDialog";
import { CHIAVE, btn, btnPrimario, tabella, td, th } from "./comune";

const GIORNI_SETTIMANA = ["lun", "mar", "mer", "gio", "ven", "sab", "dom"];

const coloreStato: Record<PrenotazioneNcc["stato"], string> = {
  da_assegnare: "border-amber-500/50 bg-amber-500/10 text-amber-100",
  assegnata: "border-emerald-500/50 bg-emerald-500/10 text-emerald-100",
  consuntivata: "border-sky-500/50 bg-sky-500/10 text-sky-100",
  annullata: "border-border/40 text-muted-foreground line-through",
};

export function Calendario() {
  const { user } = useAuth();
  const ruoli = ruoliNccUtente(user);
  const vende = ruoli.includes("sales");
  const opera = ruoli.includes("operations");
  const contabile = ruoli.includes("accounting");
  const [mese, setMese] = useState(() => meseDi(new Date()));
  const [aperta, setAperta] = useState<{ id: string | null; giorno: string } | null>(null);
  /* il consuntivo di un incarico: il modulo del servizio prende il posto della prenotazione, poi lei torna */
  const [consuntivo, setConsuntivo] = useState<(ConsuntivoDaScrivere & { mese: string }) | null>(null);

  const settimane = useMemo(() => settimaneDelMese(mese), [mese]);
  const dal = settimane[0][0], al = settimane[settimane.length - 1][6];
  const dati = useQuery({
    queryKey: [...CHIAVE_CALENDARIO, dal, al],
    queryFn: () => apiFetch<CalendarioNcc>(`/api/ncc/prenotazioni?dal=${dal}&al=${al}`),
  });
  const conducenti = useQuery({
    queryKey: [...CHIAVE, "nomi-conducenti"],
    queryFn: () => apiFetch<{ conducenti: NomeConducente[] }>("/api/ncc/nomi-conducenti").then(r => r.conducenti),
  });
  /* i mezzi dell'Officina servono a chi assegna la vettura */
  const vetture = useQuery({
    queryKey: [...CHIAVE, "vetture"],
    queryFn: () => apiFetch<{ vetture: VetturaNcc[] }>("/api/ncc/vetture").then(r => r.vetture),
    enabled: opera, staleTime: 5 * 60_000,
  });

  const elenco = dati.data?.prenotazioni ?? [];
  const vedePrezzi = dati.data?.vedePrezzi ?? false;
  const vedeCosti = dati.data?.vedeCosti ?? false;
  const oggi = oggiISO(new Date());
  const delMese = elenco.filter(p => p.dal.slice(0, 7) <= mese && p.al.slice(0, 7) >= mese);
  const daAssegnare = delMese.filter(p => p.stato === "da_assegnare").length;
  const daFare = contabile ? delMese.filter(p => daConsuntivare(p, oggi)).length : 0;
  const totali = vedeCosti ? totaliEconomia(delMese) : null;
  const prenotazione = aperta?.id ? elenco.find(p => p.id === aperta.id) ?? null : null;

  const apri = (p: PrenotazioneNcc) => setAperta({ id: p.id, giorno: p.dal });
  const nuova = (g: string) => setAperta({ id: null, giorno: g });
  const scriviConsuntivo = (p: PrenotazioneNcc, i: IncaricoNcc) => setConsuntivo({
    incaricoId: i.id, bozza: bozzaDaIncarico(p, i), mese: p.dal.slice(0, 7),
    descrizione: `${i.conducente} · ${p.destinazione}, ${orarioPrenotazione(p)}${p.dal === p.al ? ` del ${giorno(p.dal)}` : ""}`,
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button className={btn} onClick={() => setMese(m => meseVicino(m, -1))} aria-label="Mese prima"><ChevronLeft className="w-3.5 h-3.5" /></button>
        <h2 className="text-sm font-medium min-w-[9rem] text-center capitalize" aria-live="polite">{nomeMese(mese)}</h2>
        <button className={btn} onClick={() => setMese(m => meseVicino(m, 1))} aria-label="Mese dopo"><ChevronRight className="w-3.5 h-3.5" /></button>
        <button className={btn} onClick={() => setMese(meseDi(new Date()))}>Oggi</button>
        <span className="text-[12px] text-muted-foreground">
          {delMese.length} servizi{daAssegnare ? ` · ${daAssegnare} da assegnare` : ""}{daFare ? ` · ${daFare} da consuntivare` : ""}
        </span>
        {vende && (
          <button className={`${btnPrimario} ml-auto`} onClick={() => nuova(mese === oggi.slice(0, 7) ? oggi : `${mese}-01`)}>
            <Plus className="w-3.5 h-3.5" /> Nuovo servizio
          </button>
        )}
      </div>

      {dati.isLoading && <p className="text-[12px] text-muted-foreground">Carico il calendario…</p>}
      {dati.error && <p role="alert" className="text-[12px] text-rose-300">{(dati.error as Error).message}</p>}

      <div className="hidden md:block rounded-lg border border-border/40 overflow-hidden" aria-hidden="true">
        <div className="grid grid-cols-7 bg-muted/40 text-[11px] text-muted-foreground">
          {GIORNI_SETTIMANA.map(g => <div key={g} className="px-2 py-1">{g}</div>)}
        </div>
        {settimane.map(s => (
          <div key={s[0]} className="grid grid-cols-7 border-t border-border/40">
            {s.map(g => {
              const fuori = g.slice(0, 7) !== mese;
              const delGiorno = prenotazioniDelGiorno(elenco, g);
              return (
                <div key={g} className={`group min-h-[6.5rem] border-l border-border/40 first:border-l-0 p-1 space-y-1 ${fuori ? "bg-muted/20" : ""}`}>
                  <div className="flex items-center justify-between">
                    <span className={`text-[11px] px-1 rounded ${g === oggi ? "bg-violet-600 text-white" : fuori ? "text-muted-foreground/60" : "text-muted-foreground"}`}>
                      {Number(g.slice(8, 10))}
                    </span>
                    {vende && (
                      <button tabIndex={-1} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-foreground"
                        onClick={() => nuova(g)} title={`Nuovo servizio il ${giorno(g)}`}>
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  {delGiorno.map(p => (
                    <button key={p.id} tabIndex={-1} onClick={() => apri(p)}
                      className={`block w-full text-left rounded border px-1 py-0.5 text-[11px] leading-tight truncate ${coloreStato[p.stato]}`}
                      title={`${orarioPrenotazione(p)} · ${p.destinazione} · ${NOMI_STATI[p.stato]}`}>
                      <span className="tabular-nums">{orarioNelGiorno(p, g)}</span> {p.destinazione}
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="overflow-x-auto">
        <table className={tabella}>
          <caption className="text-left text-[12px] text-muted-foreground pb-1">Il mese in elenco</caption>
          <thead>
            <tr className="border-b border-border/40">
              <th className={th} scope="col">Quando</th>
              <th className={th} scope="col">Destinazione</th>
              <th className={th} scope="col">Cliente</th>
              <th className={th} scope="col">Conducenti</th>
              <th className={th} scope="col">Stato</th>
              {vedePrezzi && <th className={`${th} text-right`} scope="col">Prezzo</th>}
              {vedeCosti && <th className={`${th} text-right`} scope="col">Costo conducenti</th>}
              {vedeCosti && <th className={`${th} text-right`} scope="col">Margine</th>}
              <th className={th} scope="col"><span className="sr-only">Apri</span></th>
            </tr>
          </thead>
          <tbody>
            {delMese.length === 0 && !dati.isLoading && (
              <tr><td className={`${td} text-muted-foreground`} colSpan={9}>Nessun servizio in {nomeMese(mese)}.</td></tr>
            )}
            {delMese.map(p => (
              <tr key={p.id} className={`border-b border-border/20 ${p.stato === "annullata" ? "text-muted-foreground" : ""}`}>
                <td className={`${td} whitespace-nowrap`}>
                  {p.dal === p.al ? `${giorno(p.dal)} · ${orarioPrenotazione(p)}` : `${giorno(p.dal)} ${hhmm(p.oraInizio)} → ${giorno(p.al)} ${hhmm(p.oraFine)}`}
                </td>
                <td className={`${td} ${p.stato === "annullata" ? "line-through" : ""}`}>{p.destinazione}</td>
                <td className={td}>{p.cliente ?? ""}</td>
                <td className={td}>
                  {p.incarichi.length
                    ? p.incarichi.map(i => `${i.conducente} (${i.vettura})`).join(", ")
                    : <span className="text-muted-foreground">{p.conducentiConsigliati.length ? `consigliati: ${p.conducentiConsigliati.map(c => c.nome).join(", ")}` : ""}</span>}
                  {p.incarichi.some(i => i.sovrapposizioni.length) && <span className="text-amber-300"> · sovrapposizioni</span>}
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  {NOMI_STATI[p.stato]}
                  {contabile && daConsuntivare(p, oggi) && <span className="block text-[10px] text-amber-300">da consuntivare</span>}
                </td>
                {vedePrezzi && <td className={`${td} text-right tabular-nums`}>{p.prezzo === null ? "—" : euro(p.prezzo)}</td>}
                {vedeCosti && <td className={`${td} text-right tabular-nums`}>{p.economia?.consuntivati ? euro(p.economia.costo) : "—"}</td>}
                {vedeCosti && (
                  <td className={`${td} text-right tabular-nums ${p.economia?.margine !== null && p.economia?.margine !== undefined && p.economia.margine < 0 ? "text-rose-300" : ""}`}>
                    {p.economia?.margine !== null && p.economia?.margine !== undefined
                      ? euro(p.economia.margine)
                      : <span className="text-[11px] text-muted-foreground">{senzaMargine(p) || "—"}</span>}
                  </td>
                )}
                <td className={td}>
                  <button className={btn} onClick={() => apri(p)} aria-label={`Apri ${p.destinazione} del ${giorno(p.dal)}`}>Apri</button>
                </td>
              </tr>
            ))}
          </tbody>
          {totali && totali.servizi > 0 && (
            <tfoot>
              <tr className="border-t border-border/40 font-medium">
                <td className={td} colSpan={5}>Con il margine: {totali.servizi} {totali.servizi === 1 ? "servizio" : "servizi"}</td>
                <td className={`${td} text-right tabular-nums`}>{euro(totali.prezzo)}</td>
                <td className={`${td} text-right tabular-nums`}>{euro(totali.costo)}</td>
                <td className={`${td} text-right tabular-nums ${totali.margine < 0 ? "text-rose-300" : ""}`}>{euro(totali.margine)}</td>
                <td className={td} />
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <PrenotazioneDialog
        aperto={!!aperta && !consuntivo && (aperta.id === null || !!prenotazione)}
        prenotazione={prenotazione}
        giornoNuova={aperta?.giorno ?? oggi}
        ruoli={ruoli}
        vedePrezzi={vedePrezzi}
        conducenti={conducenti.data ?? []}
        vetture={vetture.data ?? []}
        onClose={() => setAperta(null)}
        onCreata={p => { setMese(p.dal.slice(0, 7)); setAperta({ id: p.id, giorno: p.dal }); }}
        onConsuntivo={i => { if (prenotazione) scriviConsuntivo(prenotazione, i); }}
      />
      {contabile && (
        <ServizioDialog aperto={!!consuntivo} mese={consuntivo?.mese ?? mese} servizio={null} viaggio={null}
          conducenti={conducenti.data ?? []} consuntivo={consuntivo} onClose={() => setConsuntivo(null)} />
      )}
    </div>
  );
}
