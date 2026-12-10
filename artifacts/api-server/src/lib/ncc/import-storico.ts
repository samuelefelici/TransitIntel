/**
 * ═══════════════════════════════════════════════════════════════════════════
 * NCC — lo storico dal foglio aziendale (un foglio per mese)
 * ───────────────────────────────────────────────────────────────────────────
 * Parte pura dell'import: dalle righe dei fogli ai servizi, senza database.
 *
 * Il foglio è cambiato più volte (colonne aggiunte, spostate, rinominate:
 * «Operatotre», «Posto turno», «PR»): le colonne si trovano per NOME, con i
 * sinonimi visti, non per posizione. Una riga è un servizio se ha una data e
 * un operatore; i riepiloghi in fondo al foglio (nomi senza data) e le righe
 * di modello vuote restano fuori.
 *
 * Dal foglio si prendono solo i DATI (chi, quando, dove, i tempi, le spese)
 * e il costo che il foglio mostrava, per confrontarlo: tutto il resto lo
 * ricalcola calcolo.ts. Le formule del foglio non si leggono: erano la causa
 * degli errori (tariffe lette da celle sbagliate, #RIF!, riepiloghi corti).
 *
 * Gli operatori scritti in modi diversi («Autru»/«Autrù») si uniscono per
 * chiave; quelli simili ma non uguali («Pisa Riccardo»/«Pisa Ruccardo») si
 * propongono, non si uniscono da soli.
 * ═══════════════════════════════════════════════════════════════════════════
 */
import type { FoglioLetto } from "../xlsx-leggi";
import { chiave } from "./luoghi";

export interface RigaStorico {
  foglio: string;
  /** riga nel foglio, da 1 come in Excel */
  riga: number;
  data: string;
  operatore: string;
  operatoreChiave: string;
  destinazione: string;
  inizio: number;
  fine: number;
  preTurno: number;
  guida: number;
  altreMansioni: number;
  postTurno: number;
  speseConRicevuta: number;
  speseSenzaRicevuta: number;
  /** il costo che il foglio mostrava; null = errore di Excel o cella vuota */
  costoFoglio: number | null;
  aziendaFatturatrice: string | null;
  /** la colonna di controllo («Check …») se c'era */
  verifica: string | null;
  /** riga senza orari: una giornata di un viaggio di più giorni */
  giornataViaggio: boolean;
}

export interface LetturaStorico {
  righe: RigaStorico[];
  /** fogli saltati e perché (vuoti, senza intestazione, elenchi di servizio) */
  saltati: { foglio: string; motivo: string }[];
  /** righe con data e operatore ma tempi illeggibili */
  scartate: { foglio: string; riga: number; motivo: string }[];
  /** operatori: chiave → varianti viste e servizi */
  operatori: { chiave: string; varianti: string[]; servizi: number }[];
  /** coppie di operatori dai nomi molto simili, da unire solo se l'operatore conferma */
  simili: { a: string; b: string }[];
}

/** I nomi di colonna visti nei fogli, ridotti a chiave, per campo. */
const SINONIMI: Record<string, string[]> = {
  data: ["data"],
  operatore: ["operatore", "operatotre", "conducente", "autista"],
  destinazione: ["destinazione"],
  inizio: ["inizio", "orario inizio"],
  fine: ["fine", "orario fine"],
  preTurno: ["pre turno"],
  guida: ["guida", "tempo guida"],
  altreMansioni: ["altre mansioni", "tempo altre mansioni"],
  postTurno: ["post turno", "posto turno"],
  speseConRicevuta: ["rimborsi tracciati", "spese tracciate", "rimborsi"],
  speseSenzaRicevuta: ["rimborsi non tracciati", "spese non tracciate"],
  costo: ["costo"],
  azienda: ["azienda fatturatrice del servizio"],
};

/** Il campo di una colonna, dal suo titolo. «Check …» è la colonna di controllo. */
function campoDi(titolo: string): string | null {
  const k = chiave(titolo);
  if (!k) return null;
  if (k.startsWith("ceck") || k.startsWith("check")) return "verifica";
  for (const [campo, nomi] of Object.entries(SINONIMI)) if (nomi.includes(k)) return campo;
  return null;
}

/** Data seriale di Excel (sistema 1900) → «YYYY-MM-DD»; testo «gg/mm/aaaa» o ISO accettati. */
function data(v: string | null): string | null {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 30_000 && n < 80_000) {
    return new Date(Math.round((n - 25_569) * 86_400_000)).toISOString().slice(0, 10);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const it = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v.trim());
  if (it) return `${it[3]}-${it[2].padStart(2, "0")}-${it[1].padStart(2, "0")}`;
  return null;
}

