"""Relazione di confronto fra due piani (report_confronto.py): A e B fianco a
fianco con la differenza B − A, con le stesse funzioni della relazione normale."""
import copy
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import report_builder as rb  # noqa: E402
import report_confronto as rcf  # noqa: E402
from test_report_builder import _con_cambi, _con_incasso, _dossier  # noqa: E402


def _piani(stessi_tm: bool):
    a = _con_incasso(_con_cambi(_dossier()))
    a["meta"].update({"scenarioId": "sc-1", "scenarioName": "15 vetture", "dssName": "32 turni (30 interi)"})
    b = copy.deepcopy(a)
    b["meta"].update({"scenarioId": "sc-1" if stessi_tm else "sc-2", "dssName": "32 turni tutti interi"})
    # B: un turno solo, intero, piu' economico; nessun cambio in deposito
    b["final"]["crew"]["driverShifts"] = [b["final"]["crew"]["driverShifts"][0]]
    b["final"]["crew"]["driverShifts"][0]["bdsValidation"] = {"violations": [], "warnings": []}
    b["final"]["crew"]["summary"].update({"totalDriverShifts": 1, "totalDailyCost": 300.0})
    b["final"]["crew"]["handovers"] = b["final"]["crew"]["handovers"][:1]
    return {"meta": {"title": "Confronto di prova", "generatedAt": "2026-11-29 13:30"}, "confronto": {"a": a, "b": b}}


def test_il_confronto_mette_a_e_b_fianco_a_fianco():
    d = _piani(stessi_tm=True)
    html = rb.build(d)
    for t in ("1. Sintesi del confronto", "2. Turni guida", "3. Turni macchina", "4. Cambi in linea",
              "5. Incasso per rete", "6. Come sono stati calcolati"):
        assert t in html, t
    assert "gli stessi turni macchina" in html and "Stessi turni macchina per A e B" in html
    assert "15 vetture · 32 turni (30 interi)" in html and "15 vetture · 32 turni tutti interi" in html
    assert "Cerbero" in html and "TransitIntel" not in html
    ka, kb = rcf.indicatori(d["confronto"]["a"]), rcf.indicatori(d["confronto"]["b"])
    assert ka["turni"] == 2 and kb["turni"] == 1
    assert round(kb["costo"] - ka["costo"], 2) == -300.0
    assert "B ha 1 turno guida in meno di A" in html and "costa € 300 al giorno in meno" in html
    s = rb.summary_of(d)
    assert s["confronto"] is True and s["a"]["turni"] == 2 and s["b"]["turni"] == 1


def test_le_differenze_hanno_il_verso_giusto():
    assert rcf.differenza(2, 1, str, -1) == ("−1", "meglio")      # un turno in meno: meglio
    assert rcf.differenza(100.0, 150.0, str, 1) == ("+50.0", "meglio")   # piu' incasso: meglio
    assert rcf.differenza(100.0, 150.0, str, -1)[1] == "peggio"   # piu' costo: peggio
    assert rcf.differenza(5, 5, str, -1) == ("=", "uguale")
    assert rcf.differenza(None, 5, str, -1) == ("–", "")
    assert rcf.differenza(5, 7, str, 0) == ("+2", "")             # voce neutra: nessun colore


def test_turni_macchina_diversi_si_confrontano_anche_le_vetture():
    d = _piani(stessi_tm=False)
    html = rb.build(d)
    assert "I due piani hanno turni macchina diversi" in html
    assert "Vetture in servizio per ora" in html and "Tipo di vettura" in html


def test_impostazioni_diverse_si_dichiarano():
    d = _piani(stessi_tm=True)
    d["confronto"]["b"]["final"]["params"] = {"weights": {"minDrivers": 10}, "crewConfig": {"bds": {
        "serviceType": "urbano", "vincoliGlobali": [{"tipo": "numerico", "tipologie": ["semiunico"], "max": 0, "label": "niente semiunici"}]}}}
    html = rb.build(d)
    assert "niente semiunici" in html and "impostazioni diverse" in html


def test_il_carico_di_lavoro_si_confronta_con_la_stessa_regola():
    import carico_turni as ct
    d = _piani(stessi_tm=True)
    html = rb.build(d)
    for voce in ("Indice di carico medio (0–100)", "Turni pesanti (indice ≥ 60)", "Guida senza scendere (max)",
                 "Senza una pausa di 15′ (max)", "Lavoro passato alla guida"):
        assert voce in html, voce
    assert "<h3>Carico di lavoro</h3>" in html and "Con la stessa regola per i due piani" in html
    ka = rcf.indicatori(d["confronto"]["a"])
    atteso = ct.carico_del_piano(d["confronto"]["a"]["final"]["crew"]["driverShifts"])
    assert ka["caricoMedio"] == atteso["indiceMedio"] and ka["pesanti"] == atteso["pesanti"]
    s = rb.summary_of(d)
    assert s["a"]["caricoMedio"] == round(atteso["indiceMedio"], 2)
