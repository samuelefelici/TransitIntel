"""«Solo interi» nei tagli dei turni macchina (crew_scheduler_v4).

Quando l'operatore vieta semiunici e spezzati (vincoli globali con massimo 0)
la gara delle segmentazioni non fa correre i pezzi per accoppiarsi in quei
tipi, ma una segmentazione a pezzi da intero; e fra le segmentazioni vince
prima quella con meno turni vietati, poi lo score.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import crew_scheduler_v4 as v4  # noqa: E402

NIENTE_SEMI_SPEZZ = {"bds": {"vincoliGlobali": [
    {"tipo": "numerico", "tipologie": ["semiunico"], "max": 0, "label": "niente semiunici"},
    {"tipo": "numerico", "tipologie": ["spezzato"], "max": 0, "label": "niente spezzati"},
    {"tipo": "numerico", "tipologie": ["supplemento"], "max": 1, "label": "al massimo 1 supplemento"},
]}}


def _hhmm(m):
    return f"{m // 60:02d}:{m % 60:02d}"


def _anelli(vid, t0, t1, passo=30, durata=25):
    trips, k, t = [], 0, t0
    while t + durata <= t1:
        trips.append({"type": "trip", "tripId": f"{vid}-{k}", "routeId": "L1", "routeName": "1",
                      "departureTime": _hhmm(t), "arrivalTime": _hhmm(t + durata),
                      "departureMin": t, "arrivalMin": t + durata,
                      "firstStopName": "Piazza Cavour", "lastStopName": "Piazza Cavour"})
        k += 1
        t += passo
    return ([{"type": "deadhead", "depotLeg": "out", "deadheadMin": 10, "departureMin": t0 - 10, "arrivalMin": t0,
              "firstStopName": "Deposito", "lastStopName": "Piazza Cavour"}] + trips
            + [{"type": "deadhead", "depotLeg": "in", "deadheadMin": 10, "departureMin": trips[-1]["arrivalMin"],
                "arrivalMin": trips[-1]["arrivalMin"] + 10, "firstStopName": "Piazza Cavour", "lastStopName": "Deposito"}])


CFG = {"clusters": [{"id": "c_cav", "name": "Piazza Cavour", "keywords": ["CAVOUR"], "transferFromDepotMin": 10}],
       "bds": {"serviceType": "urbano"}}


def test_tipi_vietati_dai_vincoli_dell_operatore():
    try:
        v4.apply_vincoli_globali_config(NIENTE_SEMI_SPEZZ)
        assert v4._tipi_vietati() == {"semiunico", "spezzato"}       # il supplemento ne ammette 1
        v4.apply_vincoli_globali_config({"bds": {"vincoliGlobali": [
            {"tipo": "percentuale", "tipologie": ["semiunico", "spezzato"], "maxPct": 0},
            {"tipo": "numerico", "tipologie": ["supplemento"], "max": 0, "perResidenza": True},
        ]}})
        assert v4._tipi_vietati() == {"semiunico", "spezzato"}       # per residenza non è un divieto globale
        v4.apply_vincoli_globali_config({})
        assert v4._tipi_vietati() == set()
    finally:
        v4.apply_vincoli_globali_config({})


def test_pezzo_da_intero():
    ovh = v4.pre_turno_for(v4.DEPOT_TRANSFER_OUTER) + 2 * v4.DEPOT_TRANSFER_OUTER
    assert v4._intero_piece_max(v4.SHIFT_RULES) == 435 - ovh
    regole = {"intero": {"maxNastro": 420, "maxLavoro": 400, "intMin": 0, "intMax": 0}}
    assert v4._intero_piece_max(regole) == 400 - ovh


def _blocco(t0, t1):
    vs = [{"vehicleId": "V1", "vehicleType": "12m", "category": "urbano", "trips": _anelli("V1", t0, t1)}]
    config, clusters, bds = v4._imposta(CFG, vs, 60, silenzioso=True)
    # il tetto di guida per ripresa come lo imposta il calcolo (è un globale:
    # un test precedente può averlo lasciato acceso)
    v4.MAX_GUIDA_RIPRESA = int(getattr(bds.riprese, "max_guida_per_ripresa", 0) or 0)
    blocks = v4.parse_vehicle_blocks(vs, clusters)
    for b in blocks:
        v4.analyze_vehicle_block(b, clusters, bds)
    v4.classify_blocks(blocks, clusters)
    full = {b.vehicle_id: list(b.cut_candidates) for b in blocks}
    v4.build_initial_segments(blocks, clusters)
    rules = config.get("shiftRules", v4.SHIFT_RULES)
    return blocks, clusters, rules, full


def test_ritaglia_anche_i_blocchi_che_la_storica_divide_gia():
    """Un bus dalle 05:30 all'una tagliato male in tre pezzi (uno da dieci
    ore): senza ritaglio la variante lo lascia com'è, perché i pezzi sono già
    tre; con il ritaglio i tre pezzi stanno ognuno in un intero."""
    blocks, clusters, rules, full = _blocco(330, 1500)
    b = blocks[0]
    t = v4._intero_piece_max(rules)
    assert -(-b.nastro_min // t) == 3
    tr = b.trips
    b.segments = [v4._make_segment("V1", "12m", tr[:20], "first", 19, clusters, block=b),
                  v4._make_segment("V1", "12m", tr[20:30], "middle", 29, clusters, block=b),
                  v4._make_segment("V1", "12m", tr[30:], "second", 29, clusters, block=b)]
    assert max(sg.end_min - sg.start_min for sg in b.segments) > t
    assert v4.build_pair_aware_segments(blocks, clusters, rules, full_candidates=full, piece_max=t) is None
    con = v4.build_pair_aware_segments(blocks, clusters, rules, full_candidates=full, piece_max=t, ritaglia=True)
    assert con is not None
    pezzi = con[1]["V1"]
    assert len(pezzi) == 3
    assert all(p.end_min - p.start_min <= t for p in pezzi), [p.end_min - p.start_min for p in pezzi]
    # gli stessi viaggi, ognuno una volta
    assert [x.trip_id for p in pezzi for x in p.trips] == [x.trip_id for x in tr]


def test_un_pezzo_in_piu_se_un_pezzo_da_intero_resta_troppo_lungo():
    """Dalle 06:00 alle 02:00 (anelli ogni 30′): in tre pezzi uno supera
    sempre l'intero, perché le corse non si dividono dove servirebbe; il
    ritaglio ne fa quattro, ognuno dentro l'intero."""
    blocks, clusters, rules, full = _blocco(360, 1560)
    b = blocks[0]
    t = v4._intero_piece_max(rules)
    assert -(-b.nastro_min // t) == 3
    tr = b.trips
    b.segments = [v4._make_segment("V1", "12m", tr[:20], "first", 19, clusters, block=b),
                  v4._make_segment("V1", "12m", tr[20:], "second", 19, clusters, block=b)]
    con = v4.build_pair_aware_segments(blocks, clusters, rules, full_candidates=full, piece_max=t, ritaglia=True)
    assert con is not None
    pezzi = con[1]["V1"]
    assert len(pezzi) == 4
    assert all(p.end_min - p.start_min <= t for p in pezzi), [p.end_min - p.start_min for p in pezzi]


def test_se_i_tagli_sono_quelli_della_storica_la_variante_non_corre():
    """Dalle 05:30 all'una: la storica fa già tre pezzi da intero. Ritagliando
    escono gli stessi tagli, e una segmentazione uguale non entra in gara."""
    blocks, clusters, rules, full = _blocco(330, 1500)
    t = v4._intero_piece_max(rules)
    assert all(s.end_min - s.start_min <= t for s in blocks[0].segments)
    assert v4.build_pair_aware_segments(blocks, clusters, rules, full_candidates=full,
                                        piece_max=t, ritaglia=True) is None
