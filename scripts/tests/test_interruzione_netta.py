"""L'interruzione di un semiunico o di uno spezzato non contiene il pre-ripresa.

Il conducente riprende servizio 12' prima della prima corsa del secondo pezzo:
quei 12' sono LAVORO (pair_nastro_work li aggiunge) e non possono essere anche
interruzione. Il motore misurava l'interruzione come stacco lordo (ultimo
arrivo del primo pezzo -> prima partenza del secondo), e cosi':

- uno stacco di 80' passava per semiunico (minimo 75'), ma di interruzione vera
  ne ha 68: non e' un semiunico;
- uno stacco di 3h05 passava per spezzato (minimo 3h), ma e' un semiunico
  (2h53 di interruzione);
- nastro != lavoro + interruzione: i 12' erano contati due volte.

Nell'intero composto (cambio vettura senza interruzione) lo stacco e' attesa
retribuita, senza pre-ripresa: resta intero.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import crew_scheduler_v4 as v4  # noqa: E402
import crew_tools  # noqa: E402
from crew_scheduler_v4 import BDSConfig, PrePostRules  # noqa: E402
from optimizer_common import Cluster, DriverDutyV3, Segment  # noqa: E402

DEPOSITO = Cluster(id="c_dep", name="NODO", keywords=["NODO"], transfer_from_depot_min=10, stop_names=["NODO"])
CLUSTERS = [DEPOSITO]
BDS = BDSConfig()


def _seg(start, end, veh="U1", idx=None):
    """Un pezzo che esce e rientra in deposito col bus: niente trasferimenti,
    cosi' i conti del nastro sono a vista."""
    s = Segment(idx=start if idx is None else idx, vehicle_id=veh, vehicle_type="12m", trips=[],
                start_min=start, end_min=end, work_min=end - start,
                driving_min=end - start, first_stop="NODO", last_stop="NODO",
                first_cluster="c_dep", last_cluster="c_dep", half="full", cut_index=None)
    s.starts_at_depot = True
    s.ends_at_depot = True
    return s


def _turno(s1, s2, tipo="semiunico"):
    nastro, lavoro = v4.pair_nastro_work(s1, s2, BDS, CLUSTERS, tipo if tipo == "intero" else None)
    pt = v4.pre_turno_for(0)
    return DriverDutyV3(idx=0, driver_id="A001", duty_type=tipo, segments=[s1, s2],
                        nastro_start=s1.start_min - pt, nastro_end=s2.end_min,
                        nastro_min=nastro, work_min=lavoro,
                        driving_min=s1.driving_min + s2.driving_min,
                        interruption_min=s2.start_min - s1.end_min,
                        pre_turno_min=pt, transfer_min=0, transfer_back_min=0)


# ── la regola ──────────────────────────────────────────────────────

def test_l_interruzione_e_lo_stacco_meno_il_pre_ripresa():
    assert BDS.pre_post.pre_ripresa == 12 and BDS.pre_post.post_ripresa == 0
    assert v4.interruzione_netta(80, BDS.pre_post) == 68
    assert v4.interruzione_netta(185, BDS.pre_post) == 173
    assert v4.interruzione_netta(5, BDS.pre_post) == 0, "mai negativa"


def test_vale_il_pre_ripresa_della_configurazione():
    pp = PrePostRules(pre_ripresa=8, post_ripresa=3)
    assert v4.interruzione_netta(100, pp) == 89


def test_nastro_e_lavoro_piu_interruzione():
    """La prova del nove: con l'interruzione netta i conti tornano."""
    d = _turno(_seg(360, 480), _seg(600, 840, "U2"))
    d.duty_type = v4.classify_duty(d, BDS, CLUSTERS)
    assert d.duty_type == "semiunico"
    netta = v4.interruzione_del_turno(d, BDS.pre_post)
    assert netta == 120 - 12
    assert d.nastro_min == d.work_min + netta


# ── la classificazione ─────────────────────────────────────────────

def test_ottanta_minuti_di_stacco_non_fanno_un_semiunico():
    """80' di stacco = 68' di interruzione: sotto i 75' del semiunico. Col
    nastro oltre le 7h15 non e' nemmeno un intero composto: e' fuori norma."""
    d = _turno(_seg(300, 480), _seg(560, 800, "U2"))
    assert d.interruption_min == 80
    assert v4.classify_duty(d, BDS, CLUSTERS) == "invalido"
    d.duty_type = "semiunico"
    res = v4.validate_duty_bds(d, BDS, CLUSTERS)
    assert not res.classificazione_valida
    assert any("interruzione 68min < min 75min" in v for v in res.violations), res.violations


def test_tre_ore_e_cinque_di_stacco_sono_un_semiunico():
    """3h05 di stacco = 2h53 di interruzione: e' un semiunico, non uno spezzato."""
    d = _turno(_seg(360, 480), _seg(665, 900, "U2"))
    assert d.interruption_min == 185
    assert v4.classify_duty(d, BDS, CLUSTERS) == "semiunico"


def test_lo_spezzato_vuole_tre_ore_di_interruzione_vera():
    d = _turno(_seg(360, 480), _seg(672, 840, "U2"))
    assert v4.interruzione_del_turno(d, BDS.pre_post, "spezzato") == 180
    assert v4.classify_duty(d, BDS, CLUSTERS) == "spezzato"


def test_la_coppia_del_modello_usa_la_stessa_soglia():
    """_feasible_pair sceglie le coppie del CP-SAT: 86' di stacco (74' netti)
    non sono un semiunico; 87' (75' netti) si'."""
    rules = v4.SHIFT_RULES
    a = _seg(300, 480, idx=1)
    assert v4._feasible_pair(a, _seg(566, 760, "U2", idx=2), rules, CLUSTERS, BDS.pre_post) != "semiunico"
    assert v4._feasible_pair(a, _seg(567, 760, "U2", idx=3), rules, CLUSTERS, BDS.pre_post) == "semiunico"


# ── l'intero composto non cambia ───────────────────────────────────

def test_nell_intero_composto_lo_stacco_resta_intero():
    """Cambio vettura con 40' di stacco: attesa retribuita, lavoro = nastro,
    nessun pre-ripresa da togliere."""
    d = _turno(_seg(360, 520), _seg(560, 760, "U2"), tipo="intero")
    d.duty_type = v4.classify_duty(d, BDS, CLUSTERS)
    assert d.duty_type == "intero"
    assert v4.interruzione_del_turno(d, BDS.pre_post) == 40
    assert d.work_min == d.nastro_min


# ── quello che esce ────────────────────────────────────────────────

def test_lavoro_e_costo_contano_l_interruzione_netta():
    d = _turno(_seg(360, 480), _seg(600, 840, "U2"))
    d.duty_type = v4.classify_duty(d, BDS, CLUSTERS)
    wc = v4.compute_work_bds(d, BDS, CLUSTERS)
    assert wc.soste_fra_riprese_fr_min + wc.soste_fra_riprese_ir_min == 108


def test_la_verifica_dei_turni_salvati_restituisce_l_interruzione_netta():
    """crew_tools e' la verifica che l'editor e il riallineamento dei turni
    salvati chiamano: deve dare lo stesso numero del motore."""
    rep = crew_tools._duty_report(_classificato(_turno(_seg(360, 480), _seg(600, 840, "U2"))), BDS, CLUSTERS)
    assert rep["type"] == "semiunico"
    assert rep["interruptionMin"] == 108


def _classificato(d):
    d.duty_type = v4.classify_duty(d, BDS, CLUSTERS)
    return d