/** Ora o durata: frazione di giorno (come la salva Excel) o «hh:mm» → minuti. */
function minuti(v: string | null): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n >= 0 && n < 2 ? Math.round(n * 1440) : null;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(v.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function importo(v: string | null): number {
  if (!v) return 0;
  const n = Number(v.replace(/€/g, "").replace(/\s/g, "").replace(/\.(?=\d{3}\b)/g, "").replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Distanza di modifica fra due stringhe corte (nomi). */
function distanza(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/** I servizi di tutti i fogli mensili. */
export function leggiStorico(fogli: readonly FoglioLetto[]): LetturaStorico {
  const righe: RigaStorico[] = [];
  const saltati: LetturaStorico["saltati"] = [];
  const scartate: LetturaStorico["scartate"] = [];
  for (const f of fogli) {
    if (f.nascosto) { saltati.push({ foglio: f.nome, motivo: "foglio nascosto (elenchi di servizio)" }); continue; }
    const titoli = f.righe[0] ?? [];
    const col = new Map<string, number>();
    titoli.forEach((t, i) => {
      const c = t ? campoDi(t) : null;
      if (c && !col.has(c)) col.set(c, i);
    });
    /* «Costo» c'è una volta sola; «Lavoro» e «Trasferta» due (ore ed euro): non servono */
    const essenziali = ["data", "operatore", "inizio", "fine"];
    const mancano = essenziali.filter(c => !col.has(c));
    if (mancano.length) {
      saltati.push({ foglio: f.nome, motivo: f.righe.length <= 1 ? "foglio vuoto" : `mancano le colonne: ${mancano.join(", ")}` });
      continue;
    }
    const cella = (r: Array<string | null>, campo: string) => {
      const i = col.get(campo);
      return i === undefined ? null : (r[i] ?? null);
    };
    for (let i = 1; i < f.righe.length; i++) {
      const r = f.righe[i] ?? [];
      const giorno = data(cella(r, "data"));
      const op = (cella(r, "operatore") ?? "").replace(/\s+/g, " ").trim();
      if (!giorno || !op) continue;
      const inizio = minuti(cella(r, "inizio"));
      let fine = minuti(cella(r, "fine"));
      /* senza né inizio né fine: è una giornata di un viaggio di più giorni (Milano, febbraio 2026) */
      const giornataViaggio = cella(r, "inizio") === null && cella(r, "fine") === null;
      if (!giornataViaggio && (inizio === null || fine === null || inizio >= 1440 || fine >= 2880)) {
        scartate.push({ foglio: f.nome, riga: i + 1, motivo: "orario di inizio o di fine illeggibile" });
        continue;
      }
      /* dopo la mezzanotte il foglio scrive «24:20», «26:00»: è il giorno dopo,
       * e calcolo.ts lo riconosce da una fine che precede l'inizio */
      if (fine !== null && fine >= 1440) fine -= 1440;
      const costo = cella(r, "costo");
      const costoN = costo === null ? null : Number(costo);
      righe.push({
        foglio: f.nome, riga: i + 1, data: giorno, operatore: op, operatoreChiave: chiave(op),
        destinazione: (cella(r, "destinazione") ?? "").trim(),
        inizio: inizio ?? 0, fine: fine ?? 0,
        preTurno: minuti(cella(r, "preTurno")) ?? 0,
        guida: minuti(cella(r, "guida")) ?? 0,
        altreMansioni: minuti(cella(r, "altreMansioni")) ?? 0,
        postTurno: minuti(cella(r, "postTurno")) ?? 0,
        speseConRicevuta: importo(cella(r, "speseConRicevuta")),
        speseSenzaRicevuta: importo(cella(r, "speseSenzaRicevuta")),
        costoFoglio: costoN !== null && Number.isFinite(costoN) ? costoN : null,
        aziendaFatturatrice: cella(r, "azienda")?.trim() || null,
        verifica: cella(r, "verifica")?.trim() || null,
        giornataViaggio,
      });
    }
  }
  const perChiave = new Map<string, { varianti: Set<string>; servizi: number }>();
  for (const r of righe) {
    const x = perChiave.get(r.operatoreChiave) ?? { varianti: new Set<string>(), servizi: 0 };
    x.varianti.add(r.operatore); x.servizi++;
    perChiave.set(r.operatoreChiave, x);
  }
  const operatori = [...perChiave].map(([k, x]) => ({ chiave: k, varianti: [...x.varianti].sort(), servizi: x.servizi }))
    .sort((a, b) => a.chiave.localeCompare(b.chiave));
  const simili: LetturaStorico["simili"] = [];
  for (let i = 0; i < operatori.length; i++) {
    for (let j = i + 1; j < operatori.length; j++) {
      const a = operatori[i].chiave, b = operatori[j].chiave;
      if (Math.abs(a.length - b.length) <= 2 && distanza(a, b) <= 2) simili.push({ a: operatori[i].varianti[0], b: operatori[j].varianti[0] });
    }
  }
  return { righe, saltati, scartate, operatori, simili };
}
