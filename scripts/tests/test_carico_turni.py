"""Il carico di lavoro dei turni guida (carico_turni.py): l'indice da 0 a 100,
le sue cinque parti e il riepilogo del piano. I casi sono in comune con
lib/carico-turni.ts (tests/fixtures/carico_turni_casi.json)."""
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import carico_turni as ct  # noqa: E402

CASI = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "carico_turni_casi.json"), encoding="utf-8"))


@pytest.mark.parametrize("caso", CASI["casi"], ids=lambda c: c["nome"])
def test_i_casi_comuni(caso):
    k = ct.carico_del_turno(caso["turno"])
    a = caso["atteso"]
    assert (k["indice"], k["classe"]) == (a["indice"], a["classe"])
    for campo in ("guida", "staffetta", "senzaPausa", "pause"):
        assert k[campo] == pytest.approx(a[campo]), campo
    assert k["quotaGuida"] == pytest.approx(a["quotaGuida"], abs=1e-6)
    for parte, v in a["punti"].items():
        assert k["punti"][parte] == pytest.approx(v, abs=1e-6), parte


def test_la_staffetta_di_sei_ore_a_mano():
    """Dodici corse una dietro l'altra dalle 07:55 alle 13:54, soste di 1–3′."""
    k = ct.carico_del_turno(CASI["casi"][0]["turno"])
    assert k["guida"] == 336 and k["staffetta"] == 359 and k["senzaPausa"] == 359 and k["pause"] == 0
    # 30·391/435 + 25·(336/391 − 0,5)/0,4 + 25 + 10 + 0 = 26,97 + 22,46 + 25 + 10 = 84,4
    assert k["indice"] == 84 and k["classe"] == "pesante"
    assert "5h59 di guida senza scendere" in k["motivi"] and "86% del lavoro alla guida" in k["motivi"]


def test_una_pausa_di_quindici_minuti_toglie_i_punti_delle_pause():
    senza, con = (ct.carico_del_turno(CASI["casi"][i]["turno"]) for i in (0, 1))
    assert senza["punti"]["pause"] == 10 and con["punti"]["pause"] == 0
    assert con["senzaPausa"] == 179 and con["pause"] == 1
    assert con["indice"] < senza["indice"]


def test_soste_di_sette_minuti_non_sono_una_staffetta():
    k = ct.carico_del_turno(CASI["casi"][2]["turno"])
    assert k["staffetta"] < 60 and k["punti"]["staffetta"] == 0 and k["classe"] == "leggero"


def test_alba_e_notte_e_due_riprese():
    k = ct.carico_del_turno(CASI["casi"][3]["turno"])
    assert k["punti"]["orario"] == 10 and k["pause"] >= 1
    assert "comincia alle 05:18" in k["motivi"] and "finisce alle 23:10" in k["motivi"]


def test_le_soglie_delle_classi():
    assert (ct.classe(59), ct.classe(60), ct.classe(39), ct.classe(40)) == ("medio", "pesante", "leggero", "medio")
    # mezzo in su come Math.round, non all'intero pari come round() di Python
    assert ct.arrotonda(84.5) == 85 and ct.arrotonda(62.5) == 63


def test_il_riepilogo_del_piano():
    p = ct.carico_del_piano([c["turno"] for c in CASI["casi"]])
    atteso = CASI["piano"]
    for k, v in atteso.items():
        assert p[k] == pytest.approx(v, abs=1e-6), k
    assert [t["turno"] for t in p["turni"]][:2] == ["T1", "T2"]
    assert ct.carico_del_piano([]) == {"turni": [], "n": 0}
