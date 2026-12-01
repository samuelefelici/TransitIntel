"""LA RELAZIONE UFFICIALE DEL PROGRAMMA DI ESERCIZIO.

Il documento che esce dall'azienda: compatto, a grafici, in un ordine che segue
il ragionamento di chi lo legge. La prima pagina e' un cruscotto (i numeri che
contano: costi, vetture, turni guida, lavoro, carico); poi
  1. la domanda: chi abita e che cosa c'e' lungo la rete;
  2. le linee e i loro tempi di percorrenza nella giornata;
  3. i punti di scambio e le coincidenze;
  4. come si distribuiscono le corse nelle ore;
  5. i turni macchina e i turni guida (e i conti del piano);
  6. l'assegnazione delle vetture, per la centrale operativa;
  7. i cambi in linea, sulla mappa e nello schema;
e una nota breve sul metodo. Il titolo e' il nome del progetto col giorno.

I mattoni (numeri, schemi dei cambi, carico, coincidenze) sono quelli di
report_builder: qui si sceglie che cosa mostrare e in che ordine, con i
grafici di report_grafici. I colori seguono una regola sola, scritta qui sotto
accanto alle costanti: una tinta, un significato.
"""
from __future__ import annotations

import base64
import datetime as _dt
import math
import os
import re
from collections import Counter, defaultdict

import carico_turni as ct
import report_builder as rb
import report_charts as rc
import report_grafici as rg
from report_charts import esc, fmt_eur, fmt_n, hm

# ── I colori: una tinta, un significato ─────────────────────────────────────
# Ogni colore del documento dice una cosa sola, sempre la stessa.
#  · PARTI (TEMA): le tre parti del documento hanno il colore del loro marchio
#    (analisi: Cerbero, blu; pianificazione: Planning Studio, viola; turni:
#    Scheduling Engine, arancio). Sta solo sulla cornice: testata del capitolo,
#    filetto delle card, titoletti. Mai sui dati.
#  · DATI: due colori fissi in tutto il documento, VETTURE e CONDUCENTI (con le
#    loro sfumature quando servono piu' voci dello stesso dato); CORSE, neutro,
#    per i conteggi di corse sullo sfondo; GENERICO per le grandezze di una
#    serie sola (abitanti, pendolari).
#  · STATI: BUONO, ATTENZIONE e CRITICO solo per dire com'e' andata, sempre con
#    la parola accanto: il colore da solo non basta a chi confonde rosso e verde.
#  · LINEE: il colore con cui l'azienda le pubblica, nei bollini; per tratti e
#    punti la variante di rc.colore_tratto se sul bianco non si vede.
#  · L'arancio del marchio <sf/> (ARANCIO) sta solo a pie' di pagina.
# Nessun colore di TEMA coincide con un colore di stato (c'e' un test). L'insieme
# DATI + STATI e' validato per chi non distingue i colori (deutan, protan).
ARANCIO = "#eb5200"
INCHIOSTRO = "#1c1712"
TEMA = {
    "analisi": "#1059a2",          # copertina, cruscotto, cap. 1 (Cerbero)
    "pianificazione": "#6e22a6",   # cap. 2, 3 e 4 (Planning Studio)
    "turni": "#c2410c",            # cap. 5, 6 e 7 (Scheduling Engine)
    "metodo": "#44403c",           # nota di metodo
}
MARCHI = {"analisi": ("logo-analisi.png", "Transportation Management"),
          "pianificazione": ("logo-pianificazione.png", "Planning Studio"),
          "turni": ("logo-turni.png", "Scheduling Engine")}
VETTURE, CONDUCENTI = "#4338ca", "#0891b2"
# le sfumature dei conducenti, dalla piu' scura: voci di costo, tipi di turno,
# turni che si alternano sulla stessa vettura (col testo bianco sopra, le prime due)
CONDUCENTI_SFUMATURE = ("#0e7490", "#0891b2", "#22d3ee", "#a5f3fc", "#155e75", "#67e8f9")
CORSE, GENERICO = "#d6d3d1", "#57534e"
BUONO, ATTENZIONE, CRITICO = "#15803d", "#b45309", "#b91c1c"

TOC = [("cruscotto", "Cruscotto"), ("domanda", "1. Domanda e territorio"),
       ("linee", "2. Linee, percorsi e tempi di percorrenza"), ("scambi", "3. Punti di scambio e coincidenze"),
       ("distribuzione", "4. Le corse nella giornata"), ("turni", "5. Turni macchina e turni guida"),
       ("vetture", "6. Assegnazione delle vetture"), ("cambi", "7. Cambi in linea"), ("metodo", "Nota di metodo")]

# Le larghezze di stampa dei grafici, in px CSS. L'area utile di un A4 coi
# margini di @page e' 188 mm = 710,6 px; la card della figura ne toglie 26
# (bordo e margine interno), il posto in una colonna di .due la meta' meno
# lo spazio fra le due, un pannello delle percorrenze un terzo. Un grafico
# disegnato alla sua larghezza si stampa 1:1 (in CSS e' largo il 100% del suo
# posto): le sue unita' sono px, e TESTO_MIN = 9,5 unita' = 7,1 pt, il minimo
# che si legge su carta (vedi _testo_minimo).
LARGO, META, TERZO = 684, 324, 222
# una linea ha il suo pannello ora per ora se la durata delle corse cambia
# di almeno tanti minuti nella giornata; sotto, la percorrenza e' costante
VARIAZIONE_MIN = 3
TESTO_MIN = 9.5

_ASSETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets")
_cache_img: dict[str, str] = {}


def _immagine(nome: str, mime: str = "image/png") -> str:
    """Un file di scripts/assets come data URI (il documento non dipende dalla rete)."""
    if nome not in _cache_img:
        try:
            with open(os.path.join(_ASSETS, nome), "rb") as f:
                _cache_img[nome] = f"data:{mime};base64," + base64.b64encode(f.read()).decode("ascii")
        except OSError:
            _cache_img[nome] = ""
    return _cache_img[nome]


def marchio_parte(parte: str, classe: str = "marchio-c") -> str:
    """Il marchio di una parte del documento: Cerbero nel colore della parte e,
    sotto, il nome del modulo in testo vero (nei file la scritta era bianca, per
    i fondi scuri, e sul foglio spariva)."""
    if parte not in MARCHI:
        return ""
    file, nome = MARCHI[parte]
    uri = _immagine(file)
    img = f'<img src="{uri}" alt="Cerbero" class="m-logo">' if uri else '<b class="m-logo-t">CERBERO</b>'
    return f'<div class="{classe}" style="--tema:{TEMA[parte]}">{img}<span class="m-sotto">{esc(nome)}</span></div>'


def marchio_sf() -> str:
    """Il marchio <sf/> com'e' su samuelefelici.com: monospazio nero pieno, le
    parentesi nell'arancio del marchio, una barretta sotto."""
    return ('<div class="marchio-sf" aria-label="Samuele Felici"><span class="sf">'
            '<span class="sf-k">&lt;</span>sf<span class="sf-k">/&gt;</span></span>'
            '<span class="sf-barra"></span><span class="sf-sito">samuelefelici.com</span></div>')


# ═══════════════════════════════════════════════════════════════
#  DATI
# ═══════════════════════════════════════════════════════════════

def _g(d, *p, default=None):
    return rb.g(d, *p, default=default)


def colori_linee(d: dict) -> dict[str, str]:
    """Il colore di ogni linea (per nome), quello del Planning Studio o della tavolozza."""
    out = {}
    for ln in _g(d, "network", "lines", default=[]) or []:
        if isinstance(ln, dict) and ln.get("name"):
            out[str(ln["name"])] = rb.colore_linea(ln.get("color"), ln.get("name"))[0]
    return out


def colore_di(colori: dict, linea) -> str:
    return colori.get(str(linea)) or rb.colore_linea(None, linea)[0]


def bollino(linea, colori: dict) -> str:
    """Il numero della linea nel suo colore ufficiale; se il colore e' chiaro
    (giallo, celeste) un bordo di 1 px piu' scuro lo stacca dal foglio."""
    sf, tx = rb.colore_linea(colori.get(str(linea)), linea)
    bordo = rg.bordo_bollino(sf)
    extra = f";box-shadow:inset 0 0 0 1px {bordo}" if bordo else ""
    return f'<span class="bl" style="background:{sf};color:{tx}{extra}">{esc(linea)}</span>'


def corse_di_servizio(d: dict) -> list[dict]:
    """Le corse di linea del piano, una volta sola ciascuna, con la vettura."""
    out, visti = [], set()
    for v in _g(d, "final", "vsp", "vehicleShifts", default=[]) or []:
        for t in v.get("trips") or []:
            if (t.get("type") or "trip") != "trip" or t.get("departureMin") is None or t.get("arrivalMin") is None:
                continue
            k = t.get("tripId") or (t.get("routeName"), t.get("departureMin"), t.get("firstStopName"))
            if k in visti:
                continue
            visti.add(k)
            out.append({**t, "vehicleId": t.get("vehicleId") or v.get("vehicleId")})
    if out:
        return out
    for x in _g(d, "final", "crew", "driverShifts", default=[]) or []:
        for p in x.get("riprese") or []:
            for t in p.get("trips") or []:
                k = t.get("tripId") or (t.get("routeName"), t.get("departureMin"), t.get("firstStopName"))
                if k in visti or t.get("departureMin") is None:
                    continue
                visti.add(k)
                out.append(t)
    return out


def ore_del_giorno(corse: list[dict]) -> list[int]:
    if not corse:
        return []
    h0 = min(int(t["departureMin"]) for t in corse) // 60
    h1 = max(int(t["arrivalMin"]) for t in corse) // 60
    return list(range(h0, h1 + 1))


def _numerati(cambi: list[dict]) -> list[dict]:
    """I cambi numerati da 1 in ordine di ora, senza buchi. report_builder li
    numera tutti insieme (in linea e in deposito), e i cambi in linea finivano
    3, 5, 7, 8…: qui ogni elenco ha la sua numerazione, la stessa nello schema e
    nella tabella."""
    ordinati = sorted(cambi, key=lambda c: (c["at"], str(c["vettura"])))
    return [{**c, "n": i + 1} for i, c in enumerate(ordinati)]


def in_servizio_per_ora(intervalli: list[tuple[int, int]], ore: list[int]) -> list[int]:
    return [sum(1 for a, b in intervalli if a <= h * 60 + 30 < b) for h in ore]


