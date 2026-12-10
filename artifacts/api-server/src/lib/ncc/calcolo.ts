/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — il costo di un servizio di noleggio con conducente
 * ───────────────────────────────────────────────────────────────────────────
 * Funzioni pure: servizi, contratti dei conducenti e parametri dentro, costo
 * voce per voce e avvisi fuori. Nessun database, così lo stesso calcolo serve
 * all'inserimento, all'import dello storico e ai test.
 *
 * Il servizio, nell'ordine in cui si calcola:
 *   1. nastro = fine − inizio. Una fine prima dell'inizio è il giorno dopo
 *      (servizio oltre la mezzanotte). Pre e post turno stanno DENTRO il
 *      nastro, come nel foglio aziendale.
 *   2. lavoro effettivo = pre turno + guida + altre mansioni + post turno
 *      (CCNL art. 26 A a);
 *   3. tempo residuo = nastro − effettivo − pasti (un'ora a pasto non è
 *      lavoro, art. 26 A b). Se è negativo i tempi superano il nastro: è un
 *      errore di inserimento, si mette a zero e si avvisa (il foglio lo
 *      lasciava negativo e il lavoro scendeva sotto la guida);
 *   4. inoperoso = residuo × 15% se la destinazione è nella provincia della
 *      residenza di servizio del conducente, × 40% fuori (art. 26 A c).
 *      Destinazione sconosciuta: 40% e un avviso; conducente senza residenza
 *      scelta: la provincia della sede, e un avviso;
 *   5. lavoro = effettivo + inoperoso, pagato alla tariffa oraria;
 *   6. maggiorazioni (art. 28): notturno 22–6, festivo nei giorni dell'art.
 *      29. Non si sommano: vale la più alta (art. 28 c. 6). Il lavoro si
 *      distribuisce sulle fasce in proporzione al nastro che vi cade, minuto
 *      per minuto, anche a cavallo della mezzanotte e di un giorno festivo;
 *   7. part-time: il lavoro della GIORNATA oltre la sua quota della giornata
 *      a tempo pieno (percentuale × 6h40, 40 ore su 6 giorni) è
 *      supplementare, +10% (art. 20 c. 6), attribuito ai servizi dall'ultimo
 *      in poi. Anche il 10% non si somma: dove c'è già una maggiorazione più
 *      alta, è assorbito;
 *   8. indennità di noleggio a fasce di nastro, trasferta a chi ha la
 *      residenza di servizio fuori sede, pasto con ricevuta fino al massimo,
 *      altre spese con ricevuta: regole aziendali, per servizio.
 *
 * Le giornate di un viaggio di più giorni (senza orari, la partenza e il
 * rientro compresi) seguono l'art. 26 A: 6h40 convenzionali di lavoro, più 4
 * quote orarie al +20% a compenso di tutto l'eccedente; festivo se il giorno
 * lo è. Indennità di noleggio della giornata, trasferta e pasto come per un
 * servizio; niente inoperoso né ore supplementari.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { giornoDopo, giornoFestivo, minutiPartTime, parametriDelGiorno, type ConducenteNcc, type ParametriNcc } from "./regole";

export interface ServizioNcc {
  id: string;
  /** giorno di inizio, «YYYY-MM-DD» */
  data: string;
  conducenteId: string;
  /**
   * sigla della provincia della destinazione; null = non riconosciuta. Per
   * una destinazione multipla, quella riconosciuta rispetto alla provincia
   * della residenza del conducente (luoghi.ts)
   */
  provinciaDestinazione: string | null;
  /** minuti dalla mezzanotte; una fine ≤ inizio è il giorno dopo */
  inizio: number;
  fine: number;
  preTurno: number;
  guida: number;
  altreMansioni: number;
  postTurno: number;
  /** pasti consumati nel nastro (non sono lavoro) */
  pasti: number;
  /** importo della ricevuta del pasto; null o 0 = nessuna ricevuta */
  pastoRicevuta: number | null;
  /** altre spese documentate (pedaggi, parcheggi…), rimborsate per intero */
  speseConRicevuta: number;
  /** giornata di un viaggio di più giorni: niente orari, lavoro convenzionale (art. 26 A) */
  giornataViaggio?: boolean;
}

export interface CostoServizio {
  servizioId: string;
  /** l'insieme di parametri usato (la sua data di validità); null = nessuno in vigore */
  parametriDal: string | null;
  minuti: {
    nastro: number;
    effettivo: number;
    pasti: number;
    inoperoso: number;
    lavoro: number;
    /** lavoro che cade in fascia notturna (feriale), festiva (diurna) e festiva notturna */
    notturno: number;
    festivo: number;
    festivoNotturno: number;
    supplementari: number;
  };
  euro: {
    ordinario: number;
    maggiorazioni: number;
    supplementari: number;
    /** quote orarie maggiorate della giornata di viaggio (art. 26 A) */
    quoteViaggio: number;
    indennitaNoleggio: number;
    trasferta: number;
    pasto: number;
    spese: number;
    /** costo del servizio */
    totale: number;
  };
  avvisi: string[];
}

