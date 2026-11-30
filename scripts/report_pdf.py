"""IL PDF DELLA RELAZIONE, FATTO DAL SERVER.

Riceve su stdin {"html": "..."}, il documento gia' generato da report_builder,
lo stampa in A4 con Chromium (Playwright) e scrive su stdout
{"pdf": <base64>, "ms": <durata>, "bloccate": [<indirizzi>]}.

Cosi' il PDF e' uguale per tutti e ha sempre testatina e numeri di pagina,
qualunque browser abbia chi lo scarica. E' lo stesso rendering dei test di
stampa (tests/test_stampa_relazione.py usa html_in_pdf): quello che i test
controllano e' quello che esce dal server.

Sicurezza. Il documento e' autosufficiente: font, marchi e mappe sono data URI,
non serve la rete. Allora:
- si carica con set_content, mai con goto su un indirizzo o su un file;
- JavaScript e' spento;
- ogni richiesta che non sia un data: viene interrotta (route) e annotata in
  «bloccate»: un testo iniettato nel dossier (un <img src="http://...">, un
  url() nel CSS) non puo' far chiamare indirizzi interni (SSRF);
- il contesto e' offline, senza permessi e senza service worker;
- l'ambiente del processo e' quello ristretto di lavori/python.ts: niente
  segreti, niente proxy.
Il tempo ha un tetto qui (TIMEOUT_MS) e uno nell'API (timeout del processo).

Uscita 3 con {"error": "chromium_assente"} se Playwright o Chromium non ci
sono: l'API risponde che il PDF dal server non c'e' e si stampa dal browser.
"""
from __future__ import annotations

import base64
import json
import sys
import time

TIMEOUT_MS = 30_000
USCITA_SENZA_CHROMIUM = 3


class ChromiumAssente(RuntimeError):
    """Playwright o il suo Chromium non sono installati."""


def html_in_pdf(html: str, timeout_ms: int = TIMEOUT_MS, bloccate: list | None = None) -> bytes:
    """Il PDF A4 del documento, con le regole di stampa del suo CSS (@page,
    margini, testatina e numeri di pagina). `bloccate`, se c'e', raccoglie gli
    indirizzi delle richieste interrotte."""
    try:
        from playwright.sync_api import Error as ErrorePlaywright
        from playwright.sync_api import sync_playwright
    except ImportError as e:
        raise ChromiumAssente(str(e)) from e
    bloccate = bloccate if bloccate is not None else []

    def filtro(route) -> None:
        url = route.request.url
        if url.startswith("data:"):
            route.continue_()
        else:
            bloccate.append(url[:200])
            route.abort()

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except ErrorePlaywright as e:
            raise ChromiumAssente(str(e).splitlines()[0][:300]) from e
        try:
            contesto = browser.new_context(java_script_enabled=False, offline=True, service_workers="block",
                                           accept_downloads=False, permissions=[])
            contesto.set_default_timeout(timeout_ms)
            contesto.route("**/*", filtro)
            pagina = contesto.new_page()
            pagina.set_content(html, wait_until="load", timeout=timeout_ms)
            return pagina.pdf(format="A4", print_background=True, prefer_css_page_size=True)
        finally:
            browser.close()


def main() -> int:
    inizio = time.monotonic()
    try:
        dati = json.loads(sys.stdin.read() or "{}")
        html = dati.get("html") if isinstance(dati, dict) else None
        if not isinstance(html, str) or not html.strip():
            print(json.dumps({"error": "html mancante"}))
            return 2
        bloccate: list[str] = []
        pdf = html_in_pdf(html, bloccate=bloccate)
    except ChromiumAssente as e:
        print(json.dumps({"error": "chromium_assente", "dettaglio": str(e)[:300]}))
        return USCITA_SENZA_CHROMIUM
    except Exception as e:                                       # noqa: BLE001
        print(json.dumps({"error": f"{type(e).__name__}: {str(e)[:300]}"}))
        return 1
    print(json.dumps({"pdf": base64.b64encode(pdf).decode("ascii"), "ms": round((time.monotonic() - inizio) * 1000),
                      "bloccate": bloccate[:50]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