def numeri(d: dict) -> dict:
    """Tutti i numeri del cruscotto, in un posto solo."""
    vm = _g(d, "final", "vsp", "metrics", default={}) or {}
    vs = _g(d, "final", "vsp", "vehicleShifts", default=[]) or []
    ds = _g(d, "final", "crew", "driverShifts", default=[]) or []
    cs = _g(d, "final", "crew", "summary", default={}) or {}
    st = rb.crew_stats(ds)
    eco = rb.economia(d)
    vcost = rb.vehicle_cost_net(d)
    ccost = float(cs.get("totalDailyCost") or st["cost"] or 0)
    corse = corse_di_servizio(d)
    km_linea = (eco["kmLinea"] if eco and eco["kmLinea"] > 0 else float(vm.get("totalServiceKm") or 0))
    pv = rb.programma_vetture(d)
    km_vuoto = pv["kmVuoto"]
    nastro_v = [int(v.get("endMin") or 0) - int(v.get("startMin") or 0) for v in vs if v.get("endMin") is not None]
    servizio_v = sum(int(v.get("totalServiceMin") or 0) for v in vs) or sum(int(t["arrivalMin"]) - int(t["departureMin"]) for t in corse)
    ore = ore_del_giorno(corse)
    vett_ora = in_servizio_per_ora([(int(v.get("startMin") or 0), int(v.get("endMin") or 0)) for v in vs], ore)
    cond_ora = in_servizio_per_ora([(int(x.get("nastroStartMin") or 0), int(x.get("nastroEndMin") or 0)) for x in ds
                                    if x.get("nastroStartMin") is not None], ore)
    corse_ora = [sum(1 for t in corse if int(t["departureMin"]) // 60 == h) for h in ore]
    cambi = rb.cambi_del_piano(d) if rb.handovers_del_piano(d) is not None else []
    car = ct.carico_del_piano(ds)
    return {
        "vm": vm, "vs": vs, "ds": ds, "cs": cs, "st": st, "eco": eco, "corse": corse,
        "costoVetture": vcost, "costoGuida": ccost, "costo": vcost + ccost,
        "nCorse": int(vm.get("totalTrips") or len(corse)), "nLinee": len({t.get("routeName") for t in corse}) or len(_g(d, "network", "lines", default=[]) or []),
        "kmLinea": km_linea, "kmVuoto": km_vuoto, "quotaVuoto": km_vuoto / (km_linea + km_vuoto) if km_linea + km_vuoto > 0 else None,
        "vetture": pv["vetture"], "vettureRitoccate": pv["modificato"] and pv["costoTariffe"] is not None,
        "nastroVetture": sum(nastro_v), "servizioVetture": servizio_v,
        "utilizzo": servizio_v / sum(nastro_v) if sum(nastro_v) else None,
        "turni": int(cs.get("totalDriverShifts") or len(ds)),
        "lavoroMedio": sum(st["work"]) / len(st["work"]) if st["work"] else 0,
        "nastroMedio": sum(st["nastro"]) / len(st["nastro"]) if st["nastro"] else 0,
        "lavoroTotale": sum(st["work"]),
        "ore": ore, "vettureOra": vett_ora, "conducentiOra": cond_ora, "corseOra": corse_ora,
        "piccoVetture": max(vett_ora) if vett_ora else 0,
        "cambi": cambi, "cambiLinea": _numerati([c for c in cambi if not c["deposito"]]),
        "cambiDeposito": _numerati([c for c in cambi if c["deposito"]]),
        "carico": car,
        "autoPicco": cs.get("companyCarsMaxSimultaneous"), "autoDisponibili": _g(d, "final", "params", "companyCars", default=None),
    }


# ═══════════════════════════════════════════════════════════════
#  PEZZI DI PAGINA
# ═══════════════════════════════════════════════════════════════

def apri_capitolo(n: int, id_: str, titolo: str, parte: str, sintesi: str) -> str:
    """La testata di un capitolo. Il numero nel riquadro colorato e' disegnato
    dal CSS (data-n), e nel titolo c'e' ma nascosto alla vista: chi legge la
    relazione come testo (ti_report_read di Argos, che la divide agli <h2>)
    trova «1. Domanda e territorio» e puo' chiedere il capitolo per numero.
    A destra il marchio della parte a cui il capitolo appartiene."""
    return (f'<section class="cap" style="--tema:{TEMA[parte]}">'
            f'<header class="cap-testa" data-n="{n:02d}">'
            f'<div><h2 id="{id_}"><span class="vh">{n}. </span>{esc(titolo)}</h2><p class="cap-sintesi">{sintesi}</p></div>'
            f'{marchio_parte(parte, "marchio-cap")}</header>')


def chiudi_capitolo() -> str:
    return "</section>"


def tessera(etichetta: str, valore: str, nota: str = "", tono: str | None = None) -> str:
    colore = {"buono": BUONO, "attenzione": ATTENZIONE, "critico": CRITICO}.get(tono or "", "")
    stile = f' style="color:{colore}"' if colore else ""
    return (f'<div class="t"><div class="t-l">{esc(etichetta)}</div><div class="t-v"{stile}>{esc(valore)}</div>'
            + (f'<div class="t-n">{esc(nota)}</div>' if nota else "") + "</div>")


def gruppo(titolo: str, tema: str, tessere: list[str]) -> str:
    return (f'<div class="gruppo" style="--tema:{TEMA[tema]}"><div class="g-t">{esc(titolo)}</div>'
            f'<div class="g-c">{"".join(tessere)}</div></div>')


def riquadri(tessere: list[str], tema: str) -> str:
    """Una fila di tessere. La griglia sta dentro un blocco normale che non si
    spezza: WebKit e Chromium non rispettano sempre break-inside sugli elementi
    di una griglia, e in stampa l'etichetta restava su una pagina e il valore
    sulla successiva. Un blocco intero, invece, va avanti tutto insieme."""
    return f'<div class="intero"><div class="riquadri" style="--tema:{TEMA[tema]}">{"".join(tessere)}</div></div>'


# ── Testi: orari, plurali, nomi delle fermate ──────────────────────────────

def ora(minuti) -> str:
    """L'ora del giorno di un minuto di servizio, l'unico formato del documento:
    «7:20»; dopo mezzanotte «1:40⁺¹» (il giorno dopo), non «25:40» ne'
    «01:40 (+1)». Accetta anche «25:40» scritto come testo."""
    if isinstance(minuti, str):
        m_ = re.match(r"^\s*(\d{1,2}):(\d{2})", minuti)
        if not m_:
            return minuti.strip() or "–"
        minuti = int(m_.group(1)) * 60 + int(m_.group(2))
    if minuti is None:
        return "–"
    m = int(minuti)
    return f"{(m // 60) % 24}:{m % 60:02d}" + ("⁺¹" if m >= 1440 else "")


def orari_nel_testo(testo: str) -> str:
    """Ogni «hh:mm» di un testo nel formato del documento (ora): «07:20» →
    «7:20», «24:19» → «0:19⁺¹». Per i testi che arrivano gia' scritti da
    report_builder (le didascalie dei blocchi nei Gantt)."""
    return re.sub(r"\b(\d{1,2}):([0-5]\d)\b", lambda m: ora(int(m.group(1)) * 60 + int(m.group(2))), str(testo or ""))


def ritocca_righe(righe: list[dict], nomi: bool = False) -> list[dict]:
    """Le righe di un Gantt di report_builder coi testi nel formato del
    documento: orari sempre con ora(), e (nomi=True) le fermate con nome_fermata."""
    def testo(t):
        t = orari_nel_testo(t)
        return nome_fermata(t) if nomi else t
    return [{**r, "segments": [{**sg, **({"text": testo(sg["text"])} if sg.get("text") else {})} for sg in r.get("segments") or []]}
            for r in righe]


def plurale(n, singolare: str, plurale_: str) -> str:
    """«1 volta», «2 volte»: il numero col nome giusto."""
    return f"{fmt_n(n)} {singolare if n == 1 else plurale_}"


_MINUSCOLE = {"di", "del", "della", "dello", "dei", "degli", "delle", "da", "dal", "dalla", "dallo", "dai", "dalle",
              "e", "ed", "in", "a", "al", "alla", "allo", "ai", "agli", "alle", "per", "con", "su", "sul", "sulla",
              "sullo", "sui", "tra", "fra", "nel", "nella", "nei"}
_APOSTROFO = {"d", "l", "dell", "all", "sull", "nell", "dall", "un", "quell"}
_ROMANO = re.compile(r"^(?=[IVXL]+$)L?X{0,3}(IX|IV|V?I{0,3})$")
# sigle senza punti che restano maiuscole (le sigle puntate si riconoscono da sole)
_SIGLE = {"FS", "RFI", "ASL", "SS", "SP", "SR", "CC", "UE", "ITIS", "IPSIA", "IIS", "INAIL", "INPS", "CUS", "CNR", "AV", "ZIPA"}


def nome_fermata(nome) -> str:
    """Il nome di una fermata o di un luogo come si scrive. «PIAZZA IV NOVEMBRE»
    e «Piazza Iv Novembre» diventano «Piazza IV Novembre», «P.ZA» «P.za»,
    «STAZIONE F.S. (CAP. 6)» «Stazione F.S. (Cap. 6)», «VIA DELL'ORTO» «Via
    dell'Orto». Restano maiuscoli i numeri romani, le sigle puntate di sole
    iniziali (F.S., C.D.) e quelle note (FS, RFI); articoli e preposizioni vanno
    in minuscolo dopo la prima parola. Serve solo a mostrarlo: i nomi nei dati,
    con cui si cercano coordinate e corrispondenze, non cambiano."""
    testo = " ".join(str(nome or "").split())

    def cap(x: str) -> str:
        return x[:1].upper() + x[1:].lower()

    def parola(w: str, prima: bool) -> str:
        if "-" in w and w.strip("-"):
            return "-".join(parola(x, prima and i == 0) if x else x for i, x in enumerate(w.split("-")))
        for ap in ("'", "’"):
            if ap in w:
                a, b = w.split(ap, 1)
                sx = a.lower() if (not prima and a.lower() in _APOSTROFO) else cap(a)
                return sx + ap + (parola(b, True) if b else "")
        m = re.match(r"^([(\[«\"]*)(.*?)([)\]»\",;:]*)$", w)
        pre, core, post = m.groups()
        if not core:
            return w
        if "." in core:
            pezzi = core.split(".")
            pieni = [x for x in pezzi if x]
            if pieni and all(len(x) == 1 and x.isalpha() for x in pieni):
                return pre + core.upper() + post                      # F.S., C.D.
            fatti = []
            for j, x in enumerate(pezzi):
                if not x:
                    fatti.append(x)
                elif j == 0:
                    fatti.append(cap(x))
                elif len(x) <= 3 and x.isalpha():
                    fatti.append(x.lower())                           # P.za, V.le, C.so
                else:
                    fatti.append(cap(x))                              # U.Rossi
            return pre + ".".join(fatti) + post
        u = core.upper()
        if u in _SIGLE or _ROMANO.match(u):
            return pre + u + post
        if not prima and core.lower() in _MINUSCOLE:
            return pre + core.lower() + post
        return pre + cap(core) + post

    return " ".join(parola(w, i == 0) for i, w in enumerate(testo.split(" "))) if testo else testo


def nota(testo: str) -> str:
    return f'<p class="nota">{testo}</p>'


def _senza_numero(html: str) -> str:
    """I pezzi presi da report_builder portano la numerazione del documento
    lungo («6.3 Cambi in linea»): qui il capitolo e' un altro."""
    return re.sub(r"<h([34])>\s*\d+(\.\d+)*\s+", r"<h\1>", html)


def _pct(x) -> str:
    return "–" if x is None else f"{100 * x:.0f}%"


def _durata(m) -> str:
    m = int(round(m or 0))
    return f"{m // 60}h{m % 60:02d}"


# ═══════════════════════════════════════════════════════════════
#  CRUSCOTTO (prima pagina)
# ═══════════════════════════════════════════════════════════════

GIORNI = ("lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato", "domenica")
MESI = ("gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre",
        "ottobre", "novembre", "dicembre")


def _data_lunga(iso) -> str:
    """«2026-11-29» → «domenica 29 novembre 2026»: la data per esteso del titolo.
    Una data che non si legge da' stringa vuota (il titolo resta senza data)."""
    try:
        g = _dt.date.fromisoformat(str(iso or "")[:10])
    except ValueError:
        return ""
    return f"{GIORNI[g.weekday()]} {g.day} {MESI[g.month - 1]} {g.year}"


def _data_ora(testo) -> str:
    """«2026-11-30 17:06» (anche con la T dell'ISO) → «30/11/2026 17:06»: l'unico
    formato numerico delle date nel documento (la data di produzione)."""
    t = str(testo or "").strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?", t)
    if not m:
        return t
    return f"{m[3]}/{m[2]}/{m[1]}" + (f" {m[4]}:{m[5]}" if m[4] else "")


def _senza_conteggio(nome) -> str:
    """Il nome dell'unità di validità senza il «(340 corse)» finale: e' il numero
    di quando l'unità e' stata creata, non si aggiorna, e accanto ai conteggi veri
    del documento sembra un errore."""
    return re.sub(r"\s*\(\s*\d+\s+corse\s*\)\s*$", "", str(nome or "")).strip()


def _giorno_tipo(m: dict) -> str:
    """«Festivo · Domenica (scuole aperte) (festivo/domenica_aperte/-)» → «Festivo ·
    Domenica (scuole aperte)»: Cerbero mette il codice tecnico nell'ultima
    parentesi; le parentesi del nome restano."""
    return re.sub(r"\s*\([^()]*\)\s*$", "", str(m.get("dayType") or "")).strip()


def numero_grande(etichetta: str, valore: str, nota_html: str, tema: str) -> str:
    """Uno dei quattro numeri della prima pagina: stessa struttura delle tessere
    (etichetta, valore, nota), in grande. `nota_html` e' gia' HTML sicuro."""
    return (f'<div class="t grande" style="--tema:{TEMA[tema]}"><div class="t-l">{esc(etichetta)}</div>'
            f'<div class="t-v">{esc(valore)}</div><div class="t-n">{nota_html}</div></div>')


def render_copertina(d: dict, N: dict) -> str:
    """Pagina 1: chi legge solo questa deve sapere com'e' andata. Titolo (il
    progetto e il giorno), i dati del documento, la sintesi, i quattro numeri
    che contano e la giornata in un grafico. I dettagli sono nel cruscotto."""
    m = d.get("meta") or {}
    titolo = titolo_del_documento(d)
    data = _data_lunga(m.get("serviceDate"))
    giorno = _giorno_tipo(m)
    categoria = giorno.split("·")[0].strip()
    scenario = str(m.get("scenarioName") or "")
    turni = str(m.get("dssName") or "")
    dati = [("Scenario", scenario), ("Unità di validità", _senza_conteggio(m.get("udpName"))), ("Giorno-tipo", giorno),
            # il nome dei turni guida salvati distingue due piani dello stesso scenario
            # (32 o 30 turni); se e' il nome dello scenario ripetuto, non dice niente
            ("Turni guida", turni if turni and turni != scenario else ""),
            ("Prodotta il", _data_ora(m.get("generatedAt") or _dt.datetime.now().strftime("%Y-%m-%d %H:%M")))]
    out = ['<section class="copertina">',
           f'<header class="testata">{marchio_parte("analisi")}<div class="t-centro">Relazione del programma di esercizio</div></header>',
           '<div class="titolo">',
           f'<div class="occhiello">Programma di esercizio{" · " + esc(categoria) if categoria else ""}</div>',
           f'<h1>{esc(titolo)}</h1>',
           f'<div class="sottotitolo">{esc(data)}</div>' if data else "",
           '<dl class="dati">' + "".join(f'<div><dt>{esc(k)}</dt><dd>{esc(str(v))}</dd></div>' for k, v in dati if v) + "</dl>",
           "</div>"]
    if m.get("isTest"):
        out.append('<div class="banner"><b>Versione di prova.</b> '
                   + esc(m.get("testNote") or "I costi unitari e i fuorilinea non sono ancora verificati: i valori economici sono indicativi.")
                   + "</div>")
    out.append(f'<div class="intero chiave" style="--tema:{TEMA["analisi"]}"><div class="k-t">In sintesi</div><ul>'
               + "".join(f"<li>{x}</li>" for _, x in punti_chiave(d, N)) + "</ul></div>")
    eco, st = N["eco"], N["st"]
    if eco:
        colore = BUONO if eco["margine"] >= 0 else CRITICO
        copre = f' · copre il {fmt_n(eco["copertura"], 0)}%' if eco["copertura"] is not None else ""
        nota_costo = f'<b style="color:{colore}">margine {esc(fmt_eur(eco["margine"]))}</b>{esc(copre)}'
    else:
        nota_costo = esc(f'vetture {fmt_eur(N["costoVetture"])} · guida {fmt_eur(N["costoGuida"])}')
    composizione = " · ".join(f'{st["byType"].get(k, 0)} {rb.DUTY_TYPE_LABEL[k].lower()}' for k in rb.DUTY_TYPE_ORDER if st["byType"].get(k))
    out.append('<div class="intero"><div class="numeri">'
               + numero_grande("Costo giornaliero", fmt_eur(N["costo"]), nota_costo, "analisi")
               + numero_grande("Corse", fmt_n(N["nCorse"]), esc(f'{fmt_n(N["nLinee"])} linee · {fmt_n(N["kmLinea"], 0)} km in linea'), "analisi")
               + numero_grande("Vetture", fmt_n(N["vetture"]), esc(f'picco {fmt_n(N["piccoVetture"])} in linea insieme'), "analisi")
               + numero_grande("Turni guida", fmt_n(N["turni"]),
                               esc(" · ".join(x for x in (composizione, f'lavoro medio {_durata(N["lavoroMedio"])}') if x)), "analisi")
               + "</div></div>")
    out.append(rg.giornata(N["ore"], N["corseOra"], N["vettureOra"], N["conducentiOra"], "La giornata",
                           sottotitolo="Corse in partenza ogni ora, vetture in linea e conducenti in servizio.", width=LARGO, height=200,
                           colori={"corse": CORSE, "vetture": VETTURE, "conducenti": CONDUCENTI}))
    out.append("</section>")
    return "".join(out)


def render_cruscotto(d: dict, N: dict) -> str:
    """Pagina 2: tutti i numeri del programma per tema, le due barre (dove va il
    costo, carico dei turni guida) e l'indice dei capitoli."""
    eco, st, car = N["eco"], N["st"], N["carico"]
    # ── economia
    g_eco = [tessera("Costo giornaliero", fmt_eur(N["costo"]), f'vetture {fmt_eur(N["costoVetture"])} · guida {fmt_eur(N["costoGuida"])}')]
    if eco:
        g_eco.append(tessera("Incasso giornaliero", fmt_eur(eco["incasso"]), "corrispettivo chilometrico"))
        g_eco.append(tessera("Margine", fmt_eur(eco["margine"]),
                             f'copre il {fmt_n(eco["copertura"], 0)}% del costo' if eco["copertura"] is not None else "",
                             "buono" if eco["margine"] >= 0 else "critico"))
    g_eco.append(tessera("Costo per km di linea", fmt_eur(N["costo"] / N["kmLinea"], 2) if N["kmLinea"] else "–",
                         f'{fmt_eur(N["costo"] / max(1, N["nCorse"]))} a corsa'))
    # ── servizio
    prima = min((int(t["departureMin"]) for t in N["corse"]), default=0)
    ultima = max((int(t["arrivalMin"]) for t in N["corse"]), default=0)
    g_srv = [tessera("Corse", fmt_n(N["nCorse"]), f'{fmt_n(N["nLinee"])} linee'),
             tessera("km in linea", fmt_n(N["kmLinea"], 0), f'{fmt_n(N["kmVuoto"], 0)} km a vuoto ({_pct(N["quotaVuoto"])})',
                     "attenzione" if (N["quotaVuoto"] or 0) > 0.12 else None),
             tessera("Ore di servizio", _durata(N["servizioVetture"]), "corse in linea, vetture"),
             tessera("Arco del servizio", f'{ora(prima)}–{ora(ultima)}', "dalla prima partenza all'ultimo arrivo")]
    # ── vetture
    g_vet = [tessera("Vetture (turni macchina)", fmt_n(N["vetture"]), f'picco {fmt_n(N["piccoVetture"])} in linea insieme'),
             tessera("Nastro medio vettura", _durata(N["nastroVetture"] / max(1, len(N["vs"]))), "dall'uscita al rientro"),
             tessera("Utilizzo", _pct(N["utilizzo"]), "ore in linea sul nastro delle vetture")]
    # ── turni guida
    composizione = " · ".join(f'{st["byType"].get(k, 0)} {rb.DUTY_TYPE_LABEL[k].lower()}' for k in rb.DUTY_TYPE_ORDER if st["byType"].get(k))
    g_gui = [tessera("Turni guida", fmt_n(N["turni"]), composizione),
             tessera("Lavoro medio", _durata(N["lavoroMedio"]), f'nastro medio {_durata(N["nastroMedio"])}'),
             tessera("Ore di lavoro", _durata(N["lavoroTotale"]), "tutti i turni guida")]
    # ── qualita'
    g_qua = [tessera("Conformità", "conforme" if not st["violations"] else f'{st["violations"]} violazioni',
                     f'{st["warnings"]} avvisi non bloccanti' if st["warnings"] else "nessun avviso",
                     "buono" if not st["violations"] else "critico")]
    if car["n"]:
        g_qua.append(tessera("Carico medio", f'{fmt_n(car["indiceMedio"], 0)}/100', rb.classi_in_parole(car),
                             "critico" if car["indiceMedio"] >= ct.PESANTE else "attenzione" if car["indiceMedio"] >= ct.MEDIO else "buono"))
        g_qua.append(tessera("Guida senza scendere", hm(car["staffettaMax"]), f'{car["oltre2hSenzaScendere"]} turni oltre 2h',
                             "attenzione" if car["oltre2hSenzaScendere"] else "buono"))
    # ── cambi
    fermi = [c["ferma"] for c in N["cambiLinea"] if c["ferma"] > 0]
    g_cam = [tessera("Cambi in linea", fmt_n(len(N["cambiLinea"])), f'{len(N["cambiDeposito"])} passaggi in deposito'),
             tessera("Vettura ferma (max)", f'{max(fermi)}′' if fermi else "0′",
                     (f'in {len(fermi)} {"cambio" if len(fermi) == 1 else "cambi"}') if fermi else "mai incustodita",
                     "attenzione" if fermi and max(fermi) > 10 else "buono")]
    if N["autoPicco"] is not None:
        g_cam.append(tessera("Auto aziendali (picco)", f'{N["autoPicco"]}' + (f' / {N["autoDisponibili"]}' if N["autoDisponibili"] is not None else ""),
                             "per i cambi in linea",
                             "critico" if N["autoDisponibili"] is not None and N["autoPicco"] > N["autoDisponibili"] else None))
    out = ['<section class="cruscotto" id="cruscotto">',
           '<div class="pag-testa"><div class="pag-t">Cruscotto</div>'
           '<div class="pag-s">I numeri del programma per tema; i capitoli che seguono li spiegano uno per uno.</div></div>']
    out.append('<div class="intero gruppi">'
               + gruppo("Economia", "analisi", g_eco) + gruppo("Servizio", "analisi", g_srv)
               + gruppo("Turni macchina", "analisi", g_vet) + gruppo("Turni guida", "analisi", g_gui)
               + gruppo("Qualità e carico", "analisi", g_qua) + gruppo("Cambi", "analisi", g_cam) + "</div>")
    # ── le due barre
    parti_costo = [("Vetture", N["costoVetture"], VETTURE), ("Conducenti", N["costoGuida"], CONDUCENTI)]
    barre = [rg.barra_parti(parti_costo, "Dove va il costo", sottotitolo="Costo giornaliero fra vetture e conducenti.",
                            fmt=lambda v: fmt_eur(v), width=META, height=40)]
    if car["n"]:
        barre.append(rg.barra_parti([("leggeri", car["leggeri"], BUONO), ("medi", car["medi"], ATTENZIONE), ("pesanti", car["pesanti"], CRITICO)],
                                    "Carico dei turni guida", sottotitolo="Turni per classe di carico (indice 0–100).",
                                    fmt=lambda v: f"{fmt_n(v)} turni", width=META, height=40))
    out.append('<div class="intero due barre">' + "".join(f"<div>{b}</div>" for b in barre) + "</div>")
    # ── l'indice: chiude la pagina
    out.append('<nav class="indice" aria-label="Indice"><div class="i-t">In questo documento</div><div class="i-c">'
               + "".join(f'<a href="#{i_}">{esc(t)}</a>' for i_, t in TOC[1:]) + "</div></nav>")
    out.append("</section>")
    return "".join(out)


def punti_chiave(d: dict, N: dict) -> list[tuple[str, str]]:
    st, eco, car = N["st"], N["eco"], N["carico"]
    out = [("servizio", f'<b>{fmt_n(N["nCorse"])} corse</b> su {fmt_n(N["nLinee"])} linee, coperte con '
                        f'<b>{fmt_n(N["vetture"])} vetture</b> e <b>{fmt_n(N["turni"])} turni guida</b> '
                        f'(lavoro medio {_durata(N["lavoroMedio"])}).')]
    if eco:
        out.append(("economia", f'Il costo di <b>{fmt_eur(N["costo"])}</b> al giorno '
                                + (f'è coperto per il <b>{fmt_n(eco["copertura"], 0)}%</b> dal corrispettivo '
                                   f'({fmt_eur(eco["incasso"])}): ' if eco["copertura"] is not None else "")
                                + ("avanzo" if eco["margine"] >= 0 else "disavanzo") + f' di {fmt_eur(abs(eco["margine"]))}.'))
    else:
        out.append(("economia", f'Il costo giornaliero è di <b>{fmt_eur(N["costo"])}</b>: '
                                f'{fmt_eur(N["costoVetture"])} di vetture e {fmt_eur(N["costoGuida"])} di guida.'))
    if st["violations"]:
        out.append(("qualita", f'<b>{st["violations"]} violazioni</b> delle regole del turno da sanare prima dell\'esercizio.'))
    else:
        out.append(("qualita", "Tutti i turni guida rispettano le regole del turno: <b>nessuna violazione</b>"
                               + (f', {st["warnings"]} avvisi non bloccanti.' if st["warnings"] else ".")))
    if car["n"]:
        piu = car["turni"][0]
        out.append(("guida", f'Carico medio <b>{fmt_n(car["indiceMedio"], 0)}/100</b>: {rb.classi_in_parole(car)}. '
                             f'Il turno più pesante è {esc(piu["turno"])} ({piu["indice"]}).'))
    if N["cambiLinea"]:
        luoghi = Counter(c["luogo"] for c in N["cambiLinea"])
        lg, n = luoghi.most_common(1)[0]
        out.append(("cambi", f'<b>{plurale(len(N["cambiLinea"]), "cambio", "cambi")} in linea</b>, il luogo più frequentato è '
                             f'{esc(nome_fermata(lg))} ({n}); {plurale(len(N["cambiDeposito"]), "passaggio", "passaggi")} di vettura '
                             f'in deposito per la centrale operativa.'))
    return out


def titolo_del_documento(d: dict) -> str:
    """Il titolo in prima pagina: quello dato a mano a Cerbero, se c'e',
    altrimenti il nome del progetto («Rete festiva»). Il nome tecnico dello
    scenario resta nei dati della copertina e nel <title> del file."""
    m = d.get("meta") or {}
    return str(m.get("title") or m.get("projectName") or m.get("scenarioName") or "Relazione del programma di esercizio")


def titolo_completo(d: dict) -> str:
    """Titolo e giorno di servizio in una riga («Rete festiva · domenica 29
    novembre 2026»): la testatina delle pagine stampate e il titolo con cui
    Cerbero salva la relazione (arriva col summary_of), cosi' non divergono."""
    titolo = titolo_del_documento(d)
    data = _data_lunga((d.get("meta") or {}).get("serviceDate"))
    return f"{titolo} · {data}" if data else titolo


# ═══════════════════════════════════════════════════════════════
#  1. DOMANDA E TERRITORIO
# ═══════════════════════════════════════════════════════════════

MEZZI = rb.MEZZI_PENDOLARI
FASCE = rb.FASCE_PENDOLARI


def render_domanda(d: dict, N: dict) -> str:
    t = _g(d, "analisi", "territorio", default={}) or {}
    perc = [p for p in (_g(d, "network", "percorsi", default=[]) or []) if isinstance(p, dict)]
    colori = colori_linee(d)
    out = [apri_capitolo(1, "domanda", "Domanda e territorio", "analisi",
                         "Chi abita lungo la rete, che cosa ci trova e come si muove: il motivo per cui le linee esistono.")]
    vuoto = True
    com = t.get("comune") if isinstance(t.get("comune"), dict) else {}
    p_ = t.get("pendolari") if isinstance(t.get("pendolari"), dict) else None
    tess = []
    if com.get("abitanti"):
        tess.append(tessera("Abitanti sotto la rete", fmt_n(com["abitanti"]), f'comune di {com["nome"]}' if com.get("nome") else ""))
    # copertura linea per linea: il percorso predefinito (o il piu' capiente) di ogni linea
    per_linea: dict[str, dict] = {}
    for p in perc:
        cop = p.get("copertura") if isinstance(p.get("copertura"), dict) else None
        if not cop:
            continue
        k = str(p.get("line") or "")
        cur = per_linea.get(k)
        if cur is None or (p.get("isDefault") and not cur["default"]) or int(cop.get("abitanti") or 0) > cur["abitanti"]:
            per_linea[k] = {"abitanti": int(cop.get("abitanti") or 0), "poi": int(cop.get("poi") or 0),
                            "categorie": [c for c in (cop.get("categorie") or []) if isinstance(c, dict)], "default": bool(p.get("isDefault"))}
    if per_linea:
        tess.append(tessera("Poli attrattori serviti", fmt_n(sum(x["poi"] for x in per_linea.values())),
                            f'lungo {len(per_linea)} linee, a 10′ a piedi'))
    if p_:
        tess.append(tessera("Pendolari in entrata", fmt_n((p_.get("entrano") or {}).get("totale") or 0), "da altri comuni, ogni giorno"))
        tess.append(tessera("Pendolari in uscita", fmt_n((p_.get("escono") or {}).get("totale") or 0), "verso altri comuni"))
        tess.append(tessera("Spostamenti interni", fmt_n((p_.get("interni") or {}).get("totale") or 0), "dentro il comune"))
    if tess:
        out.append(riquadri(tess, "analisi"))
        vuoto = False
    if per_linea:
        righe = sorted(per_linea.items(), key=lambda kv: -kv[1]["abitanti"])
        out.append('<div class="due">')
        out.append(rc.bar_h([(k, v["abitanti"]) for k, v in righe[:16]], "Abitanti a 10′ a piedi dalle fermate",
                            unit="abitanti", subtitle="Percorso principale di ogni linea.", color=GENERICO, width=META, label_w=60))
        cat = Counter()
        for v in per_linea.values():
            for c in v["categorie"]:
                cat[c.get("nome") or ""] += int(c.get("n") or 0)
        if cat:
            out.append(rc.categorie_poi(cat.most_common(10), "Che cosa servono le linee",
                                        subtitle="Poli attrattori a portata di fermata, per categoria (sommati linea per linea).", width=META))
        out.append("</div>")
    if p_:
        ent = p_.get("entrano") or {}
        out.append('<div class="due">')
        mezzi = [(MEZZI.get(v.get("nome"), v.get("nome") or ""), int(v.get("n") or 0)) for v in (ent.get("mezzi") or []) if isinstance(v, dict)]
        if mezzi:
            out.append(rc.bar_h(sorted(mezzi, key=lambda x: -x[1]), "Come arrivano i pendolari", unit="persone",
                                subtitle=f'{p_.get("fonte") or "Censimento ISTAT"}, livello comunale.', color=GENERICO, width=META, label_w=120))
        fasce = [(FASCE.get(v.get("nome"), v.get("nome") or ""), int(v.get("n") or 0)) for v in (ent.get("fasce") or []) if isinstance(v, dict)]
        if fasce:
            out.append(rc.bar_h(fasce, "A che ora entrano", unit="persone", subtitle="Fascia di arrivo dichiarata.",
                                color=GENERICO, width=META, label_w=120))
        out.append("</div>")
        da = [(v.get("nome") or "", int(v.get("n") or 0)) for v in (ent.get("comuni") or []) if isinstance(v, dict)][:8]
        if da:
            out.append(rc.bar_h(da, "Da dove arrivano", unit="persone", color=GENERICO, width=LARGO))
        out.append(nota("Il dato dei pendolari è comunale: dice chi entra ed esce da un comune per lavoro o studio, "
                        "non quante persone salgono a una fermata. È il bacino potenziale, non la domanda servita."))
    tr = t.get("traffico") if isinstance(t.get("traffico"), dict) else None
    ore_tr = [x for x in ((tr or {}).get("perOra") or []) if isinstance(x, dict)]
    if ore_tr:
        vuoto = False
        reale = [float(x.get("velocita") or 0) for x in ore_tr]
        libera = [float(x.get("libera") or 0) for x in ore_tr]
        if max(reale) - min(reale) < 5:
            # una velocita' quasi piatta in un grafico dice solo «niente»: meglio dirlo
            out.append(nota(f'<b>Il traffico sulla rete.</b> Nella giornata la velocità media sui segmenti della rete resta fra '
                            f'{fmt_n(min(reale), 0)} e {fmt_n(max(reale), 0)} km/h'
                            + (f' (a strada libera {fmt_n(max(libera), 0)} km/h)' if any(libera) else "")
                            + f': il traffico cambia poco i tempi di percorrenza ({fmt_n(tr.get("rilievi") or 0)} rilievi).'))
        else:
            fondo = max(0.0, math.floor((min(reale + [v for v in libera if v > 0]) - 5) / 5) * 5)
            out.append(rc.lines([f'{int(x.get("ora") or 0):02d}' for x in ore_tr],
                                [("velocità reale", reale), ("a strada libera", libera)],
                                "Il traffico sulla rete, ora per ora", unit="km/h",
                                subtitle=f'Velocità media sui segmenti stradali della rete ({fmt_n(tr.get("rilievi") or 0)} rilievi), '
                                         f'in km/h; l\'asse parte da {fmt_n(fondo, 0)}. È il motivo per cui i tempi di percorrenza '
                                         f'(capitolo 2) cambiano nelle ore.', width=LARGO, height=200,
                                colori=[GENERICO, "#a8a29e"], y_min=fondo))
    if vuoto:
        out.append(nota("<i>Il dossier non porta dati di territorio per questo piano: popolazione, poli e pendolari "
                        "compaiono quando il progetto ha i percorsi e i dati ISTAT collegati.</i>"))
    out.append(chiudi_capitolo())
    return "".join(out)


# ═══════════════════════════════════════════════════════════════
#  2. LINEE, PERCORSI E TEMPI DI PERCORRENZA
# ═══════════════════════════════════════════════════════════════

def versi_della_linea(corse: list[dict]) -> list[dict]:
    """Le corse di una linea divise per verso: andata = il capolinea di
    partenza piu' frequente, ritorno = le altre. Una circolare ha un verso."""
    da = Counter(str(t.get("firstStopName") or "") for t in corse)
    if not da:
        return []
    capo = da.most_common(1)[0][0]
    andata = [t for t in corse if str(t.get("firstStopName") or "") == capo]
    ritorno = [t for t in corse if str(t.get("firstStopName") or "") != capo]
    out = []
    for gruppo_, nome in ((andata, "andata"), (ritorno, "ritorno")):
        if not gruppo_:
            continue
        a = Counter(str(t.get("lastStopName") or "") for t in gruppo_).most_common(1)[0][0]
        circ = a == capo and not ritorno
        out.append({"nome": "circolare" if circ else f"verso {nome_fermata(a)}" if a else nome,
                    "corse": [(int(t["departureMin"]), int(t["arrivalMin"]) - int(t["departureMin"])) for t in gruppo_]})
    return out


def render_linee(d: dict, N: dict) -> str:
    net = d.get("network") or {}
    colori = colori_linee(d)
    corse = N["corse"]
    per_linea = defaultdict(list)
    for t in corse:
        per_linea[str(t.get("routeName") or "–")].append(t)
    linee = [l for l in (net.get("lines") or []) if isinstance(l, dict)]
    out = [apri_capitolo(2, "linee", "Linee, percorsi e tempi di percorrenza", "pianificazione",
                         f'{fmt_n(len(per_linea) or len(linee))} linee nel giorno-tipo: dove passano, quanto servono e '
                         f'come cambiano i tempi di percorrenza nelle ore.')]
    durate = [int(t["arrivalMin"]) - int(t["departureMin"]) for t in corse]
    km = [float(l.get("km") or 0) for l in linee if (l.get("km") or 0) > 0]
    piu = max(per_linea.items(), key=lambda kv: len(kv[1]), default=(None, []))
    out.append(riquadri([
        tessera("Linee in servizio", fmt_n(len(per_linea) or len(linee)), f'{fmt_n(len(corse))} corse'),
        tessera("La più frequente", f'linea {piu[0]}' if piu[0] else "–", f'{len(piu[1])} corse' if piu[0] else ""),
        tessera("Durata media della corsa", f'{fmt_n(sum(durate) / len(durate), 0)}′' if durate else "–",
                f'da {min(durate)}′ a {max(durate)}′' if durate else ""),
        tessera("Percorsi", fmt_n(len(net.get("percorsi") or [])) if net.get("percorsi") else fmt_n(sum(1 for _ in km)),
                f'{fmt_n(sum(km), 0)} km di linea' if km else "andata e ritorno"),
    ], "pianificazione"))
    pl = [p for p in (net.get("polylines") or []) if isinstance(p, dict) and p.get("points")]
    if pl:
        out.append(rc.network_map([{"name": p.get("name"), "color": colore_di(colori, p.get("name")),
                                    "points": rc.alleggerisci(p.get("points") or [])} for p in pl],
                                  [s for s in (net.get("stops") or []) if s.get("node")], "La rete del giorno-tipo",
                                  subtitle="Ogni linea nel suo colore; i cerchi sono i nodi di interscambio.", width=LARGO, height=440))
    # la tabella delle linee, col bollino colorato
    righe = []
    info = {str(l.get("name")): l for l in linee}
    nomi = sorted(set(per_linea) | {k for k, l in info.items() if (l.get("trips") or 0) > 0},
                  key=lambda k: -(len(per_linea.get(k) or []) or (info.get(k) or {}).get("trips") or 0))
    for k in nomi:
        ts, l = per_linea.get(k) or [], info.get(k) or {}
        dur = sorted(int(t["arrivalMin"]) - int(t["departureMin"]) for t in ts)
        lungo = re.sub(r"^\s*LINEA\s+\S+\s+", "", str(l.get("longName") or ""), flags=re.I)
        righe.append(f'<tr><td>{bollino(k, colori)}</td><td class="lungo">{esc(nome_fermata(lungo))}</td>'
                     f'<td class="num">{fmt_n(len(ts) or l.get("trips") or 0)}</td>'
                     f'<td class="num">{fmt_n(l.get("km") or 0, 0) if l.get("km") else "–"}</td>'
                     f'<td class="num">{ora(min(int(t["departureMin"]) for t in ts)) if ts else ora(l.get("firstDep"))}</td>'
                     f'<td class="num">{ora(max(int(t["departureMin"]) for t in ts)) if ts else ora(l.get("lastDep"))}</td>'
                     f'<td class="num">{esc(l.get("headway") or "–")}</td>'
                     f'<td class="num">{f"{dur[0]}–{dur[-1]}′" if dur else "–"}</td>'
                     f'<td>{esc(rb._mezzo(l.get("vehicleType")) or "–")}</td></tr>')
    if righe:
        out.append('<table class="linee"><thead><tr><th>Linea</th><th>Percorso</th><th class="num">Corse</th><th class="num">km</th>'
                   '<th class="num">Prima</th><th class="num">Ultima</th><th class="num">Cadenza</th><th class="num">Durata</th>'
                   '<th>Vettura</th></tr></thead><tbody>' + "".join(righe) + "</tbody></table>")
    # le percorrenze: prima tutte le linee su una scala sola, ordinate per quanto
    # cambiano nella giornata; poi il dettaglio ora per ora solo di quelle che
    # cambiano di almeno VARIAZIONE_MIN minuti; le altre in una riga
    versi = {k: versi_della_linea(per_linea.get(k) or []) for k in nomi if per_linea.get(k)}
    righe_f = [{"linea": k, "colore": colori.get(k), "verso": v["nome"], "durate": [b for _, b in v["corse"]]}
               for k, vv in versi.items() for v in vv]
    righe_f.sort(key=lambda r: (-(max(r["durate"]) - min(r["durate"])), -len(r["durate"]), str(r["linea"])))
    out.append(rg.fasce_percorrenza(righe_f, "Quanto dura una corsa, linea per linea",
                                    sottotitolo="Una riga per linea e verso, sulla stessa scala: dalla corsa più breve alla "
                                                "più lunga, il trattino è la mediana. In alto le linee che cambiano di più.",
                                    width=LARGO, row_h=12))
    variazione = {k: max((max(b for _, b in v["corse"]) - min(b for _, b in v["corse"]) for v in vv), default=0)
                  for k, vv in versi.items()}
    mobili = [k for k in nomi if variazione.get(k, 0) >= VARIAZIONE_MIN and len(per_linea.get(k) or []) >= 2]
    costanti = [k for k in nomi if k in variazione and k not in mobili]
    if mobili:
        out.append(rg.percorrenze_per_linea(
            [{"linea": k, "colore": colori.get(k), "versi": versi[k]} for k in mobili],
            "Le linee la cui percorrenza cambia nelle ore",
            sottotitolo=f'Quelle che cambiano di almeno {VARIAZIONE_MIN}′. Ogni punto è una corsa: ora di partenza e durata; '
                        "pieno un verso, vuoto l'altro.",
            larghezza=TERZO, altezza=78))
    if costanti:
        out.append(nota(f'<b>Percorrenza costante tutto il giorno</b> (meno di {VARIAZIONE_MIN}′ fra la corsa più breve e la più lunga): '
                        + " ".join(bollino(k, colori) for k in costanti) + "."))
    out.append(orario_e_realta(d, colori))
    out.append(chiudi_capitolo())
    return "".join(out)


GIORNATE_DEL_TIPO = {"festivo": "giornate festive", "sabato": "sabati", "feriale": "giornate feriali"}


def _dal_al(dal, al) -> str:
    """«2026-09-06», «2026-11-29» → «dal 6 settembre al 29 novembre 2026»."""
    try:
        a = _dt.date.fromisoformat(str(dal or "")[:10])
        b = _dt.date.fromisoformat(str(al or "")[:10])
    except ValueError:
        return ""
    prima = f"{a.day} {MESI[a.month - 1]}" + (f" {a.year}" if a.year != b.year else "")
    return f"dal {prima} al {b.day} {MESI[b.month - 1]} {b.year}"


def orario_e_realta(d: dict, colori: dict) -> str:
    """L'orario-percorso di ogni linea (il diagramma della pagina Tempi di
    percorrenza, per la corsa tipica del piano): l'orario contro i passaggi
    osservati nelle giornate dello stesso tipo, fermata per fermata."""
    op = _g(d, "analisi", "orarioPercorso", default=None)
    if not isinstance(op, dict):
        return ""
    if op.get("errore"):
        return nota(f"<i>Il confronto fra l'orario e i passaggi osservati non è stato calcolato ({esc(op['errore'])}).</i>")
    versi = [v for v in (op.get("versi") or []) if isinstance(v, dict) and len(v.get("punti") or []) >= 2]
    if not versi:
        return ""
    oss = op.get("osservazione") if isinstance(op.get("osservazione"), dict) else {}
    giornate = f'{fmt_n(oss.get("giornate"))} {GIORNATE_DEL_TIPO.get(str(oss.get("tipoGiorno")), "giornate")}'
    periodo = _dal_al(oss.get("dal"), oss.get("al"))
    osservati = [v for v in versi if any(p.get("osservato") for p in v.get("punti") or [] if isinstance(p, dict))]
    if not osservati:
        return nota(f"<b>Orario e realtà.</b> Sui tratti delle linee del piano non ci sono passaggi osservati nelle {giornate}"
                    f"{' ' + periodo if periodo else ''}: il confronto fra orario e realtà non si può fare.")
    soglia = rg.SOGLIA_SCARTO_S
    lenti = [v for v in osservati if (v.get("scartoS") or 0) > soglia]
    veloci = [v for v in osservati if (v.get("scartoS") or 0) < -soglia]

    def elenco(vv: list) -> str:
        return " ".join(f'{bollino(v.get("linea"), colori)}<span class="op-in">verso {esc(nome_fermata(v.get("a")))} '
                        f'{esc(rg.durata_mss(v.get("scartoS"), True))}</span>' for v in vv)
    sintesi = (f'<b>Orario e realtà.</b> Al capolinea, sui {fmt_n(len(osservati))} versi con passaggi osservati: '
               f'più lenti dell\'orario di oltre 2′ {fmt_n(len(lenti))}, entro i 2′ '
               f'{fmt_n(len(osservati) - len(lenti) - len(veloci))}, più veloci di oltre 2′ {fmt_n(len(veloci))}.')
    if lenti:
        sintesi += f' <br><span class="op-el">Più lenti dell\'orario: {elenco(sorted(lenti, key=lambda v: -(v.get("scartoS") or 0)))}</span>'
    if veloci:
        sintesi += f' <br><span class="op-el">Più veloci: {elenco(sorted(veloci, key=lambda v: v.get("scartoS") or 0))}</span>'
    stati = {"buono": BUONO, "attenzione": ATTENZIONE, "critico": CRITICO, "neutro": GENERICO}
    # il colore della linea e' quello del documento (bollini, mappe), se il dossier non lo porta
    versi = [{**v, "colore": v.get("colore") or colori.get(str(v.get("linea")))} for v in versi]
    sotto = (f"La corsa tipica di ogni linea, verso per verso: in verticale le fermate nell'ordine del percorso, in orizzontale "
             f"i minuti dalla partenza. Tratteggiato l'orario del piano; pieno il tempo mediano dei passaggi osservati nelle "
             f"{giornate}{' ' + periodo if periodo else ''} ({fmt_n(oss.get('transiti'))} passaggi, sosta di regolazione tolta). "
             f"La distanza fra le due linee è il tempo perso o guadagnato.")
    return nota(sintesi) + rg.orario_percorso(
        versi, "Orario e realtà, linea per linea", stati, sottotitolo=sotto,
        nota="Per ogni verso è disegnato il percorso con più corse nel piano. Un tratto senza passaggi osservati vale "
             "l'orario (punto vuoto): lo scarto al capolinea conta solo i tratti osservati.",
        larghezza=META, nome_fermata=nome_fermata)


# ═══════════════════════════════════════════════════════════════
#  3. PUNTI DI SCAMBIO E COINCIDENZE
# ═══════════════════════════════════════════════════════════════

def render_scambi(d: dict, N: dict) -> str:
    net = d.get("network") or {}
    co = _g(d, "analisi", "coincidenze", default=None)
    gruppi = [c for c in (net.get("clusters") or []) if isinstance(c, dict) and c.get("stops")]
    esistenti = [x for x in ((co or {}).get("esistenti") or []) if isinstance(x, dict)] if isinstance(co, dict) else []
    mancate = [x for x in ((co or {}).get("mancatePerPoco") or []) if isinstance(x, dict)] if isinstance(co, dict) else []
    scelte = rb.linee_scelte(d)
    if scelte:
        esistenti, mancate = rb.filtra_per_linee(esistenti, scelte), rb.filtra_per_linee(mancate, scelte)
    out = [apri_capitolo(3, "scambi", "Punti di scambio e coincidenze", "pianificazione",
                         f'{fmt_n(len(gruppi))} nodi di interscambio e {fmt_n(len(esistenti))} relazioni fra linee che '
                         f'l\'orario realizza ogni giorno.')]
    tess = [tessera("Nodi di interscambio", fmt_n(len(gruppi)), f'{fmt_n(sum(len(c["stops"]) for c in gruppi))} fermate raggruppate')]
    if isinstance(co, dict) and not co.get("errore"):
        tess += [tessera("Coincidenze realizzate", fmt_n(len(esistenti)),
                         f'attesa fra {fmt_n(co.get("attesaMinimaMin") or 2)} e {fmt_n(co.get("sogliaAttesaMin") or 5)} minuti'),
                 tessera("Mancate per poco", fmt_n(len(mancate)), "attesa appena fuori finestra",
                         "attenzione" if mancate else None),
                 tessera("Corse esaminate", fmt_n(co.get("corse") or 0), "dall'orario del piano")]
    out.append(riquadri(tess, "pianificazione"))
    if gruppi:
        out.append(rc.cluster_map([{**c, "name": nome_fermata(c.get("name"))} for c in gruppi], "Dove si cambia linea",
                                  width=LARGO, height=380, colore=GENERICO,
                                  subtitle="Ogni cerchio è un nodo: il gruppo di fermate fra cui si passa a piedi."))
    if esistenti:
        out.append(_senza_numero(rb.render_nodi_coincidenza(esistenti, larghezza=LARGO)))
        out.append(_senza_numero(rb.render_coincidenze_quando(esistenti, larghezza=LARGO)))
        righe = []
        for x in sorted(esistenti, key=lambda z: -int(z.get("occurrences") or 0))[:15]:
            a = rb._attesa(x)
            righe.append((x.get("node") or "", f'{x.get("fromRoute")} → {x.get("toRoute")}', fmt_n(x.get("occurrences")),
                          f'{fmt_n(a.get("min"))}–{fmt_n(a.get("max"))}′'))
        out.append("<h3>Le relazioni più frequenti</h3>")
        out.append(rb.table(["Nodo", "Da → a", "Volte al giorno", "Attesa"], righe, numeric_from=2))
    if mancate:
        righe = []
        for x in mancate[:10]:
            a = rb._attesa(x)
            righe.append((x.get("node") or "", f'{x.get("fromRoute")} → {x.get("toRoute")}',
                          fmt_n(x.get("occorrenze") or x.get("occurrences")), f'{fmt_n(a.get("min"))}–{fmt_n(a.get("max"))}′'))
        out.append("<h3>Occasioni mancate per poco</h3>")
        out.append(rb.table(["Nodo", "Da → a", "Incontri", "Attesa"], righe, numeric_from=2))
        out.append(nota("Due linee che si sfiorano a un nodo con un'attesa appena fuori dalla finestra utile: "
                        "sono le coincidenze che la rete potrebbe offrire spostando di pochi minuti una corsa."))
    if not isinstance(co, dict) or co.get("errore"):
        out.append(nota(f'<i>Mappa delle coincidenze non disponibile: {esc((co or {}).get("errore") or "dato assente nel dossier")}.</i>'))
    out.append(chiudi_capitolo())
    return "".join(out)


# ═══════════════════════════════════════════════════════════════
#  4. LE CORSE NELLA GIORNATA
# ═══════════════════════════════════════════════════════════════

def render_distribuzione(d: dict, N: dict) -> str:
    colori = colori_linee(d)
    corse, ore = N["corse"], N["ore"]
    out = [apri_capitolo(4, "distribuzione", "Le corse nella giornata", "pianificazione",
                         "Quante corse partono ogni ora, di quali linee, e quante vetture e conducenti servono per farle.")]
    if not corse:
        out.append(nota("<i>Nessuna corsa nel dossier.</i>"))
        out.append(chiudi_capitolo())
        return "".join(out)
    per_linea = defaultdict(lambda: [0] * len(ore))
    for t in corse:
        h = int(t["departureMin"]) // 60
        if h in ore:
            per_linea[str(t.get("routeName") or "–")][ore.index(h)] += 1
    linee = sorted(per_linea, key=lambda k: -sum(per_linea[k]))
    picco = max(range(len(ore)), key=lambda i: N["corseOra"][i])
    tess = [tessera("Ora di punta", ora(ore[picco] * 60), f'{N["corseOra"][picco]} corse in partenza'),
            tessera("Corse per ora", fmt_n(sum(N["corseOra"]) / max(1, sum(1 for x in N["corseOra"] if x)), 1), "media sulle ore di servizio"),
            tessera("Vetture in linea al picco", fmt_n(N["piccoVetture"]), f'su {fmt_n(N["vetture"])} impiegate'),
            tessera("Conducenti al picco", fmt_n(max(N["conducentiOra"] or [0])), f'su {fmt_n(N["turni"])} turni guida')]
    out.append(riquadri(tess, "pianificazione"))
    etichette = [f"{h % 24:02d}" for h in ore]
    out.append(rg.colonne_impilate(etichette, [(k, per_linea[k], colore_di(colori, k)) for k in linee],
                                   "Corse in partenza ora per ora, per linea", unita="corse", width=LARGO,
                                   sottotitolo="L'altezza è il totale dell'ora; ogni colore è una linea."))
    out.append(rg.mappa_calore([(k, colore_di(colori, k)) for k in linee], etichette, [per_linea[k] for k in linee],
                               "Il ritmo di ogni linea", width=LARGO,
                               sottotitolo="Corse in partenza per linea e ora: più è pieno il colore, più corse."))
    out.append(chiudi_capitolo())
    return "".join(out)

# ═══════════════════════════════════════════════════════════════
#  5. TURNI MACCHINA E TURNI GUIDA
# ═══════════════════════════════════════════════════════════════

def render_turni(d: dict, N: dict) -> str:
    vs, ds, st = N["vs"], N["ds"], N["st"]
    colori = colori_linee(d)
    out = [apri_capitolo(5, "turni", "Turni macchina e turni guida", "turni",
                         f'{fmt_n(N["vetture"])} turni macchina e {fmt_n(N["turni"])} turni guida: come sono fatti, '
                         f'quanto pesano a chi li guida e quanto costano.')]
    # ── turni macchina
    out.append('<h3 class="tema">Turni macchina</h3>')
    out.append(riquadri([
        tessera("Vetture", fmt_n(N["vetture"]), f'picco {fmt_n(N["piccoVetture"])} in linea'),
        tessera("Ore in linea", _durata(N["servizioVetture"]), f'su {_durata(N["nastroVetture"])} di nastro'),
        tessera("Utilizzo", _pct(N["utilizzo"]), "tempo in linea sul nastro"),
        tessera("km a vuoto", fmt_n(N["kmVuoto"], 0), f'{_pct(N["quotaVuoto"])} dei km totali'),
    ], "turni"))
    if vs:
        out.append(rc.gantt(ritocca_righe(rb.vehicle_gantt_rows(sorted(vs, key=lambda v: int(v.get("startMin") or 0))), nomi=True),
                            "La giornata di ogni vettura",
                            subtitle="Corse, fuorilinea e uscite dal deposito; nelle corse abbastanza lunghe il numero della linea.",
                            row_h=13, kinds=("trip", "deadhead", "pullout"), width=LARGO,
                            colori={"trip": VETTURE, "deadhead": "#a8a29e", "pullout": "#d6d3d1"}, etichette=True))
    # ── turni guida
    out.append('<h3 class="tema">Turni guida</h3>')
    composizione = " · ".join(f'{st["byType"].get(k, 0)} {rb.DUTY_TYPE_LABEL[k].lower()}' for k in rb.DUTY_TYPE_ORDER if st["byType"].get(k))
    out.append(riquadri([
        tessera("Turni guida", fmt_n(N["turni"]), composizione),
        tessera("Lavoro medio", _durata(N["lavoroMedio"]), f'nastro medio {_durata(N["nastroMedio"])}'),
        tessera("Conformità", "conforme" if not st["violations"] else f'{st["violations"]} violazioni',
                f'{st["warnings"]} avvisi' if st["warnings"] else "nessun avviso", "buono" if not st["violations"] else "critico"),
        tessera("Picco auto aziendali", f'{N["autoPicco"]}' if N["autoPicco"] is not None else "–",
                f'su {N["autoDisponibili"]} disponibili' if N["autoDisponibili"] is not None else "per i cambi in linea"),
    ], "turni"))
    if ds:
        ordinati = sorted(ds, key=lambda x: (int(x.get("nastroStartMin") or 0), str(x.get("driverId") or "")))
        out.append(rc.gantt(ritocca_righe(rb.duty_gantt_rows(ordinati)), "La giornata di ogni turno guida",
                            subtitle="Corse (col numero della linea dove ci sta); la linea sottile è lo stacco fra le riprese.",
                            row_h=12, label_w=110, kinds=("trip", "break", "car"), width=LARGO,
                            colori={"trip": CONDUCENTI_SFUMATURE[0], "break": "#a8a29e", "car": "#57534e"}, etichette=True))
        out.append('<div class="due">')
        out.append(rc.histogram([x / 60 for x in st["work"]], "Ore di lavoro per turno", 4, 0.5, 8, unit="turni",
                                subtitle="Quanti turni per mezz'ora di lavoro.", label=lambda lo, hi: f"{lo:.1f}".replace(".", ","),
                                color=CONDUCENTI, width=META) if st["work"] else "")
        tipi = [(rb.DUTY_TYPE_LABEL[k], st["byType"].get(k, 0), c) for k, c in
                zip(rb.DUTY_TYPE_ORDER, CONDUCENTI_SFUMATURE) if st["byType"].get(k)]
        out.append(f'<div>{rg.barra_parti(tipi, "Struttura dei turni", sottotitolo="Interi, semiunici, spezzati, supplementi.", fmt=lambda v: f"{fmt_n(v)} turni", width=META, height=40)}</div>')
        out.append("</div>")
        carico = _senza_numero(rb.render_carico(d, colore=CONDUCENTI, larghezza=LARGO)).replace(" Tutti i turni, uno per uno, nella sezione 6.6.", "")
        out.append(carico.replace("<h3>Carico di lavoro dei turni guida</h3>", "<h4>Il carico di lavoro</h4>"))
        if st["warningMsgs"] or st["violationMsgs"]:
            righe = [(msg, fmt_n(n), "violazione") for msg, n in st["violationMsgs"].most_common()] + \
                    [(msg, fmt_n(n), "avviso") for msg, n in st["warningMsgs"].most_common()]
            out.append("<h4>Verifiche normative</h4>")
            out.append(rb.table(["Esito della verifica", "Turni", "Gravità"], righe, numeric_from=1))
    out.append(render_conti(d, N))
    out.append(chiudi_capitolo())
    return "".join(out)


def render_conti(d: dict, N: dict) -> str:
    """I conti del piano: da dove viene il costo, per tipo di turno, e contro l'incasso."""
    ds, eco = N["ds"], N["eco"]
    out = ['<h3 class="tema">I conti del piano</h3>']
    tess = [tessera("Costo giornaliero", fmt_eur(N["costo"]), "vetture + conducenti"),
            tessera("Per corsa", fmt_eur(N["costo"] / max(1, N["nCorse"])), "costo medio"),
            tessera("Per ora in linea", fmt_eur(N["costo"] / max(1e-9, N["servizioVetture"] / 60)), "costo medio")]
    if eco:
        tess.append(tessera("Margine", fmt_eur(eco["margine"]), f'incasso {fmt_eur(eco["incasso"])}', "buono" if eco["margine"] >= 0 else "critico"))
    out.append(riquadri(tess, "turni"))
    comp = Counter()
    for x in ds:
        for k, v in (x.get("costBreakdown") or {}).items():
            if isinstance(v, (int, float)) and k != "total":
                comp[k] += float(v)
    tinte = list(CONDUCENTI_SFUMATURE) + ["#a8a29e", "#d6d3d1"]
    parti = [("Vetture", N["costoVetture"], VETTURE)]
    parti += [(rb.COST_COMPONENT_LABEL.get(k, k), v, tinte[i % len(tinte)])
              for i, (k, v) in enumerate(sorted(comp.items(), key=lambda kv: -kv[1])) if v > 0.005]
    if len(parti) == 1:
        parti.append(("Conducenti", N["costoGuida"], CONDUCENTI))
    out.append(rg.barra_parti(parti, "Di che cosa è fatto il costo giornaliero",
                              sottotitolo="Vetture e, per i conducenti, le voci del modello dei costi.", fmt=lambda v: fmt_eur(v), width=LARGO, height=44))
    reti = [r for r in ((eco or {}).get("reti") or []) if isinstance(r, dict)]
    if reti:
        out.append(rb.table(["Rete", "Corrispettivo", "km in linea", "km a vuoto pagati", "Incasso"],
                            [(r.get("nome") or r.get("rete") or "–",
                              f'{fmt_eur(r.get("corrispettivoKm"), 2)}/km' if r.get("corrispettivoKm") is not None else "–",
                              fmt_n(r.get("kmLinea") or 0, 1), fmt_n(r.get("kmVuotoPagati") or 0, 1), fmt_eur(r.get("euro") or 0))
                             for r in reti], numeric_from=1))
    senza = [str(x) for x in ((eco or {}).get("retiSenzaCorrispettivo") or [])]
    if senza:
        out.append(nota(f'Reti senza corrispettivo dichiarato, escluse dall\'incasso: {esc(", ".join(senza))}.'))
    if eco:
        out.append(nota(f'L\'incasso è il corrispettivo chilometrico ({esc(eco.get("fonte") or "contratto di servizio")}): '
                        f'{fmt_n(eco["kmLinea"], 1)} km in linea e {fmt_n(eco["kmVuotoPagati"], 1)} km a vuoto pagati. '
                        f'Il costo vetture è al netto delle penalità interne del motore.'))
    return "".join(out)


# ═══════════════════════════════════════════════════════════════
#  6. ASSEGNAZIONE DELLE VETTURE (centrale operativa)
# ═══════════════════════════════════════════════════════════════

def render_vetture(d: dict, N: dict) -> str:
    vs = N["vs"]
    out = [apri_capitolo(6, "vetture", "Assegnazione delle vetture", "turni",
                         "Per la centrale operativa: chi porta ogni vettura, quando esce e quando rientra, "
                         "e i passaggi in deposito che i fogli dei conducenti non scrivono.")]
    righe_schema = ritocca_righe(rb.righe_schema_cambi(d))
    dep = N["cambiDeposito"]
    if righe_schema:
        # lo schema unico della giornata: i passaggi in deposito (□, numerati come
        # la tabella qui sotto) e i cambi in linea (○, numerati come la tabella del
        # capitolo 7), col tratteggio rosso dove la vettura resta senza conducente
        marker = [{"row": c["vettura"], "at": c["at"], "until": None, "n": c["n"], "depot": True,
                   "text": f'{c["n"]}. {ora(c["at"])} in deposito: {c["lascia"]} → {c["prende"]}'} for c in dep]
        marker += [{"row": c["vettura"], "at": c["at"], "until": c["presa"] if c["ferma"] > 0 else None, "n": c["n"], "depot": False,
                    "text": f'{c["n"]}. {ora(c["at"])} {nome_fermata(c["luogo"])}: {c["lascia"]} → {c["prende"]}'}
                   for c in N["cambiLinea"]]
        out.append(rc.schema_cambi(righe_schema, marker, "Chi guida ogni vettura, ora per ora",
                                   subtitle="Ogni riga è una vettura, coi turni guida che la portano. I numeri nei quadrati sono le "
                                            "righe dei passaggi in deposito qui sotto, quelli nei cerchi le righe dei cambi in linea del capitolo 7.",
                                   colori=CONDUCENTI_SFUMATURE[:1] + ("#475569",), width=LARGO))
    tabella = []
    per_v = {r["label"]: r for r in righe_schema}
    for v in sorted(vs, key=lambda v: int(v.get("startMin") or 0)):
        segs = sorted((per_v.get(str(v.get("vehicleId"))) or {}).get("segments") or [], key=lambda s: s["start"])
        catena = " → ".join(f'<b>{esc(s["duty"])}</b> {ora(s["start"])}–{ora(s["end"])}' for s in segs)
        rientri = int(v.get("depotReturns") or 0)
        tabella.append(f'<tr><td><b>{esc(v.get("vehicleId"))}</b></td><td class="num">{ora(int(v.get("startMin") or 0))}</td>'
                       f'<td>{catena or "–"}</td><td class="num">{fmt_n(rientri) if rientri else "–"}</td>'
                       f'<td class="num">{ora(v.get("endMin"))}</td></tr>')
    if tabella:
        out.append("<h3>Il programma di ogni vettura</h3>")
        out.append('<table class="compatta"><thead><tr><th>Vettura</th><th class="num">Esce</th><th>Turni guida, in ordine</th>'
                   '<th class="num">Rientri a metà giornata</th><th class="num">Rientra</th></tr></thead><tbody>' + "".join(tabella) + "</tbody></table>")
    if dep:
        out.append("<h3>Passaggi di vettura in deposito</h3>")
        out.append(rb.table(["N.", "Vettura", "Rientra alle", "Riportata da", "Ripresa alle", "Ripresa da", "In deposito"],
                            [(c["n"], c["vettura"], ora(c["at"]), c["lascia"], ora(c["presa"]), c["prende"],
                              rb._durata_riserva(c["presa"] - c["at"]) if c["presa"] > c["at"] else "–") for c in dep],
                            numeric_from=6))
        out.append(nota("I fogli turno dei conducenti non riportano questi passaggi: in deposito l'assegnazione delle vetture "
                        "spetta alla centrale operativa, che li trova qui in ordine di ora."))
    out.append(chiudi_capitolo())
    return "".join(out)


# ═══════════════════════════════════════════════════════════════
#  7. CAMBI IN LINEA
# ═══════════════════════════════════════════════════════════════

def _coordinate_luogo(nome: str, gruppi: list[dict]) -> tuple | None:
    u = str(nome or "").strip().upper()
    for c in gruppi:
        cn = str(c.get("name") or "").strip().upper()
        if cn and (cn == u or cn in u or u in cn):
            pts = [(float(s["lat"]), float(s["lon"])) for s in c.get("stops") or [] if s.get("lat") is not None]
            if pts:
                return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    return None


def render_cambi(d: dict, N: dict) -> str:
    cambi = N["cambiLinea"]
    gruppi = [c for c in (_g(d, "network", "clusters", default=[]) or _g(d, "final", "crew", "clusters", default=[]) or [])
              if isinstance(c, dict) and c.get("stops")]
    out = [apri_capitolo(7, "cambi", "Cambi in linea", "turni",
                         f'{plurale(len(cambi), "volta", "volte")} al giorno una vettura passa da un conducente all\'altro lungo la linea: '
                         f'dove succede, a che ora, e se la vettura resta mai senza nessuno.')]
    if not cambi:
        out.append(nota("Nessun cambio in linea: ogni vettura resta allo stesso conducente per tutta la ripresa."))
        out.append(chiudi_capitolo())
        return "".join(out)
    piedi = sum(1 for c in cambi if c["arriva"] == "a piedi")
    fermi = [c["ferma"] for c in cambi if c["ferma"] > 0]
    out.append(riquadri([
        tessera("Cambi in linea", fmt_n(len(cambi)), f'in {plurale(len({c["luogo"] for c in cambi}), "luogo", "luoghi")}'),
        tessera("Chi prende arriva a piedi", fmt_n(piedi), f'{fmt_n(len(cambi) - piedi)} con l\'auto aziendale'),
        # come nel cruscotto: il valore e' il fermo piu' lungo, la nota in quanti cambi
        tessera("Vettura ferma senza conducente (max)", f'{max(fermi)}′' if fermi else "0′",
                f'in {plurale(len(fermi), "cambio", "cambi")}' if fermi else "mai",
                "attenzione" if fermi and max(fermi) > 10 else "buono"),
        tessera("Picco auto aziendali", f'{N["autoPicco"]}' if N["autoPicco"] is not None else "–",
                f'su {N["autoDisponibili"]} disponibili' if N["autoDisponibili"] is not None else ""),
    ], "turni"))
    per_luogo = defaultdict(list)
    for c in cambi:
        per_luogo[c["luogo"]].append(c)
    luoghi = []
    for lg, cs in per_luogo.items():
        xy = _coordinate_luogo(lg, gruppi)
        p = sum(1 for c in cs if c["arriva"] == "a piedi")
        f = max((c["ferma"] for c in cs), default=0)
        luoghi.append({"nome": nome_fermata(lg), "lat": xy[0] if xy else None, "lon": xy[1] if xy else None, "n": len(cs),
                       "dettaglio": f'{p} a piedi, {len(cs) - p} in auto' + (f', vettura ferma fino a {f}′' if f else "")})
    # i luoghi senza coordinate non stanno sulla mappa: li dice la nota, cosi' il totale torna
    fuori = sorted((x for x in luoghi if x["lat"] is None or x["lon"] is None), key=lambda x: (-x["n"], x["nome"]))
    nota_fuori = ("Senza coordinate, quindi non sulla mappa: "
                  + ", ".join(f'{x["nome"]} ({plurale(x["n"], "cambio", "cambi")})' for x in fuori) + ".") if fuori else ""
    mappa = rg.mappa_luoghi(luoghi, "Dove si cambia vettura", colore=CONDUCENTI, width=LARGO, height=400,
                            sottotitolo="Ogni cerchio è un luogo di cambio, grande quanto i cambi del giorno.", nota=nota_fuori)
    if mappa:
        out.append(mappa)
    elif luoghi:
        # nessun luogo ha le coordinate: niente mappa, ma i luoghi coi loro cambi si dicono lo stesso
        out.append(nota("<b>Dove si cambia vettura.</b> I luoghi di cambio non hanno coordinate nel progetto, quindi qui non c'è "
                        "la mappa: " + ", ".join(f'{esc(x["nome"])} ({plurale(x["n"], "cambio", "cambi")})'
                                                for x in sorted(luoghi, key=lambda x: (-x["n"], x["nome"]))) + "."))
    out.append(nota("Lo schema della giornata, vettura per vettura, è nel capitolo 6 («Chi guida ogni vettura, ora per ora»): "
                    "i cerchi numerati sono i cambi di questa tabella."))
    out.append(rb.table(["N.", "Ora", "Vettura", "Luogo", "Lascia", "Prende", "Chi prende arriva", "Vettura ferma"],
                        [(c["n"], ora(c["at"]), c["vettura"], nome_fermata(c["luogo"]), c["lascia"], c["prende"], c["arriva"],
                          f'{c["ferma"]}′ ({ora(c["at"])}–{ora(c["presa"])})' if c["ferma"] else "–") for c in cambi],
                        numeric_from=7))
    out.append(chiudi_capitolo())
    return "".join(out)


# ═══════════════════════════════════════════════════════════════
#  NOTA DI METODO
# ═══════════════════════════════════════════════════════════════

def render_metodo(d: dict, N: dict) -> str:
    out = ['<section class="cap metodo" style="--tema:' + TEMA["metodo"] + '">'
           '<header class="cap-testa" data-n="§"><div><h2 id="metodo">Nota di metodo</h2>'
           '<p class="cap-sintesi">Da dove vengono i numeri di questo documento.</p></div></header>']
    voci = [
        "<b>Orario e rete</b>: le corse, i percorsi e i nodi del progetto in Planning Studio, per il giorno-tipo indicato in copertina.",
        "<b>Turni macchina</b>: ottimizzazione a vincoli (CP-SAT) che copre ogni corsa col minor numero di vetture, "
        "con i fuorilinea e i rientri in deposito.",
        "<b>Turni guida</b>: tagli dei turni macchina nei nodi di cambio e accoppiamento dei pezzi, verificati con le regole "
        "del turno (nastro, lavoro, riprese, soste, intervallo pasto).",
        "<b>Carico di lavoro</b>: indice 0–100 dagli orari programmati (lavoro, quota di guida, guida senza scendere, pause, orari disagiati).",
        "<b>Domanda e territorio</b>: sezioni di censimento ISTAT, poli attrattori a 10 minuti a piedi dalle fermate, pendolari a livello comunale.",
        ("<b>Costi</b>: le vetture sono state ritoccate dopo il calcolo, quindi il costo vetture è rifatto con le tariffe "
         "uniche (fisso del mezzo, km in linea e a vuoto per tipo, rientri in deposito), come nel Confronto Scenari; "
         "il costo guida è quello dei turni."
         if N.get("vettureRitoccate") else
         "<b>Costi</b>: modello dei costi dello scenario; il costo vetture è al netto delle penalità interne del motore."),
    ]
    out.append('<ul class="metodo-l">' + "".join(f"<li>{v}</li>" for v in voci) + "</ul>")
    unit = (d.get("costs") or {}).get("unit") or rb.unit_cost_table(_g(d, "final", "params", default={}) or {})
    if unit:
        def _scen(u) -> str:
            return ' class="scen"' if str(u.get("source") or "").startswith(("scenario", "parametro")) else ""
        voci_u = "".join(f'<div class="u"><span>{esc(u.get("label"))}</span><b{_scen(u)}>'
                         f'{esc(rb.valore_it(u.get("value")))} {esc(u.get("unit") or "")}</b></div>' for u in unit)
        out.append(f'<h4>Valori unitari in uso</h4><div class="unitari">{voci_u}</div>'
                   f'<p class="nota">In arancio i valori fissati per questo scenario; gli altri sono quelli predefiniti del motore.</p>')
    out.append("</section>")
    return "".join(out)


# ═══════════════════════════════════════════════════════════════
#  IL DOCUMENTO
# ═══════════════════════════════════════════════════════════════

def _filigrana() -> str:
    """Una trama geometrica fitta e leggerissima: triangoli equilateri, come le
    sfaccettature del marchio, con un punto arancio a ogni vertice.

    E' un'immagine grande quanto una pagina A4 (210 × 297, in millimetri) con la
    trama dentro come motivo SVG, e nel documento sta in un <img> fisso: le
    immagini si stampano sempre, gli sfondi CSS no (Safari, e Chrome senza
    «grafica di sfondo»). In stampa un elemento fisso si ripete su ogni pagina."""
    w, h = 6.0, 5.196
    motivo = (f'<pattern id="t" width="{w}" height="{h * 2:.3f}" patternUnits="userSpaceOnUse">'
              f'<g fill="none" stroke="#1c1712" stroke-width="0.11" stroke-opacity="0.11">'
              f'<path d="M0 0L{w / 2} {h:.3f}L{w} 0M0 {h * 2:.3f}L{w / 2} {h:.3f}L{w} {h * 2:.3f}M0 {h:.3f}H{w}M0 0H{w}"/></g>'
              f'<g fill="#1c1712" fill-opacity="0.14"><circle cx="0" cy="0" r="0.22"/><circle cx="{w}" cy="0" r="0.22"/>'
              f'<circle cx="{w / 2}" cy="{h:.3f}" r="0.22"/><circle cx="0" cy="{h * 2:.3f}" r="0.22"/>'
              f'<circle cx="{w}" cy="{h * 2:.3f}" r="0.22"/></g></pattern>')
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 297" preserveAspectRatio="xMidYMid slice">'
           f'<defs>{motivo}</defs><rect width="210" height="297" fill="url(#t)"/></svg>')
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode()).decode("ascii")


