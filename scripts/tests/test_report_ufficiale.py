"""La relazione ufficiale (report_ufficiale.py): cruscotto in prima pagina, i
capitoli nell'ordine del ragionamento, i marchi, i colori delle linee."""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import report_builder as rb  # noqa: E402
import report_grafici as rg  # noqa: E402
import report_ufficiale as ru  # noqa: E402
from test_report_builder import _con_cambi, _con_incasso, _dossier, _duty, _piece  # noqa: E402


def _con_linee(d):
    """Due linee coi colori del Planning Studio, corse in andata e ritorno, nodi con le coordinate."""
    d = json.loads(json.dumps(d))
    d["meta"]["scenarioName"] = "Scenario di prova · 6 corse"
    d["network"]["lines"] = [{"name": "1/4", "routeId": "r1", "color": "#FF9900", "trips": 4, "km": 12.5, "longName": "LINEA 1-4  NORD - SUD"},
                             {"name": "3", "routeId": "r3", "color": None, "trips": 2}]
    d["network"]["clusters"] = [{"name": "Nodo Nord", "stops": [{"name": "Nord A", "lat": 43.60, "lon": 13.50},
                                                                {"name": "Nord B", "lat": 43.601, "lon": 13.501}]},
                                {"name": "Nodo Sud", "stops": [{"name": "Sud A", "lat": 43.58, "lon": 13.52}]}]
    v = d["final"]["vsp"]["vehicleShifts"][0]
    for t in v["trips"]:
        if t.get("type") == "trip" and t.get("routeName") == "1/4":
            t["firstStopName"], t["lastStopName"] = ("Capolinea Nord", "Capolinea Sud") if t["departureMin"] == 440 else ("Capolinea Sud", "Capolinea Nord")
    return d


def test_regge_un_dossier_vuoto_e_dice_tutti_i_capitoli():
    html = rb.build({})
    assert "<h1>" in html and "Relazione del programma di esercizio" in html
    for _, titolo in ru.TOC[1:]:
        assert titolo in html, titolo
    assert "non e' stato prodotto" not in html.replace("&#x27;", "'")


def test_il_titolo_e_il_nome_dello_scenario_e_ci_sono_i_due_marchi():
    html = rb.build(_con_linee(_dossier()))
    assert "<title>Scenario di prova · 6 corse</title>" in html
    assert "<h1>Scenario di prova · 6 corse</h1>" in html
    # Cerbero · Scheduling Engine, dall'immagine del repository (dentro il documento)
    assert 'class="m-cerbero"' in html and 'src="data:image/png;base64,' in html and "Scheduling Engine" in html
    # <sf/>: parentesi nell'arancio del marchio
    assert '<span class="sf-k">&lt;</span>sf<span class="sf-k">/&gt;</span>' in html and "samuelefelici.com" in html
    # la filigrana geometrica, fitta e leggera, su tutte le pagine: un'immagine
    # fissa e non uno sfondo, cosi' esce in stampa anche senza «grafica di sfondo»
    assert '<img class="filigrana" src="data:image/svg+xml;base64,' in html and "body.uff::before" not in html


def test_i_capitoli_seguono_l_ordine_del_ragionamento():
    html = rb.build(_con_cambi(_con_linee(_dossier())))
    pos = [html.index(f'id="{i_}"') for i_, _ in ru.TOC]
    assert pos == sorted(pos), "cruscotto, domanda, linee, scambi, distribuzione, turni, vetture, cambi, metodo"
    # la relazione lunga di prima resta disponibile a parte
    assert "4. Metodo e modelli matematici" in rb.build_esteso(_dossier())


def test_il_cruscotto_ha_i_numeri_che_contano_coi_colori_dei_temi():
    d = _con_incasso(_con_linee(_dossier()))
    html = rb.build(d)
    cr = html[html.index('id="cruscotto"'):html.index('id="domanda"')]
    for voce in ("Costo giornaliero", "Incasso giornaliero", "Margine", "Corse", "km in linea", "Vetture (turni macchina)",
                 "Turni guida", "Lavoro medio", "Conformità", "Carico medio", "Cambi in linea"):
        assert voce in cr, voce
    assert "€ 688" in cr, "costo del documento: vetture al netto delle penalità (88) + guida (600)"
    assert f'<div class="t-v" style="color:{ru.CRITICO}">−€ 602</div>' in cr, "il margine negativo in rosso"
    for tema in ("economia", "servizio", "vetture", "guida", "qualita", "cambi"):
        assert f'--tema:{ru.TEMA[tema]}' in cr, tema
    assert "In sintesi" in cr and "La giornata" in cr


