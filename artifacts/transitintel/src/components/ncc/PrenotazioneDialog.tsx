/**
 * NCC: una prenotazione del calendario (NCC 5/6), in tre parti.
 *   - Il servizio venduto: giorni e orari, cliente, destinazione, descrizione,
 *     note, conducenti consigliati, prezzo. Lo scrive Sales; gli altri lo leggono
 *     (il prezzo lo vedono solo Sales e Accounting: lo toglie l'API).
 *   - Gli incarichi: un conducente per riga, con la vettura. Li scrive
 *     Operations; se un conducente ha un altro servizio nello stesso tempo,
 *     l'API lo dice e qui si mostra come avviso.
 *   - I documenti: PDF fino a 10 MB. Li allegano Operations e Accounting; li
 *     scaricano tutti.
 *   - Il consuntivo (NCC 6/6): Accounting lo scrive incarico per incarico coi
 *     dati effettivi (il modulo è ServizioDialog, aperto dal calendario) e qui
 *     vede prezzo, costo dei conducenti e margine. Un incarico col consuntivo
 *     non si toglie e non cambia conducente; il servizio non si annulla.
 * Chi può davvero fare una cosa lo decide l'API (routes/ncc.ts): qui i comandi
 * di chi non ha il ruolo non si mostrano.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Ban, ClipboardCheck, Download, FileUp, Loader2, Pencil, RotateCcw, Save, Trash2, UserPlus, X } from "lucide-react";
import { apiFetch, getApiBase } from "@/lib/api";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  BYTE_MASSIMI_DOCUMENTO, CONSIGLIATI_MASSIMI, NOMI_STATI, bozzaDiPrenotazione, bozzaPrenotazioneNuova, byteLeggibili,
  consuntivoLeggibile, datiDaBozzaPrenotazione, euro, giorno, orarioPrenotazione, senzaMargine, vetturaLeggibile,
  type BozzaPrenotazione, type IncaricoNcc, type NomeConducente, type PrenotazioneNcc, type RuoloNcc, type VetturaNcc,
} from "@/lib/ncc";
import { CHIAVE, btn, btnPericolo, btnPrimario, campo, etichetta } from "./comune";

export const CHIAVE_CALENDARIO = [...CHIAVE, "prenotazioni"] as const;

type Risposta = { prenotazione: PrenotazioneNcc };

export function PrenotazioneDialog({ aperto, prenotazione, giornoNuova, ruoli, vedePrezzi, conducenti, vetture, onClose, onCreata, onConsuntivo }: {
  aperto: boolean;
  /** null: una prenotazione nuova (solo Sales) */
  prenotazione: PrenotazioneNcc | null;
  giornoNuova: string;
  ruoli: readonly RuoloNcc[];
  vedePrezzi: boolean;
  conducenti: NomeConducente[];
  vetture: VetturaNcc[];
  onClose: () => void;
  /** la prenotazione appena creata: il calendario la riapre per assegnarla */
  onCreata: (p: PrenotazioneNcc) => void;
  /** Accounting scrive il consuntivo di un incarico: il calendario apre il modulo del servizio */
  onConsuntivo: (i: IncaricoNcc) => void;
}) {
  const vende = ruoli.includes("sales");
  const opera = ruoli.includes("operations");
  const contabile = ruoli.includes("accounting");
  const allega = opera || contabile;
  const qc = useQueryClient();
  const rileggiCalendario = () => qc.invalidateQueries({ queryKey: CHIAVE_CALENDARIO });

  const [b, setB] = useState<BozzaPrenotazione>(() => bozzaPrenotazioneNuova(giornoNuova));
  const [errore, setErrore] = useState("");
  /* si riparte dal server quando si apre, o quando si passa a un'altra prenotazione */
  const idAperta = prenotazione?.id ?? null;
  useEffect(() => {
    if (!aperto) return;
    setB(prenotazione ? bozzaDiPrenotazione(prenotazione) : bozzaPrenotazioneNuova(giornoNuova));
    setErrore("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aperto, idAperta, giornoNuova]);

  const salva = useMutation({
    mutationFn: async () => {
      const r = datiDaBozzaPrenotazione(b);
      if (!r.ok) throw new Error(r.errore);
      return prenotazione
        ? apiFetch<Risposta>(`/api/ncc/prenotazioni/${prenotazione.id}`, { method: "PUT", body: JSON.stringify(r.dati) })
        : apiFetch<Risposta>("/api/ncc/prenotazioni", { method: "POST", body: JSON.stringify(r.dati) });
    },
    onSuccess: async (r) => {
      toast.success(prenotazione ? "Servizio aggiornato" : "Servizio messo in calendario");
      await rileggiCalendario();
      if (!prenotazione) onCreata(r.prenotazione);
    },
    onError: (e: Error) => setErrore(e.message),
  });
  const annulla = useMutation({
    mutationFn: (annullata: boolean) => {
      const r = datiDaBozzaPrenotazione(bozzaDiPrenotazione(prenotazione!));
      if (!r.ok) throw new Error(r.errore);
      return apiFetch<Risposta>(`/api/ncc/prenotazioni/${prenotazione!.id}`, { method: "PUT", body: JSON.stringify({ ...r.dati, annullata }) });
    },
    onSuccess: async (_r, annullata) => { toast.success(annullata ? "Servizio annullato: resta in calendario" : "Servizio riattivato"); await rileggiCalendario(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const togli = useMutation({
    mutationFn: () => apiFetch(`/api/ncc/prenotazioni/${prenotazione!.id}`, { method: "DELETE" }),
    onSuccess: async () => { toast.success("Prenotazione tolta"); await rileggiCalendario(); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });

  const occupato = salva.isPending || annulla.isPending || togli.isPending;
  const annullata = prenotazione?.stato === "annullata";
  /* con un consuntivo il servizio è stato fatto: non si annulla */
  const conConsuntivo = !!prenotazione?.incarichi.some(i => i.consuntivo);
  const titolo = !prenotazione ? "Nuovo servizio in calendario"
    : `${prenotazione.destinazione} · ${giorno(prenotazione.dal)}${prenotazione.al !== prenotazione.dal ? ` – ${giorno(prenotazione.al)}` : ""}`;

  return (
    <Dialog open={aperto} onOpenChange={o => { if (!o && !occupato) onClose(); }}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{titolo}</DialogTitle>
          <DialogDescription className="text-[12px]">
            {!prenotazione
              ? "Il servizio venduto: giorni e orari, destinazione, cliente, i conducenti che consigli e il prezzo di vendita. Dopo, Operations lo assegna."
              : <>
                  <Stato p={prenotazione} /> · {orarioPrenotazione(prenotazione)}
                  {prenotazione.annullataIl && ` · annullato il ${giorno(prenotazione.annullataIl.slice(0, 10))}`}
                </>}
          </DialogDescription>
        </DialogHeader>

        {vende ? (
          <ModuloPrenotazione b={b} setB={setB} conducenti={conducenti} vedePrezzi={vedePrezzi}
            disabilitato={occupato} onSubmit={() => { setErrore(""); salva.mutate(); }}>
            {errore && <p role="alert" className="col-span-2 sm:col-span-4 text-[12px] text-rose-300">{errore}</p>}
            <DialogFooter className="col-span-2 sm:col-span-4 gap-2 flex-wrap">
              {prenotazione && (annullata ? (
                <button type="button" className={`${btn} sm:mr-auto`} disabled={occupato} onClick={() => annulla.mutate(false)}>
                  <RotateCcw className="w-3.5 h-3.5" /> Riattiva
                </button>
              ) : (
                <button type="button" className={`${btnPericolo} sm:mr-auto`} disabled={occupato || conConsuntivo}
                  title={conConsuntivo ? "Ha già il consuntivo: non si annulla" : undefined}
                  onClick={() => { if (confirm("Annullare il servizio? Resta in calendario, barrato, con i suoi incarichi e documenti; si può riattivare.")) annulla.mutate(true); }}>
                  <Ban className="w-3.5 h-3.5" /> Annulla il servizio
                </button>
              ))}
              {prenotazione && !prenotazione.incarichi.length && !prenotazione.documenti.length && (
                <button type="button" className={btnPericolo} disabled={occupato}
                  onClick={() => { if (confirm("Togliere la prenotazione dal calendario? Non si può tornare indietro.")) togli.mutate(); }}>
                  <Trash2 className="w-3.5 h-3.5" /> Togli
                </button>
              )}
              <button type="button" className={btn} onClick={onClose} disabled={occupato}>Chiudi</button>
              <button type="submit" className={btnPrimario} disabled={occupato}>
                {salva.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} {prenotazione ? "Salva" : "Metti in calendario"}
              </button>
            </DialogFooter>
          </ModuloPrenotazione>
        ) : prenotazione && <Dettagli p={prenotazione} vedePrezzi={vedePrezzi} />}

        {prenotazione && (
          <>
            <Incarichi p={prenotazione} opera={opera} contabile={contabile} conducenti={conducenti} vetture={vetture}
              onFatto={rileggiCalendario} onConsuntivo={onConsuntivo} />
            {contabile && prenotazione.economia && <Economia p={prenotazione} />}
            <Documenti p={prenotazione} allega={allega} onFatto={rileggiCalendario} />
            {!vende && (
              <DialogFooter><button type="button" className={btn} onClick={onClose}>Chiudi</button></DialogFooter>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Stato({ p }: { p: PrenotazioneNcc }) {
  const colore = { annullata: "text-muted-foreground", assegnata: "text-emerald-300", consuntivata: "text-sky-300", da_assegnare: "text-amber-300" }[p.stato];
  return <span className={colore}>{NOMI_STATI[p.stato]}</span>;
}

/* ── Prezzo, costo, margine (Accounting) ──────────────────────────────────── */

function Economia({ p }: { p: PrenotazioneNcc }) {
  const e = p.economia!;
  const perche = senzaMargine(p);
  const voce = (nome: string, valore: string, extra = "") => (
    <div className="rounded-lg border border-border/40 px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{nome}</div>
      <div className={`text-sm font-semibold tabular-nums ${extra}`}>{valore}</div>
    </div>
  );
  return (
    <section className="space-y-2 border-t border-border/40 pt-3" aria-labelledby="ncc-margine">
      <h3 id="ncc-margine" className="text-sm font-medium">Margine</h3>
      <div className="grid grid-cols-3 gap-2">
        {voce("Prezzo di vendita", p.prezzo === null ? "da definire" : euro(p.prezzo))}
        {voce(`Costo conducenti (${e.consuntivati}/${e.incarichi} consuntivi)`, euro(e.costo))}
        {voce("Margine", e.margine === null ? "—" : euro(e.margine), e.margine !== null && e.margine < 0 ? "text-rose-300" : "")}
      </div>
      <p className="text-[11px] text-muted-foreground">
        {perche ? `Il margine c'è quando tutto è a posto: ${perche}. ` : ""}
        Il costo è quello dei consuntivi nel loro mese (congelato se il mese è chiuso): conducenti e loro spese, non vettura e carburante.
      </p>
    </section>
  );
}

/* ── Il servizio venduto ──────────────────────────────────────────────────── */

function ModuloPrenotazione({ b, setB, conducenti, vedePrezzi, disabilitato, onSubmit, children }: {
  b: BozzaPrenotazione;
  setB: (f: (x: BozzaPrenotazione) => BozzaPrenotazione) => void;
  conducenti: NomeConducente[];
  vedePrezzi: boolean;
  disabilitato: boolean;
  onSubmit: () => void;
  children: React.ReactNode;
}) {
  const imposta = <K extends keyof BozzaPrenotazione>(k: K, v: BozzaPrenotazione[K]) => setB(x => ({ ...x, [k]: v }));
  const testo = (k: "dal" | "al" | "oraInizio" | "oraFine" | "cliente" | "destinazione" | "prezzo", nome: string,
    extra: { placeholder?: string; type?: string; required?: boolean } = {}) => (
    <label className="space-y-1 block">
      <span className={etichetta}>{nome}</span>
      <input className={campo} value={b[k]} onChange={e => imposta(k, e.target.value)} disabled={disabilitato} {...extra} />
    </label>
  );
  const area = (k: "descrizione" | "note", nome: string, placeholder: string) => (
    <label className="space-y-1 block col-span-2 sm:col-span-4">
      <span className={etichetta}>{nome}</span>
      <textarea className={`${campo} h-auto min-h-[3.5rem] py-1.5`} rows={2} maxLength={2000} value={b[k]} placeholder={placeholder}
        onChange={e => imposta(k, e.target.value)} disabled={disabilitato} />
    </label>
  );
  /* i consigliati: i conducenti attivi, più quelli già scelti anche se non lo sono più */
  const scelta = conducenti.filter(c => c.attivo || b.consigliati.includes(c.id));
  const cambia = (id: string, si: boolean) => setB(x => ({ ...x, consigliati: si ? [...x.consigliati, id] : x.consigliati.filter(y => y !== id) }));
  const pieni = b.consigliati.length >= CONSIGLIATI_MASSIMI;

  return (
    <form className="grid grid-cols-2 sm:grid-cols-4 gap-3" onSubmit={e => { e.preventDefault(); onSubmit(); }}>
      {testo("dal", "Giorno", { type: "date", required: true })}
      {testo("oraInizio", "Inizio", { type: "time", required: true })}
      {testo("al", "Fine il (se un altro giorno)", { type: "date" })}
      {testo("oraFine", "Fine", { type: "time", required: true })}
      <div className="col-span-2">{testo("destinazione", "Destinazione", { placeholder: "dove si va", required: true })}</div>
      <div className="col-span-2">{testo("cliente", "Cliente", { placeholder: "chi ha comprato il servizio" })}</div>
      {area("descrizione", "Descrizione del viaggio", "percorso, soste, passeggeri, bagagli…")}
      {area("note", "Note", "per Operations e per chi guida")}
      {vedePrezzi && testo("prezzo", "Prezzo di vendita (€)", { placeholder: "da definire" })}
      <fieldset className={`space-y-1 ${vedePrezzi ? "col-span-2 sm:col-span-3" : "col-span-2 sm:col-span-4"}`}>
        <legend className={etichetta}>Conducenti consigliati ({b.consigliati.length}/{CONSIGLIATI_MASSIMI}) · li assegna Operations</legend>
        <div className="max-h-28 overflow-y-auto rounded-md border border-input px-2 py-1 grid grid-cols-1 sm:grid-cols-2 gap-x-3">
          {scelta.length === 0 && <p className="text-[12px] text-muted-foreground py-1">Nessun conducente in archivio.</p>}
          {scelta.map(c => {
            const si = b.consigliati.includes(c.id);
            return (
              <label key={c.id} className="flex items-center gap-2 text-[12px] py-0.5">
                <input type="checkbox" checked={si} disabled={disabilitato || (!si && pieni)} onChange={e => cambia(c.id, e.target.checked)} />
                {c.nome}{c.attivo ? "" : " (non attivo)"}
              </label>
            );
          })}
        </div>
      </fieldset>
      {children}
    </form>
  );
}

function Dettagli({ p, vedePrezzi }: { p: PrenotazioneNcc; vedePrezzi: boolean }) {
  const riga = (nome: string, valore: React.ReactNode) => (
    <div className="contents">
      <dt className="text-muted-foreground">{nome}</dt>
      <dd className="whitespace-pre-line break-words">{valore || "—"}</dd>
    </div>
  );
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[12px]">
      {riga("Orario", orarioPrenotazione(p))}
      {riga("Destinazione", p.destinazione)}
      {riga("Cliente", p.cliente)}
      {riga("Descrizione", p.descrizione)}
      {riga("Note", p.note)}
      {riga("Consigliati", p.conducentiConsigliati.map(c => c.nome).join(", "))}
      {vedePrezzi && riga("Prezzo di vendita", p.prezzo === null ? "da definire" : euro(p.prezzo))}
    </dl>
  );
}

/* ── Gli incarichi ────────────────────────────────────────────────────────── */

interface BozzaIncarico { conducenteId: string; vettura: string; nota: string }
const VUOTO: BozzaIncarico = { conducenteId: "", vettura: "", nota: "" };

function Incarichi({ p, opera, contabile, conducenti, vetture, onFatto, onConsuntivo }: {
  p: PrenotazioneNcc; opera: boolean; contabile: boolean; conducenti: NomeConducente[]; vetture: VetturaNcc[];
  onFatto: () => Promise<unknown>; onConsuntivo: (i: IncaricoNcc) => void;
}) {
  const [nuovo, setNuovo] = useState<BozzaIncarico>(VUOTO);
  const [inModifica, setInModifica] = useState<string | null>(null);
  useEffect(() => { setNuovo(VUOTO); setInModifica(null); }, [p.id]);

  const corpo = (x: BozzaIncarico) => JSON.stringify({ conducenteId: x.conducenteId, vettura: x.vettura, nota: x.nota.trim() || null });
  const assegna = useMutation({
    mutationFn: () => {
      if (!nuovo.conducenteId) throw new Error("Scegli il conducente");
      if (!nuovo.vettura.trim()) throw new Error("Scrivi la vettura");
      return apiFetch<Risposta>(`/api/ncc/prenotazioni/${p.id}/incarichi`, { method: "POST", body: corpo(nuovo) });
    },
    onSuccess: async (r) => {
      const mio = r.prenotazione.incarichi.find(i => i.conducenteId === nuovo.conducenteId);
      if (mio?.sovrapposizioni.length) toast.warning(`${mio.conducente} ha già un servizio: ${mio.sovrapposizioni.join("; ")}`);
      else toast.success("Conducente assegnato");
      setNuovo(VUOTO);
      await onFatto();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const modifica = useMutation({
    mutationFn: (x: { id: string; b: BozzaIncarico }) => {
      if (!x.b.vettura.trim()) throw new Error("Scrivi la vettura");
      return apiFetch<Risposta>(`/api/ncc/incarichi/${x.id}`, { method: "PUT", body: corpo(x.b) });
    },
    onSuccess: async () => { toast.success("Incarico aggiornato"); setInModifica(null); await onFatto(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const togli = useMutation({
    mutationFn: (id: string) => apiFetch<Risposta>(`/api/ncc/incarichi/${id}`, { method: "DELETE" }),
    onSuccess: async () => { toast.success("Incarico tolto"); await onFatto(); },
    onError: (e: Error) => toast.error(e.message),
  });

  const assegnati = new Set(p.incarichi.map(i => i.conducenteId));
  const consigliati = new Set(p.conducentiConsigliati.map(c => c.id));
  /* nel menu: prima i consigliati, poi gli altri attivi; mai chi ha già un incarico qui */
  const liberi = conducenti.filter(c => c.attivo && !assegnati.has(c.id))
    .sort((a, b) => Number(consigliati.has(b.id)) - Number(consigliati.has(a.id)) || a.nome.localeCompare(b.nome, "it"));
  const occupato = assegna.isPending || modifica.isPending || togli.isPending;
  const puoAssegnare = opera && p.stato !== "annullata";

  return (
    <section className="space-y-2 border-t border-border/40 pt-3" aria-labelledby="ncc-incarichi">
      <h3 id="ncc-incarichi" className="text-sm font-medium">Incarichi</h3>
      {vetture.length > 0 && (
        <datalist id="ncc-vetture">{vetture.map(v => <option key={v.numero} value={v.numero}>{vetturaLeggibile(v)}</option>)}</datalist>
      )}
      {p.incarichi.length === 0 && <p className="text-[12px] text-muted-foreground">Nessun conducente assegnato.</p>}
      <ul className="space-y-1.5">
        {p.incarichi.map(i => inModifica === i.id ? (
          <RigaInModifica key={i.id} i={i} conducenti={conducenti} assegnati={assegnati} disabilitato={occupato}
            onSalva={b => modifica.mutate({ id: i.id, b })} onAnnulla={() => setInModifica(null)} />
        ) : (
          <li key={i.id} className="rounded-md border border-border/40 px-2.5 py-1.5 text-[12px]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">{i.conducente}</span>
              <span>Vettura {i.vettura}</span>
              {i.nota && <span className="text-muted-foreground">{i.nota}</span>}
              {i.consuntivo && (
                <span className="text-sky-300 inline-flex items-center gap-1">
                  <ClipboardCheck className="w-3.5 h-3.5" /> Consuntivo {consuntivoLeggibile(i.consuntivo)}
                </span>
              )}
              {(opera || (contabile && !i.consuntivo && p.stato !== "annullata")) && (
                <span className="ml-auto flex gap-1.5">
                  {contabile && !i.consuntivo && p.stato !== "annullata" && (
                    <button type="button" className={btnPrimario} disabled={occupato} onClick={() => onConsuntivo(i)}
                      aria-label={`Scrivi il consuntivo di ${i.conducente}`}>
                      <ClipboardCheck className="w-3.5 h-3.5" /> Consuntivo
                    </button>
                  )}
                  {opera && (
                    <>
                      <button type="button" className={btn} disabled={occupato || p.stato === "annullata"} onClick={() => setInModifica(i.id)}
                        aria-label={`Modifica l'incarico di ${i.conducente}`}><Pencil className="w-3.5 h-3.5" /></button>
                      <button type="button" className={btnPericolo} disabled={occupato || !!i.consuntivo} aria-label={`Togli l'incarico di ${i.conducente}`}
                        title={i.consuntivo ? "Ha il consuntivo: non si toglie" : undefined}
                        onClick={() => { if (confirm(`Togliere l'incarico di ${i.conducente}? I documenti allegati restano al servizio.`)) togli.mutate(i.id); }}>
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                </span>
              )}
            </div>
            {i.sovrapposizioni.length > 0 && (
              <p className="mt-1 text-amber-300"><AlertTriangle className="w-3.5 h-3.5 inline -mt-0.5" /> Nello stesso tempo: {i.sovrapposizioni.join("; ")}</p>
            )}
          </li>
        ))}
      </ul>
      {puoAssegnare && (
        <form className="grid grid-cols-2 sm:grid-cols-[2fr_1fr_2fr_auto] gap-2 items-end" onSubmit={e => { e.preventDefault(); assegna.mutate(); }}>
          <label className="space-y-1 block">
            <span className={etichetta}>Conducente</span>
            <select className={campo} value={nuovo.conducenteId} disabled={occupato} onChange={e => setNuovo(x => ({ ...x, conducenteId: e.target.value }))}>
              <option value="">— scegli —</option>
              {liberi.map(c => <option key={c.id} value={c.id}>{c.nome}{consigliati.has(c.id) ? " · consigliato" : ""}</option>)}
            </select>
          </label>
          <label className="space-y-1 block">
            <span className={etichetta}>Vettura</span>
            <input className={campo} list="ncc-vetture" maxLength={40} value={nuovo.vettura} disabled={occupato}
              placeholder="numero o targa" onChange={e => setNuovo(x => ({ ...x, vettura: e.target.value }))} />
          </label>
          <label className="space-y-1 block col-span-2 sm:col-span-1">
            <span className={etichetta}>Nota per il conducente</span>
            <input className={campo} maxLength={500} value={nuovo.nota} disabled={occupato} onChange={e => setNuovo(x => ({ ...x, nota: e.target.value }))} />
          </label>
          <button type="submit" className={btnPrimario} disabled={occupato}>
            {assegna.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5" />} Assegna
          </button>
        </form>
      )}
      {opera && p.stato === "annullata" && <p className="text-[12px] text-muted-foreground">Il servizio è annullato: per assegnarlo, Sales lo riattiva.</p>}
    </section>
  );
}

function RigaInModifica({ i, conducenti, assegnati, disabilitato, onSalva, onAnnulla }: {
  i: IncaricoNcc; conducenti: NomeConducente[]; assegnati: ReadonlySet<string>; disabilitato: boolean;
  onSalva: (b: BozzaIncarico) => void; onAnnulla: () => void;
}) {
  const [b, setB] = useState<BozzaIncarico>({ conducenteId: i.conducenteId, vettura: i.vettura, nota: i.nota ?? "" });
  /* si può passare a un altro conducente attivo senza incarico qui; quello di ora resta anche se non è più attivo.
   * Col consuntivo il conducente non si cambia (lo dice l'API): si correggono vettura e nota */
  const scelta = conducenti.filter(c => c.id === i.conducenteId || (c.attivo && !assegnati.has(c.id)));
  return (
    <li className="rounded-md border border-violet-500/40 px-2.5 py-2">
      <form className="grid grid-cols-2 sm:grid-cols-[2fr_1fr_2fr_auto] gap-2 items-end" onSubmit={e => { e.preventDefault(); onSalva(b); }}>
        <label className="space-y-1 block">
          <span className={etichetta}>Conducente</span>
          <select className={campo} value={b.conducenteId} disabled={disabilitato || !!i.consuntivo} onChange={e => setB(x => ({ ...x, conducenteId: e.target.value }))}>
            {scelta.map(c => <option key={c.id} value={c.id}>{c.nome}{c.attivo ? "" : " (non attivo)"}</option>)}
          </select>
        </label>
        <label className="space-y-1 block">
          <span className={etichetta}>Vettura</span>
          <input className={campo} list="ncc-vetture" maxLength={40} value={b.vettura} disabled={disabilitato} onChange={e => setB(x => ({ ...x, vettura: e.target.value }))} />
        </label>
        <label className="space-y-1 block col-span-2 sm:col-span-1">
          <span className={etichetta}>Nota per il conducente</span>
          <input className={campo} maxLength={500} value={b.nota} disabled={disabilitato} onChange={e => setB(x => ({ ...x, nota: e.target.value }))} />
        </label>
        <span className="flex gap-1.5">
          <button type="submit" className={btnPrimario} disabled={disabilitato} aria-label="Salva l'incarico"><Save className="w-3.5 h-3.5" /></button>
          <button type="button" className={btn} disabled={disabilitato} onClick={onAnnulla} aria-label="Lascia com'era"><X className="w-3.5 h-3.5" /></button>
        </span>
      </form>
    </li>
  );
}

/* ── I documenti ──────────────────────────────────────────────────────────── */

/** Scarica un documento: il PDF arriva come allegato, con il cookie della sessione. */
async function scaricaDocumento(id: string, nome: string): Promise<void> {
  const r = await fetch(`${getApiBase()}/api/ncc/documenti/${id}`, { credentials: "include" });
  if (!r.ok) {
    const corpo = await r.json().catch(() => ({}));
    throw new Error((corpo as { error?: string }).error || `HTTP ${r.status}`);
  }
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Documenti({ p, allega, onFatto }: { p: PrenotazioneNcc; allega: boolean; onFatto: () => Promise<unknown> }) {
  const file = useRef<HTMLInputElement>(null);
  const [scelto, setScelto] = useState<File | null>(null);
  const [perIncarico, setPerIncarico] = useState("");
  useEffect(() => { setScelto(null); setPerIncarico(""); if (file.current) file.current.value = ""; }, [p.id]);
  const nomi = useMemo(() => new Map(p.incarichi.map(i => [i.id, i.conducente])), [p.incarichi]);

  const carica = useMutation({
    mutationFn: () => {
      if (!scelto) throw new Error("Scegli il PDF");
      if (scelto.size > BYTE_MASSIMI_DOCUMENTO) throw new Error("File troppo grande: al massimo 10 MB");
      if (!/\.pdf$/i.test(scelto.name) && scelto.type !== "application/pdf") throw new Error("Serve un PDF");
      const fd = new FormData();
      if (perIncarico) fd.append("incaricoId", perIncarico);
      fd.append("file", scelto, scelto.name);
      return apiFetch<Risposta>(`/api/ncc/prenotazioni/${p.id}/documenti`, { method: "POST", body: fd });
    },
    onSuccess: async () => {
      toast.success("Documento allegato");
      setScelto(null);
      if (file.current) file.current.value = "";
      await onFatto();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const togli = useMutation({
    mutationFn: (id: string) => apiFetch<Risposta>(`/api/ncc/documenti/${id}`, { method: "DELETE" }),
    onSuccess: async () => { toast.success("Documento tolto"); await onFatto(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const [scarico, setScarico] = useState<string | null>(null);
  const scarica = async (id: string, nome: string) => {
    setScarico(id);
    try { await scaricaDocumento(id, nome); } catch (e) { toast.error((e as Error).message); } finally { setScarico(null); }
  };

  return (
    <section className="space-y-2 border-t border-border/40 pt-3" aria-labelledby="ncc-documenti">
      <h3 id="ncc-documenti" className="text-sm font-medium">Documenti</h3>
      {p.documenti.length === 0 && <p className="text-[12px] text-muted-foreground">Nessun documento.</p>}
      <ul className="space-y-1">
        {p.documenti.map(d => (
          <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
            <button type="button" className={btn} disabled={scarico === d.id} onClick={() => scarica(d.id, d.nome)} aria-label={`Scarica ${d.nome}`}>
              {scarico === d.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            </button>
            <span className="break-all">{d.nome}</span>
            <span className="text-muted-foreground">
              {byteLeggibili(d.byte)}{d.incaricoId && nomi.get(d.incaricoId) ? ` · ${nomi.get(d.incaricoId)}` : ""} · {giorno(d.caricatoIl.slice(0, 10))}
            </span>
            {allega && (
              <button type="button" className={`${btnPericolo} ml-auto`} disabled={togli.isPending} aria-label={`Togli ${d.nome}`}
                onClick={() => { if (confirm(`Togliere «${d.nome}»? Non si può tornare indietro.`)) togli.mutate(d.id); }}>
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </li>
        ))}
      </ul>
      {allega && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); carica.mutate(); }}>
          <label className="space-y-1 block">
            <span className={etichetta}>PDF (al massimo 10 MB)</span>
            <input ref={file} type="file" accept="application/pdf,.pdf" className="block text-[12px]" disabled={carica.isPending}
              onChange={e => setScelto(e.target.files?.[0] ?? null)} />
          </label>
          {p.incarichi.length > 0 && (
            <label className="space-y-1 block">
              <span className={etichetta}>Riferito a</span>
              <select className={campo} value={perIncarico} disabled={carica.isPending} onChange={e => setPerIncarico(e.target.value)}>
                <option value="">tutto il servizio</option>
                {p.incarichi.map(i => <option key={i.id} value={i.id}>{i.conducente}</option>)}
              </select>
            </label>
          )}
          <button type="submit" className={btnPrimario} disabled={carica.isPending || !scelto}>
            {carica.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />} Allega
          </button>
        </form>
      )}
    </section>
  );
}
