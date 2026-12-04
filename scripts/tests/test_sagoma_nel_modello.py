"""La sagoma dentro il modello CP-SAT dei turni macchina.

Gli archi dicono solo che due corse hanno un mezzo in comune, e la
compatibilita' non e' transitiva: una catena autosnodato → 12m → 10m e' valida
coppia per coppia ma nessun mezzo la fa tutta. Prima quelle catene uscivano
dal modello e si tagliavano dopo, una vettura in piu' per taglio: il modello
contava meno vetture del piano vero e il tetto di flotta saltava senza avviso.
Ora ogni corsa ha il tipo del mezzo che la fa e un arco acceso obbliga le sue
due corse allo stesso tipo: la catena a scala non nasce proprio.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

import vehicle_scheduler_cpsat as v  # noqa: E402


def _trip(idx, dep, arr, a, b, vehicle, forced=False):
    coords = {"A": (43.60, 13.50), "B": (43.60, 13.53)}
    la, lo = coords[a]
    lb, lob = coords[b]
    return v.Trip(
        idx=idx, trip_id=f"t{idx}", route_id=f"r_{vehicle}", departure_min=dep,
        arrival_min=arr, first_stop_id=a, last_stop_id=b,
        first_stop_lat=la, first_stop_lon=lo, last_stop_lat=lb, last_stop_lon=lob,
        route_name=vehicle, headsign=b, direction_id=0,
        departure_time=v.min_to_time(dep), arrival_time=v.min_to_time(arr),
        first_stop_name=a, last_stop_name=b, stop_count=10,
        required_vehicle=vehicle, category="urbano", forced=forced,
        duration_min=arr - dep,
    )


def _scala():
    """Tre corse in fila, una per linea: autosnodato, 12m, 10m. Ogni coppia
    consecutiva ha un mezzo in comune, la prima e l'ultima no."""
    trips = [
        _trip(0, 480, 510, "A", "B", "autosnodato"),
        _trip(1, 525, 555, "B", "A", "12m"),
        _trip(2, 570, 600, "A", "B", "10m"),
    ]
    rates = v.VehicleCostRates()
    arcs = v.build_compatible_arcs_fast(trips, rates)
    strat = v.VSP_STRATEGIES["balanced"]
    costs = (v.precompute_arc_costs(arcs, trips, rates, strategy=strat),
             v.precompute_fixed_costs(trips, rates, strategy=strat))
    return trips, arcs, rates, costs


def _valide(chains, trips):
    return all(v.chain_servable_by_single_vehicle(c, trips) for c in chains)


def test_il_campione_e_davvero_una_scala():
    trips, arcs, _, _ = _scala()
    chiavi = {(a.i, a.j) for a in arcs}
    assert (0, 1) in chiavi and (1, 2) in chiavi, "le coppie consecutive devono essere concatenabili"
    assert (0, 2) not in chiavi
    assert not v.chain_servable_by_single_vehicle([0, 1, 2], trips)


def test_i_mezzi_della_corsa():
    trips, _, _, _ = _scala()
    assert set(v.mezzi_della_corsa(trips[0])) == {"autosnodato", "12m", "filobus"}
    assert set(v.mezzi_della_corsa(trips[2])) == {"10m", "pollicino"}
    inchiodata = _trip(9, 480, 510, "A", "B", "12m", forced=True)
    assert v.mezzi_della_corsa(inchiodata) == ["12m"]


def test_il_tetto_di_una_vettura_e_impossibile_e_lo_dice():
    """Prima il modello trovava la catena 0-1-2 con una vettura, il taglio dopo
    ne faceva due e il tetto saltava. Ora il modello sa che una non basta."""
    trips, arcs, _, (arc_costs, fixed_costs) = _scala()
    status, chains = v.solve_vsp_feasibility_with_bound(
        trips, arcs, arc_costs, fixed_costs, max_vehicles=1, time_limit=10, intensity="fast")
    assert chains is None, f"{status}: {chains}"
    status, chains = v.solve_vsp_feasibility_with_bound(
        trips, arcs, arc_costs, fixed_costs, max_vehicles=2, time_limit=10, intensity="fast")
    assert chains is not None and len(chains) == 2 and _valide(chains, trips)


def test_i_modelli_contano_le_vetture_vere():
    trips, arcs, rates, (arc_costs, fixed_costs) = _scala()
    status, chains, metrics = v.solve_vsp_cost_based(
        trips, arcs, arc_costs, fixed_costs, rates, "ALL", time_limit=10, intensity="fast",
        vehicle_priority_bonus=10_000_000)
    assert status in ("OPTIMAL", "FEASIBLE")
    assert len(chains) == metrics["vehicles"] == 2 and _valide(chains, trips)
    status, chains, metrics = v.solve_vsp_lexicographic(
        trips, arcs, arc_costs, fixed_costs, rates, "ALL", time_limit=30, intensity="fast")
    assert status in ("OPTIMAL", "FEASIBLE")
    assert len(chains) == metrics["vehicles"] == 2 and _valide(chains, trips)


def test_un_gradino_resta_ammesso():
    """12m seguito da 10m: il 10m le fa entrambe, una vettura basta."""
    trips = [_trip(0, 480, 510, "A", "B", "12m"), _trip(1, 525, 555, "B", "A", "10m")]
    rates = v.VehicleCostRates()
    arcs = v.build_compatible_arcs_fast(trips, rates)
    strat = v.VSP_STRATEGIES["balanced"]
    status, chains = v.solve_vsp_feasibility_with_bound(
        trips, arcs, v.precompute_arc_costs(arcs, trips, rates, strategy=strat),
        v.precompute_fixed_costs(trips, rates, strategy=strat),
        max_vehicles=1, time_limit=10, intensity="fast")
    assert chains == [[0, 1]]


def test_la_partenza_a_caldo_a_scala_non_rompe_il_modello():
    """Un seme ereditato con la catena a scala: il suggerimento si ignora, il
    modello risolve lo stesso e non la ripropone."""
    trips, arcs, rates, (arc_costs, fixed_costs) = _scala()
    status, chains, _ = v.solve_vsp_cost_based(
        trips, arcs, arc_costs, fixed_costs, rates, "ALL", time_limit=10, intensity="fast",
        warmstart_chains=[[0, 1, 2]])
    assert status in ("OPTIMAL", "FEASIBLE") and _valide(chains, trips)


def test_il_lucchetto_convive_con_la_sagoma():
    """Una catena a scala non si puo' nemmeno bloccare (l'input la rifiuta);
    una catena bloccata valida resta intera e il resto si sistema attorno."""
    trips, arcs, _, (arc_costs, fixed_costs) = _scala()
    lookup = {(a.i, a.j): a for a in arcs}
    piano = v.locked_plan_from_input([{"vehicleId": "U1", "tripIds": ["t0", "t1"]}], trips, lookup)
    status, chains = v.solve_vsp_feasibility_with_bound(
        trips, arcs, arc_costs, fixed_costs, max_vehicles=2, time_limit=10,
        intensity="fast", locked=piano)
    assert chains is not None and [0, 1] in chains and [2] in chains