def _stringa_css(testo: str) -> str:
    """Un testo dentro una stringa CSS (content: "…" dei margini di pagina).

    Non e' l'escape dell'HTML: qui contano la barra rovesciata, le virgolette e
    gli a capo, e il «<» va neutralizzato, perche' «</style>» dentro il CSS
    chiuderebbe il foglio di stile e il resto diventerebbe HTML."""
    out = []
    for ch in str(testo or ""):
        if ch in '\\"':
            out.append("\\" + ch)
        elif ch == "\n":
            out.append("\\A ")
        elif ord(ch) < 32 or ch in "<>&":
            out.append(f"\\{ord(ch):X} ")
        else:
            out.append(ch)
    return "".join(out)


def _testo_minimo(html: str) -> str:
    """Nessun testo dei grafici sotto TESTO_MIN. I grafici del documento sono
    disegnati alla loro larghezza di stampa (LARGO, META, TERZO), dove un'unita'
    e' un px: 9,5 unita' sono 7,1 pt. Un grafico piu' largo di LARGO si stampa
    ridotto di LARGO/W, e allora il minimo cresce in proporzione. I grafici
    restano disegnati dai loro moduli, condivisi con la relazione lunga: qui si
    alza solo il carattere troppo piccolo, il resto non cambia."""
    def per_grafico(m: re.Match) -> str:
        svg = m.group(0)
        vb = re.search(r'viewBox="0 0 ([\d.]+) ', svg)
        minimo = TESTO_MIN * (max(1.0, float(vb.group(1)) / LARGO) if vb else 1.0)
        return re.sub(r'font-size="([\d.]+)"', lambda f: f'font-size="{max(float(f.group(1)), minimo):g}"', svg)
    return re.sub(r'<svg\b[^>]*\bclass="chart[^"]*".*?</svg>', per_grafico, html, flags=re.S)