const euro = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const min1 = (x: number) => Math.round(x * 10) / 10;

/** Minuti del nastro per fascia: diurno feriale, notturno feriale, festivo diurno, festivo notturno. */
function fasce(s: ServizioNcc, p: ParametriNcc, nastro: number) {
  const out = { diurno: 0, notturno: 0, festivo: 0, festivoNotturno: 0 };
  const dopo = giornoDopo(s.data);
  const festOggi = giornoFestivo(s.data, p.patrono), festDomani = giornoFestivo(dopo, p.patrono);
  const notte = (t: number) => p.notturnoDalle > p.notturnoAlle
    ? t >= p.notturnoDalle || t < p.notturnoAlle
    : t >= p.notturnoDalle && t < p.notturnoAlle;
  for (let m = 0; m < nastro; m++) {
    const assoluto = s.inizio + m;
    const fest = assoluto >= 1440 ? festDomani : festOggi;
    const n = notte(assoluto % 1440);
    if (fest && n) out.festivoNotturno++;
    else if (fest) out.festivo++;
    else if (n) out.notturno++;
    else out.diurno++;
  }
  return out;
}

/** La provincia che vale «in provincia» per l'inoperoso del conducente: la sua residenza di servizio, o la sede. */
export function provinciaDiRiferimento(c: ConducenteNcc | undefined, p: ParametriNcc): string {
  return c?.provinciaResidenza || p.provinciaSede;
}

function indennitaNoleggio(p: ParametriNcc, nastroMin: number): number {
  const ore = nastroMin / 60;
  for (const f of p.indennitaNoleggio) if (f.finoOre === null || ore <= f.finoOre + 1e-9) return f.euro;
  return p.indennitaNoleggio[p.indennitaNoleggio.length - 1]?.euro ?? 0;
}

/**
 * Il costo di ogni servizio. I servizi dello stesso conducente nello stesso
 * giorno si calcolano insieme, per le ore supplementari del part-time.
 */
