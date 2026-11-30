"""La relazione ufficiale stampata in A4 (Chromium): niente pagine vuote o mezze
vuote a meta' capitolo, nessuna tessera e nessuna riga spezzate fra due
pagine, l'intestazione delle tabelle ripetuta, la testatina e il numero di
pagina dalla seconda in poi.

Serve Playwright per Python con Chromium, e poppler (pdftotext): se
mancano il test salta. Il dossier e' quello di prova, anonimizzato
(fixtures/dossier_relazione.json): i turni veri di un piano da 32 turni, con
fermate e luoghi rinominati.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from html.parser import HTMLParser

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

playwright = pytest.importorskip("playwright.sync_api")
if not shutil.which("pdftotext"):
    pytest.skip("serve pdftotext (poppler)", allow_module_level=True)

import report_builder as rb  # noqa: E402
import report_pdf  # noqa: E402
import report_ufficiale as ru  # noqa: E402

DOSSIER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "dossier_relazione.json")


def _pdf(html: str, font: list | None = None) -> bytes:
    """Il PDF della relazione, fatto come lo fa il server (report_pdf.html_in_pdf:
    JavaScript spento, rete bloccata): quello che questi test controllano e'
    quello che il server consegna. In `font`, se c'e', i caratteri incorporati
    che Chromium carica (famiglia, peso, stato): servono gli script della
    pagina, quindi si chiedono a parte."""
    try:
        dati = report_pdf.html_in_pdf(html)
    except report_pdf.ChromiumAssente as e:
        pytest.skip(f"Chromium non avviabile: {e}")
    if font is not None:
        with playwright.sync_playwright() as p:
            browser = p.chromium.launch()
            pagina = browser.new_page()
            pagina.set_content(html, wait_until="load")
            font.extend(pagina.evaluate("() => document.fonts.ready.then(() => [...document.fonts].map(f => [f.family, f.weight, f.status]))"))
            browser.close()
    return dati


@pytest.fixture(scope="module")
def stampa():
    d = json.load(open(DOSSIER, encoding="utf-8"))
    html = rb.build(d)
    cartella = tempfile.mkdtemp(prefix="relazione-")
    pdf = os.path.join(cartella, "relazione.pdf")
    font = []
    with open(pdf, "wb") as f:
        f.write(_pdf(html, font))
    def per_pagina(modo: str) -> list[str]:
        testo = subprocess.run(["pdftotext", modo, pdf, "-"], capture_output=True, text=True, check=True).stdout
        pagine = testo.split("\f")
        return pagine[:-1] if pagine and not pagine[-1].strip() else pagine
    # -layout tiene le colonne (tabelle), -raw l'ordine del documento (tessere)
    yield {"html": html, "pdf": pdf, "pagine": per_pagina("-layout"), "pagine_raw": per_pagina("-raw"), "cartella": cartella,
           "font": font}
    shutil.rmtree(cartella, ignore_errors=True)


def _riempimento(pdf: str) -> list[float]:
    """Per ogni pagina, fin dove arriva il contenuto: la posizione dell'ultima
    parola sopra il piede, come frazione dell'altezza utile. Una pagina «mezza
    vuota» e' una pagina col bianco in fondo; le etichette dei grafici SVG nel
    PDF sono testo, quindi contano anche i grafici. La testatina e il piede
    stanno nei margini (15 mm su 297) e restano fuori."""
    xml = subprocess.run(["pdftotext", "-bbox", pdf, "-"], capture_output=True, text=True, check=True).stdout
    out = []
    for pagina in re.findall(r"<page\b(.*?)</page>", xml, flags=re.S):
        h = float(re.search(r'height="([\d.]+)"', pagina).group(1))
        alto, basso = h * 0.06, h * 0.94
        fondi = [float(y) for y0, y in re.findall(r'<word xMin="[\d.]+" yMin="([\d.]+)" xMax="[\d.]+" yMax="([\d.]+)"', pagina)
                 if alto < float(y0) and float(y) < basso]
        out.append(max(0.0, (max(fondi, default=alto) - alto) / (basso - alto)))
    return out


class _Tessere(HTMLParser):
    """Le tessere nell'ordine del documento, come [etichetta, valore, nota]: quelle
    della relazione ufficiale (.t-l / .t-v / .t-n) e quelle riusate dalla
    relazione lunga (.tile-l / .tile-v / .tile-h)."""
    PARTE = {"t-l": 0, "tile-l": 0, "t-v": 1, "tile-v": 1, "t-n": 2, "tile-h": 2}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tessere, self._dove = [], None

    def handle_starttag(self, tag, attrs):
        cls = dict(attrs).get("class") or ""
        if tag == "div" and cls in self.PARTE:
            self._dove, self._buf = self.PARTE[cls], []
            if self._dove == 0:
                self.tessere.append(["", "", ""])

    def handle_endtag(self, tag):
        if self._dove is not None and tag == "div":
            if self.tessere:
                self.tessere[-1][self._dove] = " ".join("".join(self._buf).split())
            self._dove = None

    def handle_data(self, data):
        if self._dove is not None:
            self._buf.append(data)


def _norm(s: str) -> str:
    return " ".join(s.replace(" ", " ").split())


def _capitoli(stampa):
    """Pagina d'inizio di ogni capitolo: dove compare la sua testata (il numero
    nel riquadro e il titolo sulla stessa riga) fra le prime righe."""
    titoli = [("domanda", "01", "Domanda e territorio"), ("linee", "02", "Linee, percorsi e tempi di percorrenza"),
              ("scambi", "03", "Punti di scambio e coincidenze"), ("distribuzione", "04", "Le corse nella giornata"),
              ("turni", "05", "Turni macchina e turni guida"), ("vetture", "06", "Assegnazione delle vetture"),
              ("cambi", "07", "Cambi in linea"), ("metodo", "§", "Nota di metodo")]
    inizio = {}
    for id_, num, titolo in titoli:
        # il numero nel riquadro puo' finire sulla riga del titolo o su quella dopo
        testata = re.compile(rf"^\s*({re.escape(num)}\s+)?{re.escape(titolo)}\s*$")
        for i, p in enumerate(stampa["pagine"]):
            righe = [r for r in p.splitlines() if r.strip()]
            if any(testata.match(r) for r in righe[:6]):
                inizio[id_] = i
                break
    return [(i, t) for i, _, t in titoli], inizio


def test_ogni_capitolo_comincia_in_cima_a_una_pagina(stampa):
    titoli, inizio = _capitoli(stampa)
    assert set(inizio) == {i for i, _ in titoli}, f"capitoli non trovati in cima a una pagina: {set(i for i, _ in titoli) - set(inizio)}"
    assert list(inizio.values()) == sorted(inizio.values())
    assert inizio["domanda"] == 2, "pagina 1 la copertina, pagina 2 il cruscotto, il capitolo 01 a pagina 3"


def test_nessuna_pagina_vuota_ne_mezza_vuota_a_meta_capitolo(stampa):
    pagine = stampa["pagine"]
    for i, p in enumerate(pagine):
        utile = [r for r in p.splitlines() if r.strip() and not re.search(r"pagina \d+ di \d+|^\s*<sf/>\s*$", r)]
        assert len(utile) > 2, f"pagina {i + 1}: c'e' solo la testatina o il piede"
    _, inizio = _capitoli(stampa)
    fine_cap = sorted(inizio.values())[1:] + [len(pagine)]
    ultime = {f - 1 for f in fine_cap} | {0}          # l'ultima pagina di un capitolo puo' restare corta
    riemp = _riempimento(stampa["pdf"])
    assert len(riemp) == len(pagine)
    vuote = [(i + 1, round(r, 2)) for i, r in enumerate(riemp) if i not in ultime and r < 0.40]
    assert not vuote, f"pagine a meta' capitolo riempite meno del 40%: {vuote}"


def test_le_tessere_non_si_spezzano(stampa):
    """Etichetta, valore e nota di una tessera stanno sulla stessa pagina."""
    t = _Tessere()
    t.feed(stampa["html"])
    assert len(t.tessere) > 40
    pagine = [_norm(p) for p in stampa["pagine_raw"]]
    da = 0
    for etichetta, valore, nota in t.tessere:
        e = _norm(etichetta)
        dove = next((i for i in range(da, len(pagine)) if e and e in pagine[i]), None)
        if dove is None:
            continue
        for parte in (valore, nota):
            # la nota lunga va a capo: basta che ci sia la sua ultima parola
            fine = _norm(parte).split(" ")[-1] if parte else ""
            # un valore stretto puo' andare a capo («5:40–» / «1:40⁺¹»): si confronta senza spazi
            assert fine.replace(" ", "") in pagine[dove].replace(" ", ""), f"tessera «{etichetta}» a pagina {dove + 1}, «{parte}» no"
        da = dove


def test_le_tabelle_ripetono_l_intestazione(stampa):
    """Le tabelle che passano alla pagina dopo ripetono la riga d'intestazione
    in cima alla continuazione."""
    pagine = stampa["pagine"]
    controlli = [
        ("Turni guida, in ordine", re.compile(r"^\s*U\d{3}\s+\d{1,2}:\d{2}\s")),     # programma delle vetture
        ("Chi prende arriva", re.compile(r"^\s*\d{1,2}\s+\d{1,2}:\d{2}\s+U\d{3}\s")),  # cambi in linea
    ]
    for intestazione, riga in controlli:
        pagine_con_righe = [i for i, p in enumerate(pagine) if any(riga.match(r) for r in p.splitlines())]
        for i in pagine_con_righe:
            prima_riga = next(k for k, r in enumerate(pagine[i].splitlines()) if riga.match(r))
            sopra = "\n".join(pagine[i].splitlines()[:prima_riga])
            assert intestazione in sopra, f"pagina {i + 1}: righe della tabella senza l'intestazione «{intestazione}»"


def test_testatina_e_numero_di_pagina_dalla_seconda(stampa):
    pagine = stampa["pagine"]
    n = len(pagine)
    assert f"pagina 1 di {n}" not in pagine[0], "la prima pagina non ha il numero"
    assert "<sf/>" in pagine[0], "ma ha <sf/> a pie' di pagina"
    for i in range(1, n):
        assert f"pagina {i + 1} di {n}" in pagine[i], f"pagina {i + 1} senza numero"
        prima = next(r for r in pagine[i].splitlines() if r.strip())
        assert prima.strip() == "Progetto di prova · domenica 29 novembre 2026", f"pagina {i + 1}: testatina «{prima.strip()}»"


def _righe(pdf: str, pagina: int) -> list[str]:
    """Le righe di una pagina (pdftotext -f N -l N), senza testatina, piede e righe vuote."""
    t = subprocess.run(["pdftotext", "-layout", "-f", str(pagina), "-l", str(pagina), pdf, "-"],
                       capture_output=True, text=True, check=True).stdout
    return [r.strip() for r in t.splitlines()
            if r.strip() and not re.search(r"pagina \d+ di \d+|^\s*<sf/>\s*$|· domenica 29 novembre 2026$", r)]


def test_pagina_1_racconta_l_esito_e_pagina_2_e_il_cruscotto(stampa):
    p1 = _righe(stampa["pdf"], 1)
    testo1 = "\n".join(p1)
    assert any(r == "Progetto di prova" for r in p1) and "domenica 29 novembre 2026" in testo1
    assert "In sintesi".upper() in testo1.upper()
    for voce in ("Costo giornaliero", "Corse", "Vetture", "Turni guida"):
        assert voce.upper() in testo1.upper(), voce
    assert "La giornata" in testo1
    assert "340 corse" not in testo1 and "30/11/2026 17:06" in testo1
    assert "Il turno più pesante è" in testo1
    p2 = _righe(stampa["pdf"], 2)
    assert p2[0] == "Cruscotto", p2[:2]
    assert "Nota di metodo" in p2[-1], f"la pagina 2 finisce con l'indice, non con «{p2[-1]}»"
    assert "In sintesi".upper() not in "\n".join(p2).upper()


def test_argos_trova_ancora_tutti_i_capitoli(stampa):
    """ti_report_read divide la relazione agli <h2> e cerca i capitoli per numero."""
    h2 = re.findall(r'<h2 id="([a-z]+)">(.*?)</h2>', stampa["html"])
    assert [i for i, _ in h2] == [i for i, _ in ru.TOC[1:]]
    assert all(re.search(r'class="vh">\d+\. ', t) for i, t in h2 if i != "metodo")


def test_nel_pdf_solo_inter_e_un_monospazio(stampa):
    """Il testo e' tutto in Inter, incorporato nel documento (non quello del
    sistema: il CSS non lo nomina), piu' un monospazio per <sf/> a pie' di
    pagina. Niente SF Pro, Segoe UI o DejaVu Sans."""
    if not shutil.which("pdffonts"):
        pytest.skip("serve pdffonts (poppler)")
    righe = subprocess.run(["pdffonts", stampa["pdf"]], capture_output=True, text=True, check=True).stdout.splitlines()[2:]
    nomi = {r.split()[0].split("+")[-1] for r in righe if r.strip()}
    assert any(n.startswith("Inter-") for n in nomi)
    # ed e' l'Inter del documento, non quello installato: i tre pesi incorporati
    # sono caricati (nel contenitore dei test Inter c'e' anche di sistema)
    caricati = sorted((int(w), st) for fam, w, st in stampa["font"] if fam.strip('"') == "Inter Relazione")
    assert caricati == [(400, "loaded"), (600, "loaded"), (800, "loaded")], stampa["font"]
    estranei = [n for n in nomi if not n.startswith("Inter-") and "Mono" not in n and "Menlo" not in n and "Courier" not in n]
    assert not estranei, f"font che non dovrebbero esserci: {estranei}"


# pdftotext -bbox misura il riquadro del glifo: con Inter un testo di 7 pt esatti
# ha un riquadro alto 11,94 pt (tarato stampando «7pt» e un SVG di 18,67 unita'
# ridotto alla meta': stesso valore)
ALTEZZA_7PT = 11.9


def test_nessun_testo_sotto_i_7_punti(stampa):
    """Ne' nel testo ne' nei grafici: i grafici sono disegnati alla loro
    larghezza di stampa e il loro testo non scende sotto 9,5 unita'. Fuori dal
    conto solo testatina e pie' di pagina (nei margini, 7,5 pt)."""
    xml = subprocess.run(["pdftotext", "-bbox", stampa["pdf"], "-"], capture_output=True, text=True, check=True).stdout
    piccoli = []
    for n, pagina in enumerate(re.findall(r"<page\b(.*?)</page>", xml, flags=re.S), 1):
        h = float(re.search(r'height="([\d.]+)"', pagina).group(1))
        for y0, y1, parola in re.findall(r'<word xMin="[\d.]+" yMin="([\d.]+)" xMax="[\d.]+" yMax="([\d.]+)">([^<]+)</word>', pagina):
            if h * 0.06 < float(y0) < h * 0.94 and float(y1) - float(y0) < ALTEZZA_7PT:
                piccoli.append((n, parola, round((float(y1) - float(y0)) * 7 / 11.94, 1)))
    assert not piccoli, f"{len(piccoli)} parole sotto i 7 pt, per esempio {piccoli[:8]}"


def test_il_capitolo_delle_linee_sta_in_due_pagine(stampa):
    """La tabella delle linee in una pagina; il grafico a scala comune, i
    pannelli delle sole linee che cambiano e la nota delle costanti nella
    seconda (prima erano 20 pannelli su tre pagine)."""
    _, inizio = _capitoli(stampa)
    assert inizio["scambi"] - inizio["linee"] <= 2, inizio