def _font_face() -> str:
    """Inter incorporato (assets/fonts, licenza OFL), nei pesi 400, 600 e 800,
    col nome «Inter Relazione»: un nome che nessun sistema ha installato, cosi'
    il documento usa sempre questi file e il PDF e' uguale su ogni macchina. Se
    un file manca, vale il font di sistema che segue in rc.FONT."""
    regole = []
    for peso in (400, 600, 800):
        uri = _immagine(f"fonts/inter-{peso}.woff2", "font/woff2")
        if uri:
            regole.append(f'@font-face {{ font-family: "Inter Relazione"; font-style: normal; font-weight: {peso}; '
                          f'font-display: block; src: url("{uri}") format("woff2"); }}')
    return "\n".join(regole) + "\n"


def css(testatina: str = "") -> str:
    """Il foglio di stile. `testatina` e' il testo in alto a sinistra di ogni
    pagina stampata (dalla seconda): titolo e data del documento."""
    return rc.CSS + _font_face() + f"""
/* ── Relazione ufficiale ─────────────────────────────────────────── */
html {{ -webkit-print-color-adjust: exact; print-color-adjust: exact; }}
body.uff {{ background: #f4f2ee; color: {INCHIOSTRO}; font-family: {rc.FONT}; font-size: 13px; }}
/* le cifre in colonna: tabelle, tessere e assi dei grafici */
.uff td, .uff th, .t-v, .uff .tile-v, .uff svg text {{ font-variant-numeric: tabular-nums; }}
.filigrana {{ position: fixed; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 0; pointer-events: none; }}
.uff .page {{ position: relative; z-index: 1; max-width: 1000px; padding: 28px 36px 40px; background: rgba(255,255,255,.86);
  box-shadow: 0 0 0 1px rgba(28,23,18,.06); }}
.uff h2 {{ border-top: none; margin: 0; padding: 0; font-size: 21px; letter-spacing: -.01em; }}
.uff h3 {{ font-size: 14.5px; margin: 20px 0 6px; }}
.uff h3.tema {{ display: flex; align-items: center; gap: 8px; color: var(--tema); text-transform: uppercase; letter-spacing: .06em; font-size: 12.5px;
  border-bottom: 2px solid var(--tema); padding-bottom: 4px; margin-top: 22px; }}
.uff h4 {{ font-size: 13px; margin: 14px 0 5px; }}
/* Una card sola in tutto il documento: bordo di 1 px e un filetto in alto nel
   colore della parte. Vale per figure, tessere, gruppi del cruscotto, numeri
   grandi e sintesi; dentro una card non c'e' un'altra card. */
.uff figure.viz, .gruppo, .t.grande, .riquadri .t, .uff .tile, .chiave {{ background: rgba(255,255,255,.95);
  border: 1px solid #e7e4de; border-top: 3px solid var(--tema, #d6d3d1); border-radius: 6px; }}
.uff figure.viz {{ margin: 10px 0 12px; padding: 10px 12px 6px; }}
.uff table {{ font-size: 11.5px; margin: 6px 0 10px; background: rgba(255,255,255,.92); }}
/* l'intestazione si ripete sulle pagine di continuazione; una riga non si spezza mai */
.uff thead {{ display: table-header-group; }}
.uff tr {{ break-inside: avoid; page-break-inside: avoid; }}
.intero {{ display: block; break-inside: avoid; page-break-inside: avoid; }}
.uff th {{ background: #f1eee8; }}
.uff th, .uff td {{ padding: 4px 7px; }}
.uff .nota {{ font-size: 11.5px; color: #57534e; margin: 4px 0 10px; }}
/* testata e marchi: il marchio della parte, col nome del modulo sotto */
.copertina, .cruscotto {{ --tema: {TEMA["analisi"]}; }}
.testata {{ display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-bottom: 12px;
  border-bottom: 2px solid var(--tema); }}
.marchio-c, .marchio-cap {{ display: flex; flex-direction: column; gap: 2px; }}
.marchio-c {{ align-items: flex-start; }}
.marchio-cap {{ align-items: flex-end; margin-left: auto; flex: none; }}
.marchio-c .m-logo {{ height: 54px; width: auto; display: block; }}
.marchio-cap .m-logo {{ height: 28px; width: auto; display: block; }}
.m-logo-t {{ font-weight: 800; letter-spacing: .04em; color: var(--tema); }}
.m-sotto {{ font-size: 9.5px; font-weight: 800; letter-spacing: .2em; text-transform: uppercase; color: var(--tema); white-space: nowrap; }}
.t-centro {{ font-size: 10.5px; letter-spacing: .22em; text-transform: uppercase; color: #78716c; text-align: center; }}
.marchio-sf {{ display: flex; flex-direction: column; align-items: flex-end; }}
.sf {{ font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-weight: 800; font-size: 24px; line-height: 1;
  letter-spacing: -.02em; color: {INCHIOSTRO}; }}
.sf-k {{ color: {ARANCIO}; }}
.sf-barra {{ display: block; width: 100%; height: 2px; border-radius: 2px; background: {ARANCIO}; margin-top: 4px;
  box-shadow: 0 0 6px rgba(235,82,0,.55); }}
.sf-sito {{ font-size: 9px; color: #78716c; letter-spacing: .06em; margin-top: 4px; }}
/* prima pagina: titolo, dati, sintesi, i quattro numeri, la giornata */
.copertina .titolo {{ margin: 22px 0 14px; }}
.occhiello {{ font-size: 11px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; color: var(--tema); }}
.copertina h1 {{ font-size: 34px; line-height: 1.1; margin: 6px 0 2px; letter-spacing: -.02em; }}
.sottotitolo {{ font-size: 16px; color: #57534e; margin-bottom: 14px; }}
.dati {{ display: grid; grid-template-columns: 1fr 1fr; gap: 6px 24px; margin: 0; padding: 10px 0 0; border-top: 1px solid #e7e4de; }}
.dati div {{ display: flex; flex-direction: column; gap: 1px; min-width: 0; }}
.dati dt {{ font-size: 9.5px; letter-spacing: .1em; text-transform: uppercase; color: #78716c; }}
.dati dd {{ margin: 0; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }}
.copertina .chiave {{ margin: 12px 0; padding: 10px 14px; }}
.numeri {{ display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 12px 0; }}
.t.grande {{ padding: 10px 12px; }}
.t.grande .t-l {{ font-size: 10px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; color: #57534e; }}
.t.grande .t-v {{ font-size: 30px; line-height: 1.1; letter-spacing: -.02em; margin: 4px 0 3px; }}
.t.grande .t-n {{ font-size: 11px; color: #57534e; line-height: 1.3; }}
/* pagina 2: cruscotto */
.pag-testa {{ padding: 4px 0 8px; margin-bottom: 10px; border-bottom: 2px solid var(--tema); }}
.pag-t {{ font-size: 21px; font-weight: 800; letter-spacing: -.01em; }}
.pag-s {{ font-size: 12.5px; color: #57534e; margin-top: 2px; }}
.barre {{ grid-template-columns: 1fr 1fr; }}
.gruppi {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 8px 0; }}
.gruppo {{ padding: 8px 10px 6px; }}
.g-t {{ font-size: 10px; font-weight: 800; letter-spacing: .14em; text-transform: uppercase; color: var(--tema); margin-bottom: 4px; }}
.g-c {{ display: grid; grid-template-columns: 1fr 1fr; gap: 6px 10px; }}
.t-l {{ font-size: 9.5px; color: #78716c; line-height: 1.2; }}
.t-v {{ font-size: 18px; font-weight: 800; line-height: 1.15; font-variant-numeric: tabular-nums; letter-spacing: -.01em; }}
.t-n {{ font-size: 9.5px; color: #78716c; line-height: 1.25; }}
.due {{ display: grid; grid-template-columns: 1fr 1fr; gap: 10px; align-items: start; }}
/* ogni grafico e' disegnato alla larghezza del suo posto in stampa (LARGO, META,
   TERZO): a schermo si allarga col posto, in stampa resta 1:1 */
.uff svg.chart {{ width: 100%; height: auto; }}
.due figure.viz {{ margin: 0 0 8px; }}
.chiave {{ padding: 8px 12px; margin: 8px 0; }}
.k-t {{ font-size: 10px; font-weight: 800; letter-spacing: .14em; text-transform: uppercase; color: var(--tema); margin-bottom: 4px; }}
.chiave ul {{ margin: 0; padding: 0; list-style: none; }}
.chiave li {{ position: relative; padding-left: 14px; margin: 3px 0; font-size: 12px; line-height: 1.4; }}
.chiave li::before {{ content: ""; position: absolute; left: 0; top: 6px; width: 7px; height: 7px; border-radius: 2px; background: var(--tema); }}
.indice {{ margin-top: 12px; padding-top: 8px; border-top: 1px solid #e7e4de; }}
.i-t {{ font-size: 10px; font-weight: 800; letter-spacing: .14em; text-transform: uppercase; color: #57534e; margin-bottom: 6px; }}
.i-c {{ display: grid; grid-template-columns: 1fr 1fr; gap: 4px 24px; font-size: 12px; }}
.indice a {{ color: {INCHIOSTRO}; text-decoration: none; padding: 3px 0; border-bottom: 1px dotted #d6d3d1; }}
/* capitoli */
.cap {{ margin-top: 34px; }}
.cap-testa {{ display: flex; align-items: center; gap: 14px; padding: 10px 0 10px; margin-bottom: 10px; border-bottom: 2px solid var(--tema); }}
.cap-testa::before {{ content: attr(data-n); flex: none; width: 44px; height: 44px; border-radius: 10px; background: var(--tema); color: #fff;
  font-weight: 800; font-size: 18px; display: flex; align-items: center; justify-content: center; letter-spacing: -.02em; }}
.vh {{ position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }}
.cap-sintesi {{ margin: 2px 0 0; color: #57534e; font-size: 12.5px; }}
.riquadri {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin: 8px 0 10px; }}
.riquadri .t {{ padding: 6px 9px; }}
.uff .kpis {{ gap: 8px; margin: 8px 0; }}
.uff .tile {{ padding: 6px 9px; }}
.uff .tile-l {{ font-size: 9.5px; color: #78716c; }}
.uff .tile-v {{ font-size: 18px; font-weight: 800; }}
.uff .tile-h {{ font-size: 9.5px; }}
.bl {{ display: inline-block; min-width: 26px; text-align: center; font-weight: 800; font-size: 10.5px; border-radius: 5px; padding: 1px 6px; margin: 1px 3px 1px 0; }}
table.linee td.lungo {{ color: #57534e; font-size: 10.5px; }}
/* orari e durate non vanno a capo («27–31′» su una riga): il percorso prende il resto */
table.linee td.num, table.linee th.num {{ white-space: nowrap; }}
table.compatta td {{ font-size: 11px; }}
/* tempi di percorrenza */
.pannelli {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }}
.fila-pannelli + .fila-pannelli {{ margin-top: 8px; }}
.pannello {{ padding: 2px 0 0; }}
.p-testa {{ display: flex; align-items: center; gap: 8px; font-size: 9.5px; color: #57534e; }}
.bollino-l {{ font-weight: 800; font-size: 11px; border-radius: 5px; padding: 1px 7px; }}
.p-versi {{ display: flex; flex-wrap: wrap; gap: 0 8px; }}
.verso i {{ display: inline-block; width: 7px; height: 7px; border-radius: 50%; border: 1.3px solid; margin-right: 4px; vertical-align: 0; }}
/* orario e realta': andata e ritorno affiancati, una fila per linea */
.op-fila {{ display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px 16px; }}
.op-verso .p-testa {{ flex-wrap: nowrap; }}
.op-nome {{ color: #44403c; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
.op-scarto {{ margin-left: auto; font-weight: 800; font-size: 10px; white-space: nowrap; font-variant-numeric: tabular-nums; color: #78716c; }}
.op-dett {{ font-size: 8.5px; color: #78716c; margin: 1px 0 3px; }}
.op-legenda {{ display: flex; flex-wrap: wrap; align-items: center; gap: 3px 14px; font-size: 9px; color: #57534e; margin: 2px 0 8px; }}
.op-legenda svg {{ vertical-align: middle; }}
.op-p {{ display: inline-block; width: 6px; height: 6px; border-radius: 50%; border: 1px solid #57534e; background: #fff; margin-right: 3px; vertical-align: 0; }}
.op-p.pieno {{ background: #57534e; }}
.op-el .bl {{ margin-left: 6px; }}
.op-in {{ font-size: 10.5px; color: #57534e; }}
.metodo-l {{ font-size: 12px; padding-left: 18px; }}
.unitari {{ columns: 2; column-gap: 22px; font-size: 10.5px; }}
.unitari .u {{ display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; border-bottom: 1px dotted #e7e4de; break-inside: avoid; }}
.unitari .u span {{ color: #57534e; }}
.unitari b.scen {{ color: {INCHIOSTRO}; font-weight: 800; }}
.metodo-l li {{ margin: 3px 0; }}
.chiusura {{ display: flex; justify-content: space-between; align-items: center; margin-top: 26px; padding-top: 10px; border-top: 1px solid #e7e4de;
  font-size: 10.5px; color: #78716c; }}
/* La pagina stampata: testatina in alto (titolo e data), il marchio <sf/> in
   basso a sinistra e «pagina N di M» in basso a destra, con i margin box di
   @page. La prima pagina ha solo <sf/>. Chi non li conosce (Safari) li ignora
   e stampa la pagina senza, il resto non cambia. */
@page {{ size: A4 portrait; margin: 15mm 11mm 15mm;
  @top-left {{ content: "{_stringa_css(testatina)}"; font: 600 7.5pt "Inter Relazione", "Segoe UI", sans-serif; color: #78716c; }}
  @bottom-left {{ content: "<sf/>"; font: 800 9pt ui-monospace, "SF Mono", Menlo, monospace; color: {ARANCIO}; }}
  @bottom-right {{ content: "pagina " counter(page) " di " counter(pages); font: 600 7.5pt "Inter Relazione", "Segoe UI", sans-serif; color: #78716c; }} }}
@page :first {{ @top-left {{ content: none; }} @bottom-right {{ content: none; }} }}
@media print {{
  body.uff {{ background: #fff; font-size: 12px; }}
  .uff .page {{ max-width: none; padding: 0; box-shadow: none; background: transparent; }}
  .uff h2 {{ page-break-before: auto; }}
  .chiusura {{ display: none; }}
  /* ogni capitolo comincia su una pagina sua: il bianco va a fine capitolo,
     dove si accetta, e non a meta' */
  .copertina, .cruscotto {{ break-after: page; page-break-after: always; }}
  .cap {{ break-before: page; page-break-before: always; margin-top: 0; }}
  .cap-testa {{ break-after: avoid; page-break-after: avoid; }}
  .cap-testa + * {{ break-before: avoid; page-break-before: avoid; }}
  .uff h3, .uff h4 {{ break-after: avoid; page-break-after: avoid; }}
  .gruppo, .pannello, figure.viz, .chiave {{ break-inside: avoid; page-break-inside: avoid; }}
  /* un grafico fatto di file di pannelli si divide fra una fila e l'altra,
     ma il titolo resta attaccato alla prima fila */
  .uff figure.viz.divisibile {{ break-inside: auto; page-break-inside: auto; }}
  .uff figure.viz.divisibile figcaption {{ break-after: avoid; page-break-after: avoid; }}
}}
"""