export function calcolaServizi(
  servizi: readonly ServizioNcc[],
  conducenti: ReadonlyMap<string, ConducenteNcc>,
  parametri: readonly ParametriNcc[],
): CostoServizio[] {
  type Parziale = { s: ServizioNcc; p: ParametriNcc | null; c: ConducenteNcc | undefined; r: CostoServizio; fr: ReturnType<typeof fasce> | null };
  const parziali: Parziale[] = servizi.map(s => {
    const p = parametriDelGiorno(parametri as ParametriNcc[], s.data);
    const c = conducenti.get(s.conducenteId);
    const avvisi: string[] = [];
    const r: CostoServizio = {
      servizioId: s.id, parametriDal: p?.validoDal ?? null,
      minuti: { nastro: 0, effettivo: 0, pasti: 0, inoperoso: 0, lavoro: 0, notturno: 0, festivo: 0, festivoNotturno: 0, supplementari: 0 },
      euro: { ordinario: 0, maggiorazioni: 0, supplementari: 0, quoteViaggio: 0, indennitaNoleggio: 0, trasferta: 0, pasto: 0, spese: 0, totale: 0 },
      avvisi,
    };
    if (!p) { avvisi.push(`nessuna tariffa in vigore il ${s.data}`); return { s, p, c, r, fr: null }; }
    if (!c) avvisi.push("conducente sconosciuto: niente trasferta né ore supplementari");
    if (s.giornataViaggio) {
      const lavoro = p.giornataViaggio.minutiConvenzionali;
      const fest = giornoFestivo(s.data, p.patrono);
      r.minuti = { nastro: 0, effettivo: lavoro, pasti: 0, inoperoso: 0, lavoro, notturno: 0, festivo: fest ? lavoro : 0, festivoNotturno: 0, supplementari: 0 };
      return { s, p, c, r, fr: null };
    }
    const nastro = s.fine === s.inizio ? 0 : s.fine > s.inizio ? s.fine - s.inizio : s.fine + 1440 - s.inizio;
    if (nastro === 0) avvisi.push("inizio e fine uguali: servizio senza durata");
    const effettivo = s.preTurno + s.guida + s.altreMansioni + s.postTurno;
    const pasti = Math.max(0, s.pasti) * p.minutiPerPasto;
    let residuo = nastro - effettivo - pasti;
    if (residuo < 0) {
      avvisi.push(`i tempi (${Math.round(effettivo + pasti)}′) superano il nastro (${nastro}′): da controllare`);
      residuo = 0;
    }
    /* «in provincia»: quella della residenza di servizio del conducente (art. 26 A c) */
    const riferimento = provinciaDiRiferimento(c, p);
    if (c && !c.provinciaResidenza) avvisi.push("residenza di servizio da scegliere: inoperoso sulla provincia della sede");
    let quota = p.inoperosoFuoriProvincia;
    if (!s.provinciaDestinazione) avvisi.push("provincia della destinazione sconosciuta: inoperoso come fuori provincia");
    else if (s.provinciaDestinazione === riferimento) quota = p.inoperosoInProvincia;
    const inoperoso = residuo * quota;
    const lavoro = effettivo + inoperoso;
    const fr = nastro > 0 ? fasce(s, p, nastro) : null;
    const quotaDi = (n: number) => (nastro > 0 ? n / nastro : 0);
    r.minuti = {
      nastro, effettivo, pasti, inoperoso, lavoro,
      notturno: fr ? lavoro * quotaDi(fr.notturno) : 0,
      festivo: fr ? lavoro * quotaDi(fr.festivo) : 0,
      festivoNotturno: fr ? lavoro * quotaDi(fr.festivoNotturno) : 0,
      supplementari: 0,
    };
    return { s, p, c, r, fr };
  });

  /* ore supplementari: per conducente part-time e giorno, dall'ultimo servizio indietro */
  const perGiornata = new Map<string, Parziale[]>();
  for (const x of parziali) {
    if (!x.p || !x.c?.percentualePartTime || x.s.giornataViaggio) continue;
    const k = `${x.s.conducenteId}|${x.s.data}`;
    (perGiornata.get(k) ?? perGiornata.set(k, []).get(k)!).push(x);
  }
  for (const giornata of perGiornata.values()) {
    const soglia = minutiPartTime(giornata[0].c!.percentualePartTime!);
    const totale = giornata.reduce((t, x) => t + x.r.minuti.lavoro, 0);
    let eccedenza = Math.max(0, totale - soglia);
    for (const x of [...giornata].sort((a, b) => b.s.inizio - a.s.inizio)) {
      if (eccedenza <= 0) break;
      const qui = Math.min(eccedenza, x.r.minuti.lavoro);
      x.r.minuti.supplementari = qui;
      eccedenza -= qui;
    }
  }

  for (const { s, p, c, r, fr } of parziali) {
    if (!p) continue;
    const m = r.minuti;
    const tMin = p.tariffaOraria / 60;
    const pctFN = Math.max(p.maggiorazioneFestivo, p.maggiorazioneNotturno);
    const maggiorazioni = tMin * (m.notturno * p.maggiorazioneNotturno + m.festivo * p.maggiorazioneFestivo + m.festivoNotturno * pctFN);
    /* il 10% supplementare solo dove supera la maggiorazione di fascia (non cumulabili) */
    let supplementari = 0;
    if (m.supplementari > 0 && fr && m.nastro > 0) {
      const sp = p.maggiorazioneSupplementare;
      const extra = (n: number, pct: number) => (n / m.nastro) * Math.max(0, sp - pct);
      supplementari = tMin * m.supplementari * (extra(fr.diurno, 0) + extra(fr.notturno, p.maggiorazioneNotturno)
        + extra(fr.festivo, p.maggiorazioneFestivo) + extra(fr.festivoNotturno, pctFN));
    }
    const gv = s.giornataViaggio ? p.giornataViaggio : null;
    const quoteViaggio = gv ? gv.quoteOrarie * p.tariffaOraria * (1 + gv.maggiorazioneQuote) : 0;
    const pasto = s.pastoRicevuta && s.pastoRicevuta > 0 ? Math.min(s.pastoRicevuta, p.pastoMassimo) : 0;
    if (s.pastoRicevuta && s.pastoRicevuta > p.pastoMassimo) r.avvisi.push(`pasto oltre il massimo: rimborsati ${p.pastoMassimo} € su ${s.pastoRicevuta} €`);
    const e = {
      ordinario: euro(tMin * m.lavoro),
      maggiorazioni: euro(maggiorazioni),
      supplementari: euro(supplementari),
      quoteViaggio: euro(quoteViaggio),
      indennitaNoleggio: gv ? gv.indennitaNoleggio : m.nastro > 0 ? indennitaNoleggio(p, m.nastro) : 0,
      trasferta: c?.residenzaFuoriSede ? p.trasferta : 0,
      pasto: euro(pasto),
      spese: euro(Math.max(0, s.speseConRicevuta || 0)),
    };
    const totale = euro(e.ordinario + e.maggiorazioni + e.supplementari + e.quoteViaggio + e.indennitaNoleggio + e.trasferta + e.pasto + e.spese);
    r.euro = { ...e, totale };
    for (const k of Object.keys(m) as (keyof typeof m)[]) m[k] = min1(m[k]);
  }
  return parziali.map(x => x.r);
}