def test_linee_coi_loro_colori_e_tempi_di_percorrenza_nella_giornata():
    html = rb.build(_con_linee(_dossier()))
    cap = html[html.index('id="linee"'):html.index('id="scambi"')]
    assert '<span class="bl" style="background:#ff9900;color:#0f172a">1/4</span>' in cap, "arancio: numero scuro"
    assert ">NORD - SUD<" in cap, "il nome lungo senza «LINEA 1-4»"
    assert 'class="pannello"' in cap and "<strong>Tempi di percorrenza nell&#x27;arco della giornata</strong>" in cap
    assert "verso Capolinea Sud" in cap and "verso Capolinea Nord" in cap
    # la distribuzione delle corse: colonne per linea e mappa di calore
    dist = html[html.index('id="distribuzione"'):html.index('id="turni"')]
    assert "Corse in partenza ora per ora, per linea" in dist and "Il ritmo di ogni linea" in dist


def test_i_versi_di_una_linea():
    corse = [{"firstStopName": "A", "lastStopName": "B", "departureMin": 400, "arrivalMin": 430},
             {"firstStopName": "B", "lastStopName": "A", "departureMin": 440, "arrivalMin": 465},
             {"firstStopName": "A", "lastStopName": "B", "departureMin": 470, "arrivalMin": 502}]
    v = ru.versi_della_linea(corse)
    assert [x["nome"] for x in v] == ["verso B", "verso A"]
    assert v[0]["corse"] == [(400, 30), (470, 32)] and v[1]["corse"] == [(440, 25)]
    circ = ru.versi_della_linea([{"firstStopName": "A", "lastStopName": "A", "departureMin": 400, "arrivalMin": 430}])
    assert [x["nome"] for x in circ] == ["circolare"]


def test_vetture_per_la_centrale_operativa_e_cambi_in_linea():
    d = _con_cambi(_con_linee(_dossier()))
    d["final"]["crew"]["handovers"][0]["clusterName"] = "Nodo Nord"
    html = rb.build(d)
    vet = html[html.index('id="vetture"'):html.index('id="cambi"')]
    assert "Chi guida ogni vettura, ora per ora" in vet and "Il programma di ogni vettura" in vet
    assert "Passaggi di vettura in deposito" in vet and "centrale operativa" in vet
    cam = html[html.index('id="cambi"'):html.index('id="metodo"')]
    assert "Dove si cambia vettura" in cam and "Nodo Nord" in cam, "la mappa dei luoghi di cambio"
    assert "Lo schema dei cambi in linea" in cam
    assert "10′ (11:40–11:50)" in cam, "la vettura ferma senza conducente"


def test_un_capitolo_rotto_non_si_porta_via_il_documento(monkeypatch):
    def esplode(_d, _n):
        raise KeyError("campo cambiato")
    monkeypatch.setattr(ru, "render_scambi", esplode)
    html = rb.build(_con_linee(_dossier()))
    assert "non e' stato prodotto" in html
    assert 'id="distribuzione"' in html and 'id="cambi"' in html


def test_i_colori_chiari_si_scuriscono_per_punti_e_tratti():
    assert rg.tratto("#ffff00") != "#ffff00" and rb._luminanza(rg.tratto("#ffff00")) < 0.42
    assert rg.tratto("#1d4ed8") == "#1d4ed8"


def test_la_sintesi_elenca_i_capitoli_nuovi():
    s = rb.summary_of(_dossier())
    assert s["sections"][0] == "Cruscotto" and "7. Cambi in linea" in s["sections"]


def test_la_testatina_di_stampa_non_esce_dalla_stringa_css():
    """Il nome dello scenario va nella testatina delle pagine stampate, dentro una
    stringa CSS: virgolette, barre e «</style>» non devono chiuderla."""
    assert ru._stringa_css('a "b" \\ c') == 'a \\"b\\" \\\\ c'
    assert ru._stringa_css("x</style><script>") == "x\\3C /style\\3E \\3C script\\3E "
    assert ru._stringa_css("riga\nnuova") == "riga\\A nuova"
    d = _con_linee(_dossier())
    d["meta"]["scenarioName"] = 'Prova "x" </style><script>alert(1)</script>'
    html = rb.build(d)
    stile = html[html.index("<style>"):html.index("</style>") + 8]
    assert "<script" not in stile and "alert(1)" in stile, "il nome resta nel CSS, neutralizzato"
    assert "<script>alert(1)" not in html
    assert '@top-left { content: "Prova \\"x\\" \\3C /style\\3E ' in stile