def build(d: dict) -> str:
    m = d.get("meta") or {}
    titolo = titolo_completo(d)
    N = numeri(d)
    parti = [render_copertina(d, N), render_cruscotto(d, N)]
    for render, nome in ((render_domanda, "domanda e territorio"), (render_linee, "linee e percorrenze"),
                         (render_scambi, "scambi e coincidenze"), (render_distribuzione, "corse nella giornata"),
                         (render_turni, "turni"), (render_vetture, "assegnazione delle vetture"),
                         (render_cambi, "cambi in linea"), (render_metodo, "nota di metodo")):
        parti.append(rb._capitolo(lambda dd, r=render: r(dd, N), d, nome))
    if m.get("allegati"):
        parti.append(rb._capitolo(rb.render_appendix, d, "allegati"))
    gen = _data_ora(m.get("generatedAt") or _dt.datetime.now().strftime("%Y-%m-%d %H:%M"))
    # il <title> (e quindi il nome proposto per il PDF) e' il nome completo dello scenario
    nome_file = str(m.get("scenarioName") or titolo)
    # <sf/> sta a pie' di pagina: in stampa nei margini (css), a schermo qui in fondo
    chiusura = (f'<footer class="chiusura"><span>{esc(titolo)} · relazione generata da Cerbero Scheduling Engine il {esc(gen)}</span>'
                f'{marchio_sf()}</footer>')
    return (f'<!doctype html><html lang="it"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1"><title>{esc(nome_file)}</title>'
            f'<style>{css(titolo)}</style></head><body class="uff">'
            f'<img class="filigrana" src="{_filigrana()}" alt="" aria-hidden="true">'
            f'<div class="page">{_testo_minimo("".join(parti))}{chiusura}</div></body></html>')
