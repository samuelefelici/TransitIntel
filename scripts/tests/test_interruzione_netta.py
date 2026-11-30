"""L'interruzione di un semiunico o di uno spezzato è solo il tempo fermo in deposito.

È lavoro tutto quello che il conducente fa: fuorilinea, trasferimenti in auto,
pre e post-ripresa. Non è lavoro solo il tempo fermo in deposito fra le due
riprese: quella è l'interruzione. Quindi nastro = lavoro + interruzione.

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

def test_fra_due_pezzi_col_bus_in_deposito_l_interruzione_e_lo_stacco_meno_il_pre_ripresa():
    assert BDS.pre_post.pre_ripresa == 12 and BDS.pre_post.post_ripresa == 0
    assert v4.interruzione_fra_pezzi(_seg(300, 480), _seg(560, 700, "U2"), BDS.pre_post, CLUSTERS) == 68
    assert v4.interruzione_fra_pezzi(_seg(300, 480), _seg(665, 700, "U2"), BDS.pre_post, CLUSTERS) == 173
    assert v4.interruzione_fra_pezzi(_seg(300, 480), _seg(485, 700, "U2"), BDS.pre_post, CLUSTERS) == 0, "mai negativa"


def test_vale_il_pre_ripresa_della_configurazione():
    pp = PrePostRules(pre_ripresa=8, post_ripresa=3)
    assert v4.interruzione_fra_pezzi(_seg(300, 480), _seg(580, 700, "U2"), pp, CLUSTERS) == 89


def _in_linea(start, end, veh="U1", inizio=False, fine=False):
    """Un pezzo che comincia (inizio) o finisce (fine) in linea al NODO: lì si
    arriva e si riparte in auto aziendale (10′ dal deposito)."""
    s = _seg(start, end, veh)
    if inizio:
        s.starts_at_depot = False
    if fine:
        s.ends_at_depot = False
    return s


def test_le_auto_fra_i_pezzi_sono_lavoro():
    """Il primo pezzo finisce in linea (10′ d'auto al deposito), il secondo
    comincia in linea (5′ di pre-turno e 10′ d'auto): 76′ di stacco sono 51′
    fermi in deposito, non 64."""
    a, b = _in_linea(360, 414, fine=True), _in_linea(490, 812, "U2", inizio=True)
    assert v4.lavoro_fra_pezzi(a, b, BDS.pre_post, CLUSTERS) == (10, 15)
    assert v4.interruzione_fra_pezzi(a, b, BDS.pre_post, CLUSTERS) == 76 - 10 - 15


def test_nel_turno_nastro_e_lavoro_piu_interruzione_anche_con_le_auto():
    a, b = _in_linea(360, 480, fine=True), _in_linea(680, 840, "U2", inizio=True)
    nastro, lavoro = v4.pair_nastro_work(a, b, BDS, CLUSTERS)
    assert nastro == lavoro + v4.interruzione_fra_pezzi(a, b, BDS.pre_post, CLUSTERS)


def test_anche_l_andata_in_auto_della_prima_ripresa_e_lavoro():
    s = _in_linea(400, 700, inizio=True)
    nastro, lavoro = v4.single_nastro_work(s, BDS, CLUSTERS)
    assert nastro == lavoro == 300 + 5 + 10


def test_nastro_e_lavoro_piu_interruzione():
    """La prova del nove: con l'interruzione netta i conti tornano."""
    d = _turno(_seg(360, 480), _seg(600, 840, "U2"))
    d.duty_type = v4.classify_duty(d, BDS, CLUSTERS)
    assert d.duty_type == "semiunico"
    netta = v4.interruzione_del_turno(d, BDS.pre_post, CLUSTERS)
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
    assert v4.interruzione_del_turno(d, BDS.pre_post, CLUSTERS, "spezzato") == 180
    assert v4.classify_duty(d, BDS, CLUSTERS) == "spezzato"


def test_la_coppia_del_modello_usa_la_stessa_soglia():
    """_feasible_pair sceglie le coppie del CP-SAT: 86' di stacco (74' fermi in
    deposito) non sono un semiunico; 87' (75') si'."""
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
    assert v4.interruzione_del_turno(d, BDS.pre_post, CLUSTERS) == 40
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


def test_fra_le_riprese_salvate_resta_solo_l_interruzione():
    """Relazione ed editor disegnano l'interruzione dalla fine della prima
    ripresa all'inizio della seconda: i bordi che scrive il motore devono
    lasciare in mezzo proprio l'interruzione, col bus o con l'auto."""
    for a, b in ((_in_linea(360, 480, fine=True), _in_linea(680, 840, "U2", inizio=True)),
                 (_seg(360, 480), _seg(600, 840, "U2")),
                 (_in_linea(360, 480, fine=True), _seg(640, 840))):
        d = _classificato(_turno(a, b))
        assert d.duty_type in ("semiunico", "spezzato"), d.duty_type
        r1 = v4._segment_to_ripresa(a, True, False, d, CLUSTERS)
        r2 = v4._segment_to_ripresa(b, False, True, d, CLUSTERS)
        assert r2["startMin"] - r1["endMin"] == v4.interruzione_fra_pezzi(a, b, BDS.pre_post, CLUSTERS)
