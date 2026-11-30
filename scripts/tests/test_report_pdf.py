"""Il PDF della relazione fatto dal server (report_pdf.py): uguale a quello
dei test di stampa, veloce, e chiuso alla rete. Serve Playwright con Chromium
e poppler: senza, il test salta (salvo quello sull'uscita senza Chromium)."""
import base64
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time

import pytest

CARTELLA = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, CARTELLA)
SCRIPT = os.path.join(CARTELLA, "report_pdf.py")
DOSSIER = os.path.join(CARTELLA, "tests", "fixtures", "dossier_relazione.json")


def _lancia(ingresso: dict, prima: str = "") -> subprocess.CompletedProcess:
    """report_pdf.py come lo lancia l'API: JSON su stdin, JSON su stdout."""
    codice = prima + f"import runpy, sys; sys.argv = [{SCRIPT!r}]; runpy.run_path({SCRIPT!r}, run_name='__main__')"
    return subprocess.run([sys.executable, "-c", codice], input=json.dumps(ingresso), capture_output=True, text=True, timeout=120)


def test_senza_chromium_esce_con_3_e_lo_dice():
    """Senza Playwright l'API riceve l'uscita 3 e risponde «stampa dal browser»."""
    r = _lancia({"html": "<p>x</p>"}, prima="import sys; sys.modules['playwright'] = None; sys.modules['playwright.sync_api'] = None; ")
    assert r.returncode == 3 and json.loads(r.stdout)["error"] == "chromium_assente"
    r = _lancia({})
    assert r.returncode == 2 and json.loads(r.stdout)["error"] == "html mancante"


pytest.importorskip("playwright.sync_api")
if not shutil.which("pdftotext"):
    pytest.skip("serve pdftotext (poppler)", allow_module_level=True)

import report_builder as rb  # noqa: E402
import report_pdf  # noqa: E402


def _testo_per_pagina(pdf: bytes) -> list[str]:
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as f:
        f.write(pdf)
    try:
        t = subprocess.run(["pdftotext", "-layout", f.name, "-"], capture_output=True, text=True, check=True).stdout
    finally:
        os.unlink(f.name)
    pagine = t.split("\f")
    return pagine[:-1] if pagine and not pagine[-1].strip() else pagine


def test_il_pdf_del_server_e_quello_dei_test_pagina_per_pagina_e_in_meno_di_10_secondi():
    html = rb.build(json.load(open(DOSSIER, encoding="utf-8")))
    try:
        diretto = report_pdf.html_in_pdf(html)
    except report_pdf.ChromiumAssente as e:
        pytest.skip(f"Chromium non avviabile: {e}")
    t0 = time.monotonic()
    r = _lancia({"html": html})
    durata = time.monotonic() - t0
    assert r.returncode == 0, r.stdout[:300] + r.stderr[-300:]
    uscita = json.loads(r.stdout)
    dal_server = base64.b64decode(uscita["pdf"])
    assert dal_server[:5] == b"%PDF-"
    assert _testo_per_pagina(dal_server) == _testo_per_pagina(diretto)
    assert uscita["bloccate"] == [], "il documento non chiede niente alla rete"
    assert durata < 10, f"{durata:.1f} s"


class _Spia(http.server.BaseHTTPRequestHandler):
    arrivate: list = []

    def do_GET(self):                                           # noqa: N802
        _Spia.arrivate.append(self.path)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"x")

    def log_message(self, *a):
        pass


def test_niente_rete_e_niente_script():
    """Un HTML con richieste verso un indirizzo (qui un server locale che conta
    le chiamate) e uno script: le richieste si fermano prima di partire, lo
    script non gira. E' il caso di un testo iniettato nel dossier (SSRF)."""
    server = http.server.HTTPServer(("127.0.0.1", 0), _Spia)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    _Spia.arrivate = []
    html = (f'<html><head><link rel="stylesheet" href="{base}/foglio.css">'
            f'<style>body{{background:url({base}/sfondo.png)}} @font-face{{font-family:x;src:url({base}/font.woff2)}}</style></head>'
            f'<body><img src="{base}/immagine.png"><iframe src="{base}/riquadro"></iframe>'
            f'<script src="{base}/codice.js"></script><script>document.body.innerHTML = "SCRIPT ESEGUITO"</script>'
            f'<p style="font-family:x">testo innocuo</p></body></html>')
    try:
        r = _lancia({"html": html})
    finally:
        time.sleep(0.3)
        server.shutdown()
    if r.returncode == 3:
        pytest.skip("Chromium non avviabile")
    assert r.returncode == 0, r.stdout[:300]
    uscita = json.loads(r.stdout)
    assert _Spia.arrivate == [], f"richieste arrivate: {_Spia.arrivate}"
    bloccate = " ".join(uscita["bloccate"])
    for pezzo in ("/foglio.css", "/immagine.png", "/riquadro", "/sfondo.png"):
        assert pezzo in bloccate, pezzo
    testo = " ".join(_testo_per_pagina(base64.b64decode(uscita["pdf"]))).split()
    assert "innocuo" in testo and "ESEGUITO" not in testo
