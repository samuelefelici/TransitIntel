#!/usr/bin/env python3
"""
vehicle_scheduler_cpsat.py - CP-SAT Vehicle Scheduling Problem v3
Cerbero - Level 1 Optimisation

CHANGELOG v3 (rispetto a v2):
  FIX-1  Warm-start strategy: primi N/2 scenari partono da perturbazioni del
         greedy (diversità strutturale), secondi N/2 dal best corrente
         (intensificazione), polish dal best.
  FIX-2  Bonus/penalty di strategia scalati sui costi dominanti:
         - monolinea: -(fixed_daily * 0.15 * (mul-1))  -> ~6.3 EUR per arco
         - pairing:   +gap * 0.05 * (mul-1)            -> ~0.75 EUR/min gap
         (prima erano 0.5 e 0.005, sotto la soglia di rumore del rounding)
  FIX-3  No-good cuts tra scenari: ogni scenario dopo il primo impone che
         almeno `min_arc_diff_pct` degli archi del best attuale siano
         sostituiti -> garantisce diversità topologica reale.
  FIX-4  Local search ora usa chain_cost_detailed (con penalità quadratiche)
         come funzione di accettazione - coerente con il costo reportato.
  FIX-5  Polish usa strategia COMPLEMENTARE al best trovato (non sempre
         balanced). Mappatura definita in POLISH_COMPLEMENT.
  FIX-6  COST_SCALE portato a 1000 (centesimi -> decimi di centesimo)
         per preservare differenze fini nel rounding.
  FIX-7  Nuovo oggetto VSPConfig con parametri utente esponibili via UI
         (letto da config.vspAdvanced) + validazione.

Usage:
  echo '<json>' | python3 vehicle_scheduler_cpsat.py [time_limit_sec]
"""

from __future__ import annotations
import bisect
import random
import sys
import time
import math
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any

from ortools.sat.python import cp_model

from optimizer_common import (
    Trip, Arc, VShiftTrip, VehicleShift, VehicleCostRates, VehicleShiftCost,
    trip_from_dict, vehicle_shift_to_dict, corrispettivo_vuoti, centro_delle_corse,
    VEHICLE_SIZE, VEHICLE_TYPES, MAX_DOWNSIZE_LEVELS,
    MAX_DEADHEAD_KM, MIN_LAYOVER, DEADHEAD_BUFFER,
    AVG_SERVICE_SPEED, DEADHEAD_SPEED,
    haversine_km, estimate_deadhead, is_peak_hour, can_vehicle_serve, DH_FORBIDDEN_KM,
    set_peak_windows, get_peak_windows,
    min_to_time, fmt_dur,
    load_input, write_output, log, report_progress,
    set_deadhead_matrix, set_deadhead_min_matrix,
)

# FIX-6: aumentato da 100 a 1000 per evitare che bonus < 0.01 EUR vengano
# azzerati dal rounding intero. Tutti i costi CP-SAT ora in "decimi di cent".
COST_SCALE = 1000


# ─── USER-CONFIGURABLE PARAMETERS (esponibile via UI Cerbero) ──────────
# Questi parametri erano hard-coded in v2. Ora sono raggruppati in VSPConfig
# e possono essere sovrascritti da config.vspAdvanced nel JSON input.

@dataclass
class VSPConfig:
    """Parametri utente per il portfolio multi-scenario.

    Defaults scelti per bilanciamento qualità/tempo su istanze tipiche
    di una rete urbana media (200-400 corse/giorno, ~15k archi)."""
    # --- PORTFOLIO ---
    intensity: str = "deep"                      # fast | normal | deep | extreme
    strategies_enabled: list[str] = field(default_factory=lambda: [
        "balanced", "min_vehicles", "saturation", "min_deadhead", "monolinea",
        "min_idle", "compact", "depot_minimal",
    ])
    # Se None, viene derivato da intensity. Se int, forza numero scenari.
    scenarios_override: int | None = None

    # --- DIVERSITY (no-good cuts) ---
    enable_no_good_cuts: bool = True
    min_arc_diff_pct: float = 0.12      # almeno 12% archi diversi dal best
    min_arc_diff_abs: int = 5           # minimo assoluto di archi diversi

    # --- WARM-START ---
    warmstart_split: float = 0.5        # frazione scenari SENZA warm-start (diversificazione)
    greedy_perturbations: int = 3       # variazioni greedy per diversificare

    # --- POLISH ---
    enable_polish: bool = True
    polish_time_pct: float = 0.20       # % del budget totale per polish
    polish_strategy: str = "auto"       # auto | fisso (nome strategia)

    # --- LOCAL SEARCH ---
    ls_use_detailed_cost: bool = True   # FIX-4: usa chain_cost_detailed
    ls_time_override_sec: float | None = None
    ls_iter_override: int | None = None
    ls_no_improve_limit: int = 500      # era 300; plateau più tollerante

    # --- STRATEGY WEIGHTS SCALING (FIX-2) ---
    # Se l'utente vuole amplificare ulteriormente l'effetto delle strategie
    strategy_amplifier: float = 1.0

    # --- REGOLA #1: PRIORITA' MINIMIZZAZIONE NUMERO TURNI MACCHINA ---
    # off            = nessun bonus extra (usa solo fixed_daily)
    # soft           = comportamento legacy (moltiplicatori strategia)
    # strict         = aggiunge bonus pari a ~3x il fixed_daily a ogni veicolo
    # lexicographic  = bonus enorme: il solver MAI aggiunge un veicolo se
    #                  esiste una soluzione con uno in meno (anche a costo
    #                  variabile altissimo). Equivale a min num_vehicles
    #                  prima del costo.
    min_vehicles_priority: str = "soft"

    # Override diretto dei costi (se passati da UI sovrascrivono i default)
    cost_rates_override: dict = field(default_factory=dict)

    # Preferenza monolinea: se True, forza la strategia monolinea ad alta priorità
    # nel portfolio e amplifica i bonus same-route negli archi.
    prefer_monolinea: bool = False

    # Post-ottimizzazione: tentativo di eliminare veicoli ridistribuendo le loro
    # corse su altri veicoli (anche con piccolo aumento di costo variabile).
    enable_vehicle_elimination: bool = True
    vehicle_elimination_max_passes: int = 10
    # Tempo dedicato (secondi) — oltre i CP-SAT scenari. Default alto perché
    # l'utente preferisce attendere 30-60s in più piuttosto che vedere un turno
    # in eccesso che a mano si rimuove. None = auto (ls_time, min 45s).
    vehicle_elimination_time_sec: float | None = None

    # FIX-VSP-ITER-RED: dopo tutta la pipeline (CP-SAT + LS + elimination)
    # rilancia CP-SAT con vincolo HARD `nv ≤ N-1`, `N-2`, ... finché trova
    # feasibility o dimostra infeasibility. È la mossa più potente per
    # forzare la riduzione: il solver deve cercare tutte le combinazioni
    # possibili. Costoso ma potente. Default: ON con budget 180s.
    enable_iterative_reduction: bool = True
    iterative_reduction_time_sec: float = 180.0

    # FIX-VSP-1: override esplicito della finestra archi (None = usa default rates,
    # auto-alzato a 600 quando regola#1 ∈ {strict, lexicographic}).
    max_idle_for_arc_min: int | None = None

    # --- MISC ---
    total_time_override_sec: int | None = None
    log_scenario_details: bool = True

    @classmethod
    def from_config(cls, config: dict) -> "VSPConfig":
        """Costruisce VSPConfig da config.vspAdvanced del JSON input."""
        adv = config.get("vspAdvanced", {}) or {}
        cfg = cls()
        # Legacy: solverIntensity rimane valido
        cfg.intensity = adv.get("intensity", config.get("solverIntensity", cfg.intensity))
        if "strategiesEnabled" in adv and adv["strategiesEnabled"]:
            cfg.strategies_enabled = list(adv["strategiesEnabled"])
        cfg.scenarios_override = adv.get("scenariosOverride")
        cfg.enable_no_good_cuts = adv.get("enableNoGoodCuts", cfg.enable_no_good_cuts)
        cfg.min_arc_diff_pct = float(adv.get("minArcDiffPct", cfg.min_arc_diff_pct))
        cfg.min_arc_diff_abs = int(adv.get("minArcDiffAbs", cfg.min_arc_diff_abs))
        cfg.warmstart_split = float(adv.get("warmstartSplit", cfg.warmstart_split))
        cfg.greedy_perturbations = int(adv.get("greedyPerturbations", cfg.greedy_perturbations))
        cfg.enable_polish = adv.get("enablePolish", cfg.enable_polish)
        cfg.polish_time_pct = float(adv.get("polishTimePct", cfg.polish_time_pct))
        cfg.polish_strategy = adv.get("polishStrategy", cfg.polish_strategy)
        cfg.ls_use_detailed_cost = adv.get("lsUseDetailedCost", cfg.ls_use_detailed_cost)
        cfg.ls_time_override_sec = adv.get("lsTimeOverrideSec")
        cfg.ls_iter_override = adv.get("lsIterOverride")
        cfg.ls_no_improve_limit = int(adv.get("lsNoImproveLimit", cfg.ls_no_improve_limit))
        cfg.strategy_amplifier = float(adv.get("strategyAmplifier", cfg.strategy_amplifier))
        cfg.total_time_override_sec = adv.get("totalTimeOverrideSec")
        cfg.log_scenario_details = adv.get("logScenarioDetails", cfg.log_scenario_details)
        # REGOLA #1: priorità min veicoli (off/soft/strict/lexicographic)
        prio = str(adv.get("minVehiclesPriority", cfg.min_vehicles_priority)).lower()
        if prio not in ("off", "soft", "strict", "lexicographic"):
            prio = "soft"
        cfg.min_vehicles_priority = prio
        # Override diretto dei costi dalla UI (es. {"fixedDaily": {"12m": 50}, "idlePerMin": 0.12})
        if isinstance(adv.get("costRatesOverride"), dict):
            cfg.cost_rates_override = adv["costRatesOverride"]
        cfg.prefer_monolinea = bool(adv.get("preferMonolinea", cfg.prefer_monolinea))
        cfg.enable_vehicle_elimination = bool(adv.get("enableVehicleElimination",
                                                       cfg.enable_vehicle_elimination))
        cfg.vehicle_elimination_max_passes = int(adv.get("vehicleEliminationMaxPasses",
                                                          cfg.vehicle_elimination_max_passes))
        if "vehicleEliminationTimeSec" in adv and adv["vehicleEliminationTimeSec"] is not None:
            cfg.vehicle_elimination_time_sec = float(adv["vehicleEliminationTimeSec"])
        cfg.enable_iterative_reduction = bool(adv.get("enableIterativeReduction",
                                                       cfg.enable_iterative_reduction))
        if "iterativeReductionTimeSec" in adv and adv["iterativeReductionTimeSec"] is not None:
            cfg.iterative_reduction_time_sec = float(adv["iterativeReductionTimeSec"])
        # FIX-VSP-1: override finestra archi
        if "maxIdleForArcMin" in adv and adv["maxIdleForArcMin"] is not None:
            cfg.max_idle_for_arc_min = int(adv["maxIdleForArcMin"])
        # Validazione
        cfg.min_arc_diff_pct = max(0.0, min(0.5, cfg.min_arc_diff_pct))
        cfg.warmstart_split = max(0.0, min(1.0, cfg.warmstart_split))
        cfg.polish_time_pct = max(0.0, min(0.5, cfg.polish_time_pct))
        if not cfg.strategies_enabled:
            cfg.strategies_enabled = ["balanced"]
        return cfg

    def summary(self) -> str:
        return (f"VSPConfig(intensity={self.intensity}, "
                f"strategies={len(self.strategies_enabled)}, "
                f"nogood={self.enable_no_good_cuts} pct={self.min_arc_diff_pct}, "
                f"ws_split={self.warmstart_split}, polish={self.enable_polish})")


# ─── PORTFOLIO MULTI-STRATEGIA per VSP ──────────────────────────────────
# FIX-2: moltiplicatori lasciati invariati MA i bonus monolinea/pairing
# ora sono applicati con scala proporzionale ai costi dominanti.
VSP_STRATEGIES = {
    "balanced":     {"label": "Bilanciato",          "desc": "Equilibrio costo/qualità",
                     "mul_fixed": 1.0, "mul_deadhead": 1.0, "mul_idle": 1.0,
                     "mul_depot": 1.0, "mul_monolinea": 1.0, "mul_pairing": 1.0},
    "min_vehicles": {"label": "Meno veicoli",        "desc": "Massimizza concatenazione (1 mezzo serve più corse)",
                     "mul_fixed": 2.5, "mul_deadhead": 0.8, "mul_idle": 1.5,
                     "mul_depot": 0.8, "mul_monolinea": 0.5, "mul_pairing": 1.5},
    "saturation":   {"label": "Massima saturazione", "desc": "Pochi mezzi e turni pieni: minimo idle e pairing serrato",
                     "mul_fixed": 3.0, "mul_deadhead": 1.2, "mul_idle": 2.5,
                     "mul_depot": 1.5, "mul_monolinea": 1.2, "mul_pairing": 2.5},
    "min_deadhead": {"label": "Minimo vuoto",        "desc": "Riduce trasferimenti senza passeggeri",
                     "mul_fixed": 0.9, "mul_deadhead": 3.0, "mul_idle": 0.8,
                     "mul_depot": 1.5, "mul_monolinea": 1.0, "mul_pairing": 1.0},
    "monolinea":    {"label": "Preferenza monolinea","desc": "Stessa linea su un veicolo",
                     "mul_fixed": 1.1, "mul_deadhead": 1.2, "mul_idle": 1.0,
                     "mul_depot": 1.0, "mul_monolinea": 4.0, "mul_pairing": 0.9},
    "min_idle":     {"label": "Anti-attese",         "desc": "Minimizza minuti morti tra corse",
                     "mul_fixed": 1.0, "mul_deadhead": 1.0, "mul_idle": 3.0,
                     "mul_depot": 1.2, "mul_monolinea": 0.8, "mul_pairing": 1.2},
    "compact":      {"label": "Turni compatti",      "desc": "Pairing serrato, veicoli pronti subito",
                     "mul_fixed": 1.3, "mul_deadhead": 1.0, "mul_idle": 2.0,
                     "mul_depot": 1.0, "mul_monolinea": 1.0, "mul_pairing": 2.5},
    "depot_minimal":{"label": "Pochi rientri",       "desc": "Evita rientri in deposito intermedi",
                     "mul_fixed": 1.0, "mul_deadhead": 1.0, "mul_idle": 1.2,
                     "mul_depot": 4.0, "mul_monolinea": 1.0, "mul_pairing": 1.0},
    "aggressive":   {"label": "Aggressivo",          "desc": "Costo bassissimo, accetta qualità minore",
                     "mul_fixed": 2.0, "mul_deadhead": 1.5, "mul_idle": 0.5,
                     "mul_depot": 0.7, "mul_monolinea": 0.5, "mul_pairing": 1.8},
}

# FIX-5: mappatura polish -> strategia complementare al best trovato
POLISH_COMPLEMENT = {
    "min_vehicles":  "saturation",    # ha concatenato tanto -> saturare i turni
    "saturation":    "min_deadhead",  # turni pieni -> ottimizza km vuoto
    "min_deadhead":  "saturation",    # ha evitato vuoti -> ora saturare
    "monolinea":     "min_deadhead",  # stesse linee -> riduciamo km vuoto residuo
    "min_idle":      "compact",       # no attese -> compattiamo
    "compact":       "min_vehicles",  # compatti -> meno mezzi se possibile
    "depot_minimal": "monolinea",     # evita depot -> preferisci stessa linea
    "aggressive":    "balanced",      # aggressivo -> riequilibra
    "balanced":      "min_deadhead",  # bilanciato -> ottimizza punto debole tipico
}

# Container globale per analisi multi-scenario
LAST_VSP_SCENARIOS: list[dict] = []
LAST_VSP_ANALYSIS: dict = {}


def _estimate_trip_km(trip: Trip, rates: VehicleCostRates) -> float:
    """Estimate service km from trip duration and category speed."""
    speed = rates.avg_service_speed.get(trip.category, 20.0)
    return trip.duration_min * speed / 60.0


# ─── ARC PRE-COMPUTATION ────────────────────────────────────────────────

def trips_vehicle_compatible(ti: Trip, tj: Trip) -> bool:
    """Check if any vehicle type can serve BOTH trips."""
    # Urbano ed extraurbano usano FLOTTE DISTINTE (vetture diverse anche se di
    # pari dimensione): mai concatenare corse di categorie diverse sullo stesso
    # turno macchina. Gli archi sono l'unico canale di concatenamento, quindi
    # il vincolo copre greedy, CP-SAT, local search ed eliminazione veicoli.
    if ti.category != tj.category:
        return False
    si = VEHICLE_SIZE.get(ti.required_vehicle, 3)
    sj = VEHICLE_SIZE.get(tj.required_vehicle, 3)
    for vt in VEHICLE_TYPES:
        vs = VEHICLE_SIZE[vt]
        ok_i = (ti.forced and vt == ti.required_vehicle) or (not ti.forced and can_vehicle_serve(vs, si))
        ok_j = (tj.forced and vt == tj.required_vehicle) or (not tj.forced and can_vehicle_serve(vs, sj))
        if ok_i and ok_j:
            return True
    return False


def chain_servable_by_single_vehicle(chain: list[int], trips: list[Trip]) -> bool:
    """Esiste UN SOLO veicolo che può servire l'INTERA catena?

    `trips_vehicle_compatible` è pairwise ("esiste un veicolo per QUESTE due
    corse") e la compatibilità NON è transitiva: con MAX_DOWNSIZE_LEVELS=1 una
    catena su taglie [4,3,2] ha ogni coppia consecutiva compatibile ma nessun
    veicolo unico le copre tutte. Le mosse di eliminazione veicoli controllano
    solo `chain[0]`/`block[0]`, quindi senza questo guard possono produrre
    catene che sforano il downsize. Va chiamata sull'intera catena risultante.
    """
    if len(chain) <= 1:
        return True
    if len({trips[i].category for i in chain}) > 1:
        return False
    forced = {trips[i].required_vehicle for i in chain if trips[i].forced}
    if len(forced) > 1:
        return False
    for vt in VEHICLE_TYPES:
        if forced and vt not in forced:
            continue
        vs = VEHICLE_SIZE[vt]
        if all(
            (trips[i].forced and vt == trips[i].required_vehicle)
            or (not trips[i].forced and can_vehicle_serve(vs, VEHICLE_SIZE.get(trips[i].required_vehicle, 3)))
            for i in chain
        ):
            return True
    return False


def canonical_vehicle_type(size: int) -> str:
    """Il tipo «normale» di una taglia. A parita' di taglia il filobus non e'
    un ripiego del 12m: vuole la linea elettrificata, quindi si usa solo dove
    e' dichiarato esplicitamente."""
    for vt in ("autosnodato", "12m", "10m", "pollicino"):
        if VEHICLE_SIZE.get(vt) == size:
            return vt
    for vt in sorted(VEHICLE_TYPES, key=lambda v: -VEHICLE_SIZE[v]):
        if VEHICLE_SIZE[vt] == size:
            return vt
    return "12m"


def enforce_sagoma_chains(chains: list[list[int]],
                          trips: list[Trip],
                          locked: LockedPlan | None = None) -> tuple[list[list[int]], int]:
    """Spezza le catene che nessun mezzo reale puo' coprire.

    La compatibilita' fra due corse NON e' transitiva: una catena di taglie
    [4,3,2] ha ogni coppia consecutiva a un solo gradino di distanza, ma nessun
    veicolo copre gli estremi. Gli archi sono pairwise, quindi il CP-SAT — dove
    le catene NASCONO — puo' produrre proprio quelle scale: qui si tagliano nel
    punto in cui la finestra delle taglie si aprirebbe oltre il gradino
    consentito. Tagliare non crea archi nuovi, quindi i pezzi restano fattibili.
    """
    out: list[list[int]] = []
    splits = 0
    for chain in chains:
        if locked and locked.is_locked_chain(chain):
            out.append(list(chain))      # lucchetto: deciso dall'operatore, non si spezza
            continue
        cur: list[int] = []
        cmin = cmax = None
        cforced: str | None = None
        for i in chain:
            t = trips[i]
            s = VEHICLE_SIZE.get(t.required_vehicle, 3)
            f = t.required_vehicle if t.forced else None
            nmin = s if cmin is None else min(cmin, s)
            nmax = s if cmax is None else max(cmax, s)
            nforced = cforced or f
            bad = (f is not None and cforced is not None and f != cforced)                 or (nmax - nmin > MAX_DOWNSIZE_LEVELS)
            if not bad and nforced:
                fs = VEHICLE_SIZE.get(nforced, 3)
                bad = not all(
                    can_vehicle_serve(fs, VEHICLE_SIZE.get(trips[j].required_vehicle, 3))
                    for j in (cur + [i]))
            if bad and cur:
                out.append(cur)
                splits += 1
                cur, cmin, cmax, cforced = [i], s, s, f
            else:
                cur.append(i)
                cmin, cmax, cforced = nmin, nmax, nforced
        if cur:
            out.append(cur)
    return out, splits


def build_sagoma_report(shifts: list[VehicleShift], sagoma_cfg: dict,
                        depots_data: list | None) -> dict:
    """Rendiconto del rispetto della sagoma.

    Che mezzo ha preso ogni blocco, quante corse girano su un mezzo piu' piccolo
    di quello dichiarato dalla loro linea (per linea e per fascia), e se la
    flotta per tipologia basta. Il declassamento e' ammesso di un gradino solo
    ed e' l'ultima spiaggia: qui si misura quanto il piano ci ha fatto ricorso,
    perche' senza misura non e' governabile.
    """
    max_pct = float(sagoma_cfg.get("maxDeclassatePctPerLinea", 10.0))
    max_pct_punta = float(sagoma_cfg.get("maxDeclassatePctPuntaPerLinea", 5.0))
    fleet_cfg = sagoma_cfg.get("flotta") or {}

    blocchi_per_tipo: dict[str, int] = {}
    per_linea: dict[str, dict] = {}
    tot_corse = tot_decl = tot_decl_punta = 0
    # Le due cose che la regola VIETA. Non devono mai accadere: `downsized`
    # conta solo i declassamenti leciti, quindi senza questi contatori una
    # violazione passerebbe muta esattamente come prima della regola.
    fuori_sagoma: list[dict] = []
    doppi: list[dict] = []
    for s in shifts:
        blocchi_per_tipo[s.vehicle_type] = blocchi_per_tipo.get(s.vehicle_type, 0) + 1
        for t in s.trips:
            if t.type != "trip":
                continue
            tot_corse += 1
            linea = t.route_name or t.route_id
            row = per_linea.setdefault(linea, {
                "richiesto": t.required_vehicle or "", "corse": 0, "corsePunta": 0,
                "declassate": 0, "declassatePunta": 0, "tipiUsati": {}})
            row["corse"] += 1
            in_punta = is_peak_hour(t.departure_min)
            if in_punta:
                row["corsePunta"] += 1
            row["tipiUsati"][s.vehicle_type] = row["tipiUsati"].get(s.vehicle_type, 0) + 1
            v_size = VEHICLE_SIZE.get(s.vehicle_type, 3)
            r_size = VEHICLE_SIZE.get(t.required_vehicle, v_size) if t.required_vehicle else v_size
            if v_size > r_size:
                fuori_sagoma.append({"turno": s.vehicle_id, "mezzo": s.vehicle_type,
                                     "corsa": t.trip_id, "linea": linea,
                                     "richiesto": t.required_vehicle})
            elif r_size - v_size > MAX_DOWNSIZE_LEVELS:
                doppi.append({"turno": s.vehicle_id, "mezzo": s.vehicle_type,
                              "corsa": t.trip_id, "linea": linea,
                              "richiesto": t.required_vehicle})
            if t.downsized:
                row["declassate"] += 1
                tot_decl += 1
                if in_punta:
                    row["declassatePunta"] += 1
                    tot_decl_punta += 1

    superamenti: list[dict] = []
    for linea, row in per_linea.items():
        pct = 100.0 * row["declassate"] / row["corse"] if row["corse"] else 0.0
        # La punta si misura sulle corse IN PUNTA: rapportarla al giorno intero
        # la diluisce, e cinque corse scoperte su cinque passerebbero nel tetto.
        pct_punta = (100.0 * row["declassatePunta"] / row["corsePunta"]
                     if row["corsePunta"] else 0.0)
        row["pct"] = round(pct, 1)
        row["pctPunta"] = round(pct_punta, 1)
        # Franchigia di una corsa: su una linea con poche corse il tetto
        # percentuale sarebbe irrispettabile, e «una corsa non fa danno».
        soglia = max(1, math.ceil(max_pct * row["corse"] / 100.0))
        soglia_punta = max(1, math.ceil(max_pct_punta * row["corsePunta"] / 100.0))
        if row["declassate"] > soglia:
            superamenti.append({
                "tipo": "linea", "linea": linea, "pct": round(pct, 1), "tetto": max_pct,
                "messaggio": f"linea {linea}: {row['declassate']} corse su {row['corse']} "
                             f"con un mezzo piu' piccolo ({pct:.0f}%, tetto {max_pct:.0f}%)"})
        if row["declassatePunta"] > soglia_punta:
            superamenti.append({
                "tipo": "lineaPunta", "linea": linea, "pct": round(pct_punta, 1),
                "tetto": max_pct_punta,
                "messaggio": f"linea {linea}: {row['declassatePunta']} corse declassate in punta "
                             f"su {row['corsePunta']} ({pct_punta:.0f}%, tetto {max_pct_punta:.0f}%)"})

    disponibili: dict[str, int] = {}
    for d in (depots_data or []):
        fl = d.get("fleet") if isinstance(d, dict) else None
        if isinstance(fl, dict):
            for k, v in fl.items():
                if isinstance(v, (int, float)) and v >= 0:
                    disponibili[k] = disponibili.get(k, 0) + int(v)
    for k, v in (fleet_cfg or {}).items():
        try:
            disponibili[str(k)] = int(v)
        except (TypeError, ValueError):
            continue
    # Se i depositi (o la configurazione) dichiarano una flotta, un tipo che
    # NON compare in quella dichiarazione vale zero mezzi disponibili: e' la
    # stessa convenzione della domiciliazione ai depositi.
    flotta_dichiarata = bool(disponibili)
    for tipo, usati in blocchi_per_tipo.items():
        disp = disponibili.get(tipo, 0 if flotta_dichiarata else None)
        if disp is not None and usati > disp:
            superamenti.append({
                "tipo": "flotta", "vehicleType": tipo, "usati": usati, "disponibili": disp,
                "messaggio": f"servono {usati} mezzi di tipo {tipo} ma ne risultano {disp}"})

    for x in fuori_sagoma[:20]:
        superamenti.append({
            "tipo": "fuoriSagoma", "linea": x["linea"], "corsa": x["corsa"],
            "messaggio": f"VIOLAZIONE: corsa {x['corsa']} (linea {x['linea']}, "
                         f"richiesto {x['richiesto']}) su un {x['mezzo']}: mezzo piu' grande "
                         f"di quanto la strada regga"})
    for x in doppi[:20]:
        superamenti.append({
            "tipo": "doppioDeclassamento", "linea": x["linea"], "corsa": x["corsa"],
            "messaggio": f"VIOLAZIONE: corsa {x['corsa']} (linea {x['linea']}, "
                         f"richiesto {x['richiesto']}) su un {x['mezzo']}: due gradini di "
                         f"declassamento"})

    return {
        "blocchiPerTipo": blocchi_per_tipo,
        "corse": tot_corse,
        "fuoriSagoma": len(fuori_sagoma),
        "doppiDeclassamenti": len(doppi),
        "corseDeclassate": tot_decl,
        "corseDeclassateInPunta": tot_decl_punta,
        "pctDeclassate": round(100.0 * tot_decl / tot_corse, 1) if tot_corse else 0.0,
        "perLinea": per_linea,
        "flottaDisponibile": disponibili or None,
        "fascePunta": [list(w) for w in get_peak_windows()],
        "tetti": {"pctPerLinea": max_pct, "pctPuntaPerLinea": max_pct_punta},
        "superamenti": superamenti,
    }


def build_terminal_clusters(trips: list[Trip], radius_m: int) -> dict[str, int]:
    """FIX-VSP-CLUSTER: union-find geografico sui capolinea.

    Raggruppa stop_id (first/last di ogni corsa) entro `radius_m` metri.
    Restituisce mappa stop_id → cluster_id (int). Stop in cluster diverso
    vengono trattati come fermate distinte (deadhead reale). Stop nello stesso
    cluster sono considerati "stesso punto fisico" (deadhead km=0, tempo=0).

    Logica dei punti di interscambio: capolinea
    fisicamente coincidenti ma con stop_id GTFS multipli (es. "Stazione FS
    lato A/B/C") che dovrebbero permettere il passaggio diretto della
    vettura tra una corsa e la successiva senza tempo di trasferimento.

    Complessità O(k²) con k = numero di terminali distinti (tipicamente 30-80).
    """
    if radius_m <= 0:
        return {}
    # Estrai terminali unici (stop_id → (lat, lon))
    terminals: dict[str, tuple[float, float]] = {}
    for t in trips:
        terminals.setdefault(t.first_stop_id, (t.first_stop_lat, t.first_stop_lon))
        terminals.setdefault(t.last_stop_id, (t.last_stop_lat, t.last_stop_lon))
    keys = list(terminals.keys())
    n = len(keys)
    if n == 0:
        return {}

    # Union-Find
    parent = list(range(n))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    radius_km = radius_m / 1000.0
    for i in range(n):
        lat_i, lon_i = terminals[keys[i]]
        for j in range(i + 1, n):
            lat_j, lon_j = terminals[keys[j]]
            if haversine_km(lat_i, lon_i, lat_j, lon_j) <= radius_km:
                union(i, j)

    cluster_of: dict[str, int] = {}
    for i, k in enumerate(keys):
        cluster_of[k] = find(i)

    # Log diagnostico
    n_clusters = len(set(cluster_of.values()))
    n_grouped = sum(1 for k in keys if sum(1 for kk in keys
                                            if cluster_of[kk] == cluster_of[k]) > 1)
    log(f"  [VSP-CLUSTER] terminals={n}, cluster_radius={radius_m}m, "
        f"distinct_clusters={n_clusters}, stops_grouped={n_grouped}")
    return cluster_of


# True se l'ultimo build_compatible_arcs_fast ha applicato il pruning anti-OOM.
# Serve a iterative_vehicle_reduction: un INFEASIBLE sul grafo POTATO non
# dimostra l'infeasibilità reale, quindi `provenOptimal` non può essere True.
_LAST_ARCS_PRUNED = False
# DELAY-ROBUST: archi scartati per il buffer ritardi nell'ultimo build.
_LAST_ROBUST_DROPPED = 0
_LAST_LAYOVER_DROPPED = 0   # SOSTA MINIMA: archi scartati SOLO per la sosta minima al capolinea
# NORMATIVA: archi scartati dai filtri hard (vieta cambi linea / vuoti interni).
_NORMATIVA_DROPPED = {"lineChange": 0, "internalDeadhead": 0}


# Archi instradati VIA DEPOSITO perché il riposizionamento diretto è vietato
# dall'archivio «Archi fuorilinea» (contatore per log e sommario).
_VIA_DEPOT_ARCS = {"count": 0, "forbiddenDirect": 0, "chosenOverDirect": 0}


def _via_depot_legs(ti: Trip, tj: Trip, depots: list[dict] | None) -> dict | None:
    """Rientro in deposito fra due corse (riposizionamento diretto vietato, o
    sosta troppo lunga): le DUE tratte reali capolinea→deposito e
    deposito→capolinea del deposito più comodo, con tempi e km presi
    dall'archivio fuorilinea (o stimati se la tratta non c'è). None se nessun
    deposito ha entrambe le tratte ammesse."""
    best: dict | None = None
    for d in depots or []:
        try:
            lat, lon = float(d["lat"]), float(d["lon"])
        except (KeyError, TypeError, ValueError):
            continue
        k1, m1 = estimate_deadhead(ti.last_stop_lat, ti.last_stop_lon, lat, lon, ti.category)
        k2, m2 = estimate_deadhead(lat, lon, tj.first_stop_lat, tj.first_stop_lon, tj.category)
        if k1 >= DH_FORBIDDEN_KM or k2 >= DH_FORBIDDEN_KM:
            continue
        cand = {"km": round(k1 + k2, 1), "min": int(m1 + m2), "kmIn": round(k1, 1), "minIn": int(m1),
                "kmOut": round(k2, 1), "minOut": int(m2), "depotId": str(d.get("id") or "")}
        if best is None or cand["km"] < best["km"]:
            best = cand
    return best


def terminal_wait_cost(gap_min: int, dh_min: int, rates: VehicleCostRates) -> float:
    """Costo di far ASPETTARE il bus al capolinea fra due corse.

    Alla sosta del mezzo si aggiunge la voce che mancava: la regola aziendale
    dice che la vettura non puo' restare sola piu' di terminal_wait_free_min,
    quindi ogni minuto oltre quel limite lo paga qualcuno — il conducente che
    resta col mezzo, oppure un'autovettura che porta il cambio. Senza questa
    voce un'attesa di tre ore costa 38 EUR di sosta contro i 72 EUR di nastro
    che consuma davvero, e tenere il bus fuori sembra sempre conveniente."""
    idle = max(0, gap_min - max(dh_min, MIN_LAYOVER))
    cost = idle * rates.idle_per_min
    if idle > rates.long_idle_threshold:
        cost += (idle - rates.long_idle_threshold) * rates.long_idle_per_min
    presidiata = max(0, idle - int(rates.terminal_wait_free_min or 0))
    return cost + presidiata * rates.driver_cost_per_min


def via_depot_cost(legs: dict, vtype: str, rates: VehicleCostRates, corrispettivo: float | None = None) -> float:
    """Costo di mandare il bus in deposito e rifarlo uscire: i km al netto del
    corrispettivo sui vuoti (quello della corsa che si va a servire), il tempo
    del conducente sulle due tratte e la voce fissa del rientro. Le ore passate
    IN deposito non si pagano: il mezzo e' a casa e non c'e' nessuno da tenere
    li' ad aspettarlo."""
    corr = rates.corrispettivo_per_km if corrispettivo is None else corrispettivo
    km_netto = max(0.0, rates.per_deadhead_km.get(vtype, 0.80) - corr)
    return (float(legs["km"]) * km_netto
            + float(legs["min"]) * rates.driver_cost_per_min
            + rates.per_depot_return)


def _via_depot_leg(ti: Trip, tj: Trip, depots: list[dict] | None) -> tuple[float, int] | None:
    """(km, minuti) complessivi del rientro via deposito (vedi _via_depot_legs)."""
    legs = _via_depot_legs(ti, tj, depots)
    return (legs["km"], legs["min"]) if legs else None


# REGOLA DEL GIRO (linee radiali): per ogni corsa che arriva a un capolinea
# PERIFERICO, l'indice della corsa di ritorno "naturale" (stessa linea,
# direzione opposta, in partenza dallo stesso capolinea o cluster entro
# turnaround_max_gap). Saltarla, o chiudere lì il turno macchina, costa
# per_missed_turnaround. Fermate/cluster del centro (nodi di interscambio):
# lì l'interlinea è normale e la regola non si applica.
_TURNAROUND_NEXT: dict[int, int] = {}
_CENTER_STOP_IDS: set[str] = set()
_TURNAROUND_STATS: dict = {"natural": 0, "peripheralArrivals": 0}


def set_center_stops(stop_ids) -> None:
    _CENTER_STOP_IDS.clear()
    _CENTER_STOP_IDS.update(str(x) for x in (stop_ids or []) if x)


def is_center_stop(stop_id: str) -> bool:
    if stop_id in _CENTER_STOP_IDS:
        return True
    co = _LAST_CLUSTER_OF
    if co and stop_id in co:
        cid = co[stop_id]
        return any(co.get(c) == cid for c in _CENTER_STOP_IDS)
    return False


def compute_natural_turnarounds(trips: list[Trip], arcs_lookup: dict[tuple[int, int], Arc],
                                max_gap: int) -> dict[int, int]:
    """Per ogni corsa i che arriva a un capolinea periferico: la prima corsa j
    della stessa linea, direzione opposta, in partenza da quel capolinea (stesso
    stop o stesso cluster) entro max_gap, se l'arco (i, j) esiste."""
    out: dict[int, int] = {}
    _TURNAROUND_STATS["natural"] = 0
    _TURNAROUND_STATS["peripheralArrivals"] = 0
    co = _LAST_CLUSTER_OF
    by_route: dict[str, list[Trip]] = {}
    for t in trips:
        by_route.setdefault(t.route_id, []).append(t)
    for i, ti in enumerate(trips):
        if is_center_stop(ti.last_stop_id):
            continue
        _TURNAROUND_STATS["peripheralArrivals"] += 1
        best: Trip | None = None
        for tj in by_route.get(ti.route_id, []):
            if tj.idx == ti.idx or tj.direction_id == ti.direction_id:
                continue
            gap = tj.departure_min - ti.arrival_min
            if gap < 0 or gap > max_gap:
                continue
            same_place = (tj.first_stop_id == ti.last_stop_id
                          or (co and ti.last_stop_id in co and tj.first_stop_id in co and co[ti.last_stop_id] == co[tj.first_stop_id])
                          or (abs(tj.first_stop_lat - ti.last_stop_lat) < 0.001 and abs(tj.first_stop_lon - ti.last_stop_lon) < 0.001))
            if not same_place or (i, tj.idx) not in arcs_lookup:
                continue
            if best is None or tj.departure_min < best.departure_min:
                best = tj
        if best is not None:
            out[i] = best.idx
    _TURNAROUND_STATS["natural"] = len(out)
    return out


def turnaround_report(chains: list[list[int]], trips: list[Trip], max_items: int = 15) -> dict:
    """Quanti giri naturali sono stati fatti e quanti saltati (arco diverso o
    fine turno macchina sul capolinea periferico) nelle catene finali."""
    chained = 0
    missed: list[dict] = []
    for chain in chains:
        for k, i in enumerate(chain):
            j = _TURNAROUND_NEXT.get(i)
            if j is None:
                continue
            nxt = chain[k + 1] if k + 1 < len(chain) else None
            if nxt == j:
                chained += 1
                continue
            ti, tj = trips[i], trips[j]
            missed.append({
                "afterTripId": ti.trip_id, "routeName": ti.route_name, "atStop": ti.last_stop_name,
                "arriveTime": min_to_time(ti.arrival_min), "returnTripId": tj.trip_id,
                "returnDepartTime": min_to_time(tj.departure_min),
                "insteadOf": ("fine turno macchina" if nxt is None else
                              f"{trips[nxt].route_name} {min_to_time(trips[nxt].departure_min)} da {trips[nxt].first_stop_name}"),
            })
    return {"natural": len(_TURNAROUND_NEXT), "peripheralArrivals": _TURNAROUND_STATS.get("peripheralArrivals", 0),
            "chained": chained, "missed": len(missed), "missedList": missed[:max_items]}


def service_return_proposals(shifts: list[VehicleShift], trips: list[Trip], rates: VehicleCostRates,
                             depots: list[dict] | None, max_items: int = 40) -> list[dict]:
    """Rientri a vuoto che potrebbero diventare CORSE DI LINEA.

    Le corse in linea sono pagate dal contratto di servizio, i km a vuoto no:
    quando un bus, dopo una corsa della linea L al capolinea A, rientra in
    deposito a vuoto (a metà turno o a fine turno) mentre L ha una corsa nella
    direzione opposta che parte da A, conviene fargli fare quella corsa di
    ritorno (A→B, percorrenza tipica della linea) e rientrare da B. Qui si
    elencano questi casi con orario proposto, km a vuoto risparmiati e km di
    servizio aggiunti; la corsa va poi creata in Planning Studio (è una
    proposta, non una scrittura)."""
    import statistics
    by_id: dict[str, Trip] = {t.trip_id: t for t in trips}
    # pattern di ritorno: (linea, capolinea di partenza) → corse che partono da lì
    by_route_from: dict[tuple[str, str], list[Trip]] = {}
    for t in trips:
        by_route_from.setdefault((t.route_id, t.first_stop_id), []).append(t)

    def _dh(a_lat, a_lon, b_lat, b_lon, cat) -> tuple[float, int] | None:
        km, mn = estimate_deadhead(a_lat, a_lon, b_lat, b_lon, cat)
        return None if km >= DH_FORBIDDEN_KM else (km, mn)

    def _depot(did: str | None) -> dict | None:
        for d in depots or []:
            if did and str(d.get("id") or "") == str(did):
                return d
        return (depots or [None])[0]

    out: list[dict] = []
    for s in shifts:
        entries = s.trips
        for k, e in enumerate(entries):
            is_mid = e.type == "depot"
            is_final = e.type == "deadhead" and getattr(e, "depot_leg", None) == "in"
            if not (is_mid or is_final):
                continue
            prev = next((x for x in reversed(entries[:k]) if x.type == "trip"), None)
            if prev is None or prev.trip_id not in by_id:
                continue
            pt = by_id[prev.trip_id]
            # corse della stessa linea che partono dal capolinea di arrivo, in direzione opposta
            pool = [x for x in by_route_from.get((pt.route_id, pt.last_stop_id), [])
                    if x.direction_id != pt.direction_id]
            if not pool:
                continue
            run_min = int(round(statistics.median(max(1, x.arrival_min - x.departure_min) for x in pool)))
            dest_ids = [x.last_stop_id for x in pool]
            dest_id = max(set(dest_ids), key=dest_ids.count)
            ref = next(x for x in pool if x.last_stop_id == dest_id)
            variants = [x.variant_code for x in pool if x.variant_code]
            variant = max(set(variants), key=variants.count) if variants else ""
            svc_km = round(statistics.median(_estimate_trip_km(x, rates) for x in pool), 1)
            depart = pt.arrival_min + MIN_LAYOVER
            arrive = depart + run_min
            # cadenza esistente della direzione di ritorno (es. tutte al minuto :46)
            mins = sorted({x.departure_min % 60 for x in pool})
            cadence = None
            if len(mins) == 1:
                m = mins[0]
                cadence = depart if depart % 60 == m else depart + ((m - depart % 60) % 60)
            # una corsa di ritorno già esiste entro ±10′: il piano la prevede, il VSP non l'ha concatenata
            if any(abs(x.departure_min - depart) <= 10 for x in pool):
                continue
            cat = pt.category
            deadline = None
            kind = "final" if is_final else "midBlock"
            nxt = next((x for x in entries[k + 1:] if x.type == "trip"), None) if is_mid else None
            saved_km = 0.0
            saved_min = 0
            note = ""
            if is_mid:
                if nxt is None or nxt.trip_id not in by_id:
                    continue
                nt = by_id[nxt.trip_id]
                deadline = nt.departure_min
                # oggi: A→deposito→C (km delle due tratte); domani: A→B in linea, poi B→C (o B→deposito→C)
                today = float(getattr(e, "deadhead_km", 0) or 0), int(getattr(e, "deadhead_min", 0) or 0)
                direct = _dh(ref.last_stop_lat, ref.last_stop_lon, nt.first_stop_lat, nt.first_stop_lon, cat)
                feasible = False
                if direct and arrive + max(direct[1], MIN_LAYOVER) <= deadline:
                    feasible = True
                    saved_km = round(today[0] - direct[0], 1)
                    saved_min = today[1] - direct[1]
                    note = f"poi vuoto {ref.last_stop_name} → {nt.first_stop_name} ({direct[1]}′)"
                else:
                    d = _depot(getattr(e, "depot_id", None) or s.residenza_depot_id)
                    if d is not None:
                        l1 = _dh(ref.last_stop_lat, ref.last_stop_lon, float(d["lat"]), float(d["lon"]), cat)
                        l2 = _dh(float(d["lat"]), float(d["lon"]), nt.first_stop_lat, nt.first_stop_lon, cat)
                        if l1 and l2 and arrive + l1[1] + l2[1] <= deadline:
                            feasible = True
                            saved_km = round(today[0] - l1[0] - l2[0], 1)
                            saved_min = today[1] - l1[1] - l2[1]
                            note = f"poi rientro in deposito da {ref.last_stop_name} ({l1[1]}′) e nuova uscita ({l2[1]}′)"
                if not feasible:
                    continue
            else:
                d = _depot(s.residenza_depot_id)
                if d is None:
                    continue
                l_new = _dh(ref.last_stop_lat, ref.last_stop_lon, float(d["lat"]), float(d["lon"]), cat)
                if l_new is None:
                    continue
                saved_km = round(float(getattr(e, "deadhead_km", 0) or 0) - l_new[0], 1)
                saved_min = int(getattr(e, "deadhead_min", 0) or 0) - l_new[1]
                note = f"poi rientro in deposito da {ref.last_stop_name} ({l_new[1]}′)"
            out.append({
                "vehicleId": s.vehicle_id,
                "kind": kind,
                "afterTripId": pt.trip_id,
                "routeId": pt.route_id,
                "routeName": prev.route_name or pt.route_name,
                "variantCode": variant or None,
                "fromStopId": pt.last_stop_id, "fromStop": pt.last_stop_name,
                "toStopId": dest_id, "toStop": ref.last_stop_name,
                "departMin": depart, "departTime": min_to_time(depart),
                "arriveMin": arrive, "arriveTime": min_to_time(arrive),
                "cadenceDepartTime": min_to_time(cadence) if (cadence is not None and cadence != depart
                                                              and (deadline is None or cadence + run_min <= deadline - MIN_LAYOVER)) else None,
                "runMin": run_min,
                "serviceKm": svc_km,
                "deadheadKmSaved": saved_km,
                "deadheadMinSaved": saved_min,
                "nextTripId": nxt.trip_id if nxt is not None else None,
                "note": note,
                "description": (f"Vettura {s.vehicle_id}: dopo la corsa {prev.route_name or pt.route_name} delle "
                                f"{min_to_time(pt.departure_min)} ({pt.first_stop_name} → {pt.last_stop_name}) rientra a vuoto; "
                                f"potrebbe fare la corsa {prev.route_name or pt.route_name}{(' ' + variant) if variant else ''} "
                                f"{pt.last_stop_name} → {ref.last_stop_name} alle {min_to_time(depart)}"
                                + (f" (o alle {min_to_time(cadence)} per la cadenza)" if cadence is not None and cadence != depart else "")
                                + f": +{svc_km} km in linea, −{saved_km} km a vuoto; {note}."),
            })
    out.sort(key=lambda x: (-float(x["deadheadKmSaved"]), x["departMin"]))
    return out[:max_items]


def buffer_ritardi(trips: list[Trip], robustness_cfg: dict) -> tuple[dict[int, int], str, float, int, bool]:
    """DELAY-ROBUST: il margine δ (minuti) dopo l'arrivo di ogni corsa.

    robustness = { level: off|media|alta, delayByHour: {"0".."23": min di ritardo
    per ORA di corsa}, delayByTrip: {trip_id: min di ritardo all'85° SIRI} }.
    Il ritardo della corsa (SIRI) vince: δ = fattore × ritardo; senza, il
    profilo orario: δ = fattore × delayByHour[ora d'arrivo] × durata/60.
    Tetto 15′. Ritorna (buffer per idx, livello, fattore, corse da SIRI, profilo reale)."""
    level = str((robustness_cfg or {}).get("level") or "off").lower()
    factor = {"off": 0.0, "media": 1.0, "alta": 1.8}.get(level, 0.0)
    buffers: dict[int, int] = {}
    if factor <= 0:
        return buffers, level, factor, 0, False
    delay_by_hour: dict[int, float] = {}
    for k, v in ((robustness_cfg or {}).get("delayByHour") or {}).items():
        try:
            delay_by_hour[int(k)] = max(0.0, float(v))
        except (TypeError, ValueError):
            continue
    delay_by_trip: dict[str, float] = {}
    for k, v in ((robustness_cfg or {}).get("delayByTrip") or {}).items():
        if isinstance(v, bool):
            continue
        try:
            delay_by_trip[str(k)] = max(0.0, float(v))
        except (TypeError, ValueError):
            continue
    DEFAULT_DELAY_PER_TRIP_HOUR = 4.0  # min/h di corsa se nessun dato reale
    from_siri = 0
    for t in trips:
        if t.trip_id in delay_by_trip:
            buf = round(factor * delay_by_trip[t.trip_id])
            from_siri += 1
        else:
            hh = (t.arrival_min // 60) % 24
            buf = round(factor * delay_by_hour.get(hh, DEFAULT_DELAY_PER_TRIP_HOUR) * (t.duration_min / 60.0))
        if buf > 0:
            buffers[t.idx] = min(15, buf)
    return buffers, level, factor, from_siri, bool(delay_by_hour)


def parse_sosta_minima(raw) -> tuple[dict[str, int], int | None]:
    """config.sostaMinima = {perFermata: {stop_id: minuti}, predefinitaMin: minuti|null}.

    Minuti interi 0–60; il resto si scarta. Senza dati: ({}, None) = come prima."""
    if not isinstance(raw, dict):
        return {}, None
    per: dict[str, int] = {}
    for k, v in (raw.get("perFermata") or {}).items():
        if isinstance(v, bool):
            continue
        if isinstance(v, (int, float)) and float(v).is_integer() and 0 <= v <= 60:
            per[str(k)] = int(v)
    d = raw.get("predefinitaMin")
    default = int(d) if isinstance(d, (int, float)) and not isinstance(d, bool) and float(d).is_integer() and 0 <= d <= 60 else None
    return per, default


def build_compatible_arcs_fast(
    trips: list[Trip],
    rates: VehicleCostRates,
    user_clusters: dict[str, int] | None = None,
    delay_buffers: dict[int, int] | None = None,
    depots: list[dict] | None = None,
    keep_pairs: set[tuple[int, int]] | None = None,
    min_layover_by_stop: dict[str, int] | None = None,
    min_layover_default: int | None = None,
) -> list[Arc]:
    """O(n x k) arc building with bisect temporal windowing.

    SOSTA MINIMA AL CAPOLINEA (Planning Studio): min_layover_by_stop[stop_id] =
    minuti di sosta che un bus deve fare al capolinea d'ARRIVO della corsa i
    prima di ripartire (dato della fermata, del nodo o del progetto, risolto
    dall'API); min_layover_default per le fermate senza dato. Allo stesso
    capolinea vale la sosta minima (senza dati: 0, come prima); fra fermate
    diverse il massimo fra la sosta minima e MIN_LAYOVER.

    LUCCHETTO: `keep_pairs` sono gli agganci dei turni bloccati; il pruning
    anti-OOM non li scarta mai (un arco che esiste e non e' fra i K migliori
    resterebbe fuori e il lucchetto fallirebbe per un motivo finto).

    FIX-VSP-1: la finestra per generare archi è separata dalla soglia depot_return.
    Permettiamo archi fino a max_idle_for_arc_min (default 10h), e marchiamo come
    depot_return solo quelli con gap > max_idle_at_terminal. Questo evita di
    escludere a priori riassorbimenti che il solver potrebbe accettare quando
    l'utente forza la minimizzazione veicoli (regola #1).

    FIX-VSP-CLUSTER: due capolinea entro `terminal_cluster_radius_m` vengono
    trattati come stesso punto (deadhead km=0, tempo=0, nessun buffer di 5min).

    USER-CLUSTERS (Planning Studio): se l'utente ha definito cluster di fermate
    (logici o di cambio), questi VINCONO sul clustering geografico automatico:
    due stop_id appartenenti allo stesso user-cluster sono trattati come stesso
    punto (deadhead=0). Stop_id non in alcun user-cluster ricadono sul
    clustering geografico standard.

    DELAY-ROBUST (VCSP Fase 2): delay_buffers[i] = δ minuti di margine richiesto
    DOPO l'arrivo della corsa i (ritardo atteso, stimato dai dati di puntualità/
    traffico reali). Un arco è fattibile solo se
        arrival(i) + max(dh, layover) + δ_i ≤ departure(j).
    Con robustezza attiva i concatenamenti "stretti" spariscono: i blocchi
    reggono i ritardi reali invece di rompersi al primo minuto perso.
    """
    n = len(trips)
    sorted_by_dep = sorted(range(n), key=lambda idx: trips[idx].departure_min)
    dep_mins = [trips[sorted_by_dep[k]].departure_min for k in range(n)]
    max_window = max(rates.max_idle_for_arc_min, rates.max_idle_at_terminal) + 30

    # FIX-VSP-CLUSTER: pre-computa cluster geografici dei terminali
    cluster_of = build_terminal_clusters(trips, rates.terminal_cluster_radius_m)

    # USER-CLUSTERS PS: namespace separato (id ≥ 1_000_000) per evitare
    # collisioni con i cluster geografici (int crescenti da 0). I cluster
    # utente OVERRIDE il geografico per gli stop_id coperti.
    if user_clusters:
        n_overridden = sum(1 for k in user_clusters if k in cluster_of)
        cluster_of.update(user_clusters)
        log(f"  [VSP-USER-CLUSTER] applicati {len(user_clusters)} mapping "
            f"stop→cluster da Planning Studio "
            f"(override del geografico per {n_overridden} stop)")
    _LAST_CLUSTER_OF.clear()
    _LAST_CLUSTER_OF.update(cluster_of)

    arcs: list[Arc] = []
    same_cluster_count = 0
    tight_arc_count = 0   # FIX-TIGHT: archi salvati grazie al layover=0 sullo stesso capolinea
    robust_dropped = 0    # DELAY-ROBUST: archi scartati SOLO per il buffer δ
    global _LAST_ROBUST_DROPPED
    _LAST_ROBUST_DROPPED = 0
    _NORMATIVA_DROPPED["lineChange"] = 0
    _NORMATIVA_DROPPED["internalDeadhead"] = 0
    global _LAST_LAYOVER_DROPPED
    _LAST_LAYOVER_DROPPED = 0
    for i in range(n):
        ti = trips[i]
        delay_buf = (delay_buffers or {}).get(i, 0)
        # la sosta minima al capolinea d'arrivo di i (None = nessun dato)
        sosta_min = (min_layover_by_stop or {}).get(ti.last_stop_id, min_layover_default)
        # FIX-TIGHT: usiamo gap≥0 (NON arrival+MIN_LAYOVER) per non pre-escludere
        # archi tight. Il filtro `MIN_LAYOVER` viene applicato dopo, e SOLO se le
        # due corse non sono sullo stesso capolinea fisico.
        earliest_j = ti.arrival_min
        latest_j = ti.arrival_min + max_window

        lo = bisect.bisect_left(dep_mins, earliest_j)
        hi = bisect.bisect_right(dep_mins, latest_j)

        for k in range(lo, hi):
            j = sorted_by_dep[k]
            if i == j:
                continue
            tj = trips[j]

            # 1) Stesso stop_id GTFS, oppure coordinate identiche entro ~100m
            same_id = (ti.last_stop_id == tj.first_stop_id
                       or (abs(ti.last_stop_lat - tj.first_stop_lat) < 0.001
                           and abs(ti.last_stop_lon - tj.first_stop_lon) < 0.001))
            # 2) FIX-VSP-CLUSTER: stesso cluster geografico (stop_id diversi
            #    ma fisicamente coincidenti — es. "Stazione FS A" e "Stazione FS B")
            same_cluster = (cluster_of and ti.last_stop_id in cluster_of
                            and tj.first_stop_id in cluster_of
                            and cluster_of[ti.last_stop_id] == cluster_of[tj.first_stop_id])

            if same_id or same_cluster:
                dh_km, dh_min = 0.0, 0
                if same_cluster and not same_id:
                    same_cluster_count += 1
            else:
                dh_km, dh_min = estimate_deadhead(
                    ti.last_stop_lat, ti.last_stop_lon,
                    tj.first_stop_lat, tj.first_stop_lon, ti.category)

            via_depot = False
            legs: dict | None = None
            if dh_km >= DH_FORBIDDEN_KM:
                # Riposizionamento diretto VIETATO dall'archivio fuorilinea: il
                # bus può comunque rientrare in deposito e riuscire, se il
                # tempo basta (tratte deposito↔capolinea ammesse).
                _VIA_DEPOT_ARCS["forbiddenDirect"] += 1
                legs = _via_depot_legs(ti, tj, depots)
                if legs is None:
                    continue
                dh_km, dh_min = legs["km"], legs["min"]
                via_depot = True
            elif tj.departure_min - ti.arrival_min > rates.max_idle_at_terminal and depots:
                # Sosta troppo lunga al capolinea: il bus rientra in deposito e
                # riesce. Km e minuti sono quelli delle DUE tratte reali (prima
                # si contava il diretto e lo si mostrava diviso a metà).
                legs = _via_depot_legs(ti, tj, depots)
                if legs is not None and legs["min"] <= tj.departure_min - ti.arrival_min:
                    dh_km, dh_min = legs["km"], legs["min"]
                else:
                    legs = None
            elif (depots and tj.departure_min - ti.arrival_min
                    > rates.depot_alternative_min_gap):
                # Sosta lunga ma collegamento diretto legale. Finora il rientro
                # in deposito non veniva nemmeno generato: l'unica alternativa
                # era tenere il bus fermo al capolinea, anche per ore. Qui la
                # mossa entra fra le ALTERNATIVE e vince solo se costa meno,
                # confrontata col prezzo vero dell'attesa (vedi
                # terminal_wait_cost: oltre il limite di vettura incustodita
                # quei minuti sono tempo di conducente).
                _alt = _via_depot_legs(ti, tj, depots)
                _gap = tj.departure_min - ti.arrival_min
                if _alt is not None and _alt["min"] <= _gap and (
                        via_depot_cost(_alt, ti.required_vehicle, rates, corrispettivo_vuoti(tj, rates))
                        < terminal_wait_cost(_gap, dh_min, rates)):
                    legs = _alt
                    dh_km, dh_min = legs["km"], legs["min"]
                    via_depot = True
                    _VIA_DEPOT_ARCS["chosenOverDirect"] += 1
            if dh_km > MAX_DEADHEAD_KM and not via_depot:
                continue
            # NORMATIVA: VIETA_CAMBI_LINEA / VIETA_VAV_INTERNI (filtri hard)
            if rates.forbid_line_changes and ti.route_id != tj.route_id:
                _NORMATIVA_DROPPED["lineChange"] += 1
                continue
            if rates.forbid_internal_deadheads and dh_km > rates.min_deadhead_km:
                _NORMATIVA_DROPPED["internalDeadhead"] += 1
                continue
            # FIX-TIGHT: il bus che arriva alle 12:58 e riparte alle 13:00 dallo
            # stesso capolinea NON deve essere bloccato dal MIN_LAYOVER=3min.
            # Il layover serve solo come buffer per spostarsi tra fermate diverse.
            min_layover_eff = 0 if (same_id or same_cluster) else MIN_LAYOVER
            if sosta_min is not None:
                # SOSTA MINIMA: allo stesso capolinea la sosta dichiarata, fra
                # fermate diverse non meno di MIN_LAYOVER
                prima = min_layover_eff
                min_layover_eff = sosta_min if (same_id or same_cluster) else max(MIN_LAYOVER, sosta_min)
                if (ti.arrival_min + max(dh_min, min_layover_eff) > tj.departure_min
                        and ti.arrival_min + max(dh_min, prima) <= tj.departure_min):
                    _LAST_LAYOVER_DROPPED += 1
            base_ready = ti.arrival_min + max(dh_min, min_layover_eff)
            if base_ready > tj.departure_min:
                continue
            # DELAY-ROBUST: il margine deve assorbire anche il ritardo atteso δ_i
            if delay_buf > 0 and base_ready + delay_buf > tj.departure_min:
                robust_dropped += 1
                continue
            if not trips_vehicle_compatible(ti, tj):
                continue

            gap = tj.departure_min - ti.arrival_min
            # FIX-VSP-1: depot_return è ora SOLO un flag informativo; il filtro
            # gap > max_idle_at_terminal NON scarta più l'arco. Un arco via
            # deposito lo è per costruzione.
            depot_return = gap > rates.max_idle_at_terminal or via_depot
            if via_depot:
                _VIA_DEPOT_ARCS["count"] += 1
            arcs.append(Arc(i=i, j=j, dh_km=round(dh_km, 1), dh_min=dh_min,
                            gap_min=gap, depot_return=depot_return,
                            via_depot=via_depot,
                            leg_in_min=int(legs["minIn"]) if legs else 0,
                            leg_out_min=int(legs["minOut"]) if legs else 0,
                            leg_in_km=float(legs["kmIn"]) if legs else 0.0,
                            leg_out_km=float(legs["kmOut"]) if legs else 0.0,
                            depot_id=str(legs["depotId"]) if legs else ""))
            # FIX-TIGHT: log diagnostico per archi tight (gap<MIN_LAYOVER) sullo
            # stesso capolinea — sono ESATTAMENTE quelli che prima venivano persi.
            if (same_id or same_cluster) and gap < MIN_LAYOVER:
                tight_arc_count += 1
    if same_cluster_count > 0:
        log(f"  [VSP-CLUSTER] archi extra grazie a cluster geografico: "
            f"{same_cluster_count} (su {len(arcs)} totali)")
    if tight_arc_count > 0:
        log(f"  [VSP-TIGHT] {tight_arc_count} archi tight (gap<{MIN_LAYOVER}min) "
            f"salvati grazie a layover=0 sullo stesso capolinea")
    if robust_dropped > 0:
        _LAST_ROBUST_DROPPED = robust_dropped
        log(f"  [VSP-ROBUST] {robust_dropped} archi stretti scartati per il "
            f"buffer ritardi (delay-robust)")

    # ── PRUNING ANTI-OOM ────────────────────────────────────────────────
    # Con migliaia di corse gli archi crescono quadraticamente (1391 corse →
    # ~800k archi): i 5+1 modelli CP-SAT costruiti in sequenza esauriscono la
    # RAM e il processo viene ucciso (exit code null → 500 al frontend), con
    # tutti gli scenari in UNKNOWN perche' il modello e' troppo grande per il
    # time limit. Sopra la soglia teniamo, per ogni corsa, i K successori
    # migliori (gap+deadhead minori) E i K predecessori migliori: l'unione
    # preserva la connettivita' (nessuna corsa resta orfana) riducendo gli
    # archi di ~4-8x. K e' dimensionato sul budget totale.
    global _LAST_ARCS_PRUNED
    _LAST_ARCS_PRUNED = False
    MAX_ARCS_TOTAL = 250_000
    if len(arcs) > MAX_ARCS_TOTAL:
        _LAST_ARCS_PRUNED = True
        k_per_trip = max(25, MAX_ARCS_TOTAL // (2 * max(n, 1)))

        def _arc_rank(a: Arc) -> tuple:
            # preferisci attese brevi e trasferimenti corti
            return (a.gap_min + a.dh_min * 3, a.dh_km)

        by_succ: dict[int, list[Arc]] = {}
        by_pred: dict[int, list[Arc]] = {}
        for a in arcs:
            by_succ.setdefault(a.i, []).append(a)
            by_pred.setdefault(a.j, []).append(a)
        keep: set[tuple[int, int]] = set()
        for lst in by_succ.values():
            lst.sort(key=_arc_rank)
            keep.update((a.i, a.j) for a in lst[:k_per_trip])
        for lst in by_pred.values():
            lst.sort(key=_arc_rank)
            keep.update((a.i, a.j) for a in lst[:k_per_trip])
        if keep_pairs:
            keep.update(keep_pairs)
        before = len(arcs)
        arcs = [a for a in arcs if (a.i, a.j) in keep]
        log(f"  [VSP-PRUNE] archi {before} -> {len(arcs)} "
            f"(top-{k_per_trip} successori+predecessori per corsa, anti-OOM)")
    return arcs


# ─── ARC COST PRE-COMPUTATION ───────────────────────────────────────────

def precompute_arc_costs(
    arcs: list[Arc],
    trips: list[Trip],
    rates: VehicleCostRates,
    strategy: dict | None = None,
    amplifier: float = 1.0,
) -> dict[tuple[int, int], int]:
    """Calcola il costo di ogni arco scalato per la strategia corrente.

    FIX-2: bonus monolinea e penalità pairing sono ora SCALATI ai costi
    dominanti della funzione obiettivo (fixed_daily ~ 42 EUR). Prima erano
    infinitesimi sotto la soglia di rounding.
    """
    s = strategy or {}
    mul_dh = 1.0 + (s.get("mul_deadhead", 1.0) - 1.0) * amplifier
    mul_idle = 1.0 + (s.get("mul_idle", 1.0) - 1.0) * amplifier
    mul_depot = 1.0 + (s.get("mul_depot", 1.0) - 1.0) * amplifier
    mul_mono = 1.0 + (s.get("mul_monolinea", 1.0) - 1.0) * amplifier
    mul_pair = 1.0 + (s.get("mul_pairing", 1.0) - 1.0) * amplifier

    costs: dict[tuple[int, int], int] = {}
    for a in arcs:
        ti = trips[a.i]
        tj = trips[a.j]
        vtype = ti.required_vehicle
        fixed_ref = rates.fixed_daily.get(vtype, 42.0)

        cost_euro = 0.0

        # Deadhead: km al NETTO del corrispettivo sui vuoti (quello della rete
        # della corsa che si va a servire, se lo paga sui vuoti; tappa 6.29)
        # piu' il tempo del conducente, che e' il costo vero.
        if a.dh_km > rates.min_deadhead_km:
            km_netto_arc = max(0.0, rates.per_deadhead_km.get(vtype, 0.80)
                               - corrispettivo_vuoti(tj, rates))
            cost_euro += (a.dh_km * km_netto_arc
                          + max(0.0, float(a.dh_min or 0)) * rates.driver_cost_per_min) * mul_dh

        # Idle. Alla sosta del mezzo si aggiunge il prezzo vero dell'attesa:
        # oltre il limite di vettura incustodita quei minuti sono tempo di
        # conducente (o un'autovettura che porta il cambio). In deposito no:
        # il mezzo e' a casa e non c'e' nessuno a tenerlo d'occhio.
        idle_min = max(0, a.gap_min - max(a.dh_min, MIN_LAYOVER))
        cost_euro += idle_min * rates.idle_per_min * mul_idle
        if idle_min > rates.long_idle_threshold:
            cost_euro += (idle_min - rates.long_idle_threshold) * rates.long_idle_per_min * mul_idle
        if not a.depot_return:
            presidiata = max(0, idle_min - int(rates.terminal_wait_free_min or 0))
            cost_euro += presidiata * rates.driver_cost_per_min * mul_idle

        # Depot return
        if a.depot_return:
            cost_euro += rates.per_depot_return * mul_depot

        # FIX-2: Bonus monolinea ORA scalato sui costi reali
        # Scala: 15% del costo fisso giornaliero per ogni punto sopra 1.0
        # Con mul_mono=4.0: sconto di (4-1)*0.15*42 = ~19 EUR per arco same-route
        # Prima era 0.5*(mul-1)=1.5 EUR, sotto la soglia di rumore
        if mul_mono > 1.0 and ti.route_id == tj.route_id:
            cost_euro -= fixed_ref * 0.15 * (mul_mono - 1.0)

        # FIX-2: Penalità pairing ORA rilevante
        # Con mul_pair=2.5 e gap=30min: 30*0.05*1.5 = 2.25 EUR (era 0.225)
        if mul_pair > 1.0:
            cost_euro += a.gap_min * 0.05 * (mul_pair - 1.0)

        # VCSP: penalità di feedback dal CSP (costo-ombra del pairing).
        # NON scalata per strategia: è un segnale assoluto in EUR.
        if a.penalty_eur:
            cost_euro += a.penalty_eur

        # SAGOMA: accostare due corse di taglia diversa declassa la piu'
        # esigente per tutta la sua durata. La penalita' viveva solo nel costo
        # di catena, che il CP-SAT non usa: senza questo termine il modello —
        # dove le catene NASCONO — sceglieva liberamente blocchi misti e la
        # ricerca locale poi non li disfaceva piu'.
        si = VEHICLE_SIZE.get(ti.required_vehicle, 3)
        sj = VEHICLE_SIZE.get(tj.required_vehicle, 3)
        if si != sj:
            grande, piccolo = (ti, sj) if si > sj else (tj, si)
            livelli = abs(si - sj)
            tasso = (rates.downsize_peak_per_level_per_min
                     if is_peak_hour(grande.departure_min)
                     else rates.downsize_offpeak_per_level_per_min)
            cost_euro += livelli * grande.duration_min * tasso
            # piu' il vantaggio di classe restituito (vedi chain_cost_detailed):
            # declassare non deve convenire per il solo risparmio sul mezzo
            grande_t = canonical_vehicle_type(max(si, sj))
            piccolo_t = canonical_vehicle_type(piccolo)
            cost_euro += max(0.0, rates.fixed_daily.get(grande_t, 42.0)
                             - rates.fixed_daily.get(piccolo_t, 42.0)) * 0.5

        # NORMATIVA: costo per cambio di linea (VINCOLO_CAMBI_LINEA)
        if rates.cost_per_line_change > 0 and ti.route_id != tj.route_id:
            cost_euro += rates.cost_per_line_change

        # REGOLA DEL GIRO: dal capolinea periferico si riparte con la corsa di
        # ritorno della stessa linea; ogni altro arco costa il giro saltato
        if rates.per_missed_turnaround > 0 and _TURNAROUND_NEXT.get(a.i) not in (None, a.j):
            cost_euro += rates.per_missed_turnaround

        # NB: niente max(0, …). Il bonus monolinea (sottrattivo) deve poter
        # rendere un arco "same-route" più economico di uno neutro: troncare a 0
        # azzererebbe il segnale di preferenza. CP-SAT gestisce coefficienti
        # negativi e nv*BIG resta dominante. Il bonus è comunque limitato
        # (fixed_ref*0.15*(mul-1)), quindi non genera costi patologici.
        costs[(a.i, a.j)] = int(round(cost_euro * COST_SCALE))
    return costs


def precompute_fixed_costs(
    trips: list[Trip],
    rates: VehicleCostRates,
    strategy: dict | None = None,
    amplifier: float = 1.0,
) -> list[int]:
    base_mul = (strategy or {}).get("mul_fixed", 1.0)
    mul = 1.0 + (base_mul - 1.0) * amplifier
    return [int(round(rates.fixed_daily.get(t.required_vehicle, 42.0) * mul * COST_SCALE)) for t in trips]


# ─── WARM-START: greedy + perturbazioni diversificanti ──────────────────

def chains_from_trip_ids(
    seed_chains: list[list[str]] | None,
    trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc],
) -> tuple[list[list[int]], dict]:
    """Il piano di un round precedente (blocchi come liste di tripId) tradotto in
    catene di indici valide per QUESTO modello — la partenza a caldo del VCSP.

    Ogni round del VCSP ripartiva da zero: il greedy costruiva una baseline nuova
    e le penalita' d'arco del CSP la spostavano dove capitava. Da li' i round che
    oscillano (giro BA: 25, 25, 27, 21, 33 vetture con lo stesso orario) invece di
    migliorare l'uno sull'altro. Ripartendo dal piano migliore trovato finora il
    solver CORREGGE un piano buono invece di rifarne uno.

    Una catena arrivata da fuori NON e' affidabile e qui si ripara, non si
    rifiuta:
      - una corsa che questo modello non conosce si salta (corse escluse,
        categorie diverse, feed cambiato);
      - una corsa ripetuta si tiene una volta sola: un mezzo non fa due volte la
        stessa corsa;
      - un aggancio che qui non esiste (arco assente: incompatibilita' di mezzo,
        trasferimento impossibile) SPEZZA la catena in due invece di invalidarla:
        due mezzi al posto di uno sono un piano peggiore, non un piano illegale;
      - le corse rimaste scoperte diventano un blocco per una: la partenza a
        caldo deve coprire TUTTO l'orario, o non e' una soluzione.
    Cosi' il ritorno e' sempre una soluzione ammissibile, qualunque cosa arrivi.
    """
    diag = {"catenePassate": len(seed_chains or []), "catene": 0,
            "corseRiconosciute": 0, "corseIgnote": 0, "corseDoppie": 0,
            "aggancioMancante": 0, "corseAggiunte": 0}
    if not seed_chains:
        return [], diag

    per_id = {t.trip_id: t.idx for t in trips}
    assegnate: set[int] = set()
    out: list[list[int]] = []

    for catena in seed_chains:
        if not isinstance(catena, (list, tuple)):
            continue
        corrente: list[int] = []
        for tid in catena:
            idx = per_id.get(str(tid))
            if idx is None:
                diag["corseIgnote"] += 1
                continue
            if idx in assegnate:
                diag["corseDoppie"] += 1
                continue
            if corrente and (corrente[-1], idx) not in arcs_lookup:
                out.append(corrente)
                corrente = []
                diag["aggancioMancante"] += 1
            corrente.append(idx)
            assegnate.add(idx)
            diag["corseRiconosciute"] += 1
        if corrente:
            out.append(corrente)

    for t in trips:
        if t.idx not in assegnate:
            out.append([t.idx])
            diag["corseAggiunte"] += 1

    diag["catene"] = len(out)
    return out, diag


# ═══════════════════════════════════════════════════════════════
#  IL LUCCHETTO — turni macchina decisi dall'operatore
# ═══════════════════════════════════════════════════════════════
#
# Un operatore che sposta tre corse a mano in Fucina e poi rilancia il solver
# si vedeva buttare via il lavoro: il modello ripartiva da zero e la partenza
# a caldo e' solo un suggerimento. Il lucchetto e' l'altra cosa: un turno
# bloccato entra nel modello come VINCOLO DURO — stesse corse, stesso ordine,
# nessuna corsa in piu' prima o dopo — e attraversa intatto ogni fase (CP-SAT,
# greedy, ricerca locale, eliminazione veicoli, riduzione iterativa, post-pass
# di normativa e sagoma). Se il modello non puo' rispettarlo lo dice con un
# errore parlante, invece di aggiustarlo in silenzio come fa la partenza a caldo.
#
# Formato input (data.lockedChains), uno dei due:
#   [{"vehicleId": "U007", "tripIds": ["t1", "t2", ...]}, ...]
#   [["t1", "t2", ...], ...]

class LockedChainError(ValueError):
    """Un turno bloccato che QUESTO modello non puo' rispettare: dice quale
    turno, quale corsa o quale aggancio, e perche'."""


@dataclass
class LockedPlan:
    chains: list[list[int]]
    vehicle_ids: list[str | None]
    trips: set[int] = field(default_factory=set)
    arcs: set[tuple[int, int]] = field(default_factory=set)
    first: set[int] = field(default_factory=set)
    last: set[int] = field(default_factory=set)
    _forme: dict[tuple[int, ...], str | None] = field(default_factory=dict, repr=False)

    def __post_init__(self) -> None:
        for c, vid in zip(self.chains, self.vehicle_ids):
            self.trips.update(c)
            self.first.add(c[0])
            self.last.add(c[-1])
            for k in range(len(c) - 1):
                self.arcs.add((c[k], c[k + 1]))
            self._forme[tuple(c)] = vid

    def __bool__(self) -> bool:
        return bool(self.chains)

    def is_locked_chain(self, chain: list[int]) -> bool:
        return tuple(chain) in self._forme

    def vehicle_id_of(self, chain: list[int]) -> str | None:
        return self._forme.get(tuple(chain))


def _ora(m: int) -> str:
    return min_to_time(int(m))[:5]


def _corsa_parlante(t: Trip) -> str:
    return (f"{t.route_name} delle {_ora(t.departure_min)} "
            f"({t.first_stop_name or '?'} → {t.last_stop_name or '?'})")


def _iter_locked_raw(raw: Any):
    """Normalizza i due formati ammessi in (vehicleId|None, [tripId, ...])."""
    if not isinstance(raw, (list, tuple)):
        return
    for voce in raw:
        if isinstance(voce, dict):
            vid, ids = voce.get("vehicleId"), voce.get("tripIds")
        else:
            vid, ids = None, voce
        if not isinstance(ids, (list, tuple)):
            continue
        ids = [str(x) for x in ids if x is not None and str(x).strip()]
        if not ids:
            continue
        yield (str(vid).strip() or None) if vid is not None else None, ids


def locked_pairs_from_input(raw: Any, trips: list[Trip]) -> set[tuple[int, int]]:
    """Solo gli agganci (coppie di indici) chiesti dai turni bloccati, PRIMA che
    gli archi esistano: il pruning anti-OOM non deve scartarli. Nessun
    controllo qui — lo fa locked_plan_from_input."""
    per_id = {t.trip_id: t.idx for t in trips}
    coppie: set[tuple[int, int]] = set()
    for _vid, ids in _iter_locked_raw(raw):
        idxs = [per_id[x] for x in ids if x in per_id]
        coppie.update((idxs[k], idxs[k + 1]) for k in range(len(idxs) - 1))
    return coppie


def locked_plan_from_input(raw: Any, trips: list[Trip],
                           arcs_lookup: dict[tuple[int, int], Arc]) -> LockedPlan | None:
    """I turni bloccati tradotti in catene di indici per QUESTO modello.

    A differenza della partenza a caldo (chains_from_trip_ids) qui NON si
    ripara nulla: una corsa che non c'e', una corsa in due turni, un aggancio
    che il modello non ammette sono errori parlanti. Il lucchetto e' una
    decisione dell'operatore, e un vincolo che si aggiusta da solo non e' un
    vincolo.
    """
    per_id = {t.trip_id: t.idx for t in trips}
    chains: list[list[int]] = []
    vids: list[str | None] = []
    owner: dict[int, str] = {}
    matricole: set[str] = set()
    for n, (vid, ids) in enumerate(_iter_locked_raw(raw), start=1):
        nome = vid or f"#{n}"
        if vid:
            if vid in matricole:
                raise LockedChainError(
                    f"Due turni bloccati portano la stessa matricola {vid}: rinominane uno.")
            matricole.add(vid)
        idxs: list[int] = []
        for tid in ids:
            idx = per_id.get(tid)
            if idx is None:
                raise LockedChainError(
                    f"Turno bloccato {nome}: la corsa {tid} non è in questo orario "
                    f"(linea esclusa dal calcolo o quadro cambiato). Sbloccalo o rimetti la linea.")
            if idx in owner:
                raise LockedChainError(
                    f"La corsa {_corsa_parlante(trips[idx])} è in due turni bloccati "
                    f"({owner[idx]} e {nome}): un mezzo solo può farla.")
            owner[idx] = nome
            idxs.append(idx)
        for k in range(len(idxs) - 1):
            a, b = idxs[k], idxs[k + 1]
            if (a, b) in arcs_lookup:
                continue
            ta, tb = trips[a], trips[b]
            if tb.departure_min < ta.arrival_min:
                perche = (f"si sovrappongono — la prima arriva alle {_ora(ta.arrival_min)}, "
                          f"la seconda parte alle {_ora(tb.departure_min)}")
            elif not trips_vehicle_compatible(ta, tb):
                perche = "mezzi o reti incompatibili (categoria di servizio, sagoma)"
            else:
                perche = (f"il trasferimento {ta.last_stop_name or '?'} → {tb.first_stop_name or '?'} "
                          f"non ci sta nei {tb.departure_min - ta.arrival_min}′ disponibili, "
                          f"oppure l'attesa supera il massimo ammesso")
            raise LockedChainError(
                f"Turno bloccato {nome}: l'aggancio {_corsa_parlante(ta)} → "
                f"{_corsa_parlante(tb)} non è ammesso dal modello: {perche}.")
        if not chain_servable_by_single_vehicle(idxs, trips):
            raise LockedChainError(
                f"Turno bloccato {nome}: nessun mezzo unico copre tutte le sue corse "
                f"(taglie richieste troppo diverse).")
        chains.append(idxs)
        vids.append(vid)
    if not chains:
        return None
    return LockedPlan(chains=chains, vehicle_ids=vids)


def _pin_locked(model: Any, seq: dict[tuple[int, int], Any], first: list, last: list,
                locked: LockedPlan | None) -> int:
    """Il lucchetto nel modello ad archi: ogni aggancio del turno bloccato e'
    acceso, la prima corsa apre un mezzo, l'ultima lo chiude. Cosi' il turno
    non puo' perdere corse ne' riceverne. Ritorna quanti vincoli ha messo."""
    if not locked:
        return 0
    n = 0
    for key in locked.arcs:
        var = seq.get(key)
        if var is None:          # impossibile dopo locked_plan_from_input
            raise LockedChainError(f"Aggancio bloccato {key} senza arco nel modello")
        model.add(var == 1)
        n += 1
    for i in locked.first:
        model.add(first[i] == 1)
        n += 1
    for i in locked.last:
        model.add(last[i] == 1)
        n += 1
    return n


def _nogood_vars(seq: dict[tuple[int, int], Any], forbidden: set[tuple[int, int]],
                 locked: LockedPlan | None) -> list:
    """Le variabili di un no-good cut. Gli agganci bloccati stanno in OGNI
    soluzione e non possono contare come "archi da cambiare": restano fuori
    dal taglio, altrimenti un lucchetto grande lo renderebbe insoddisfacibile."""
    esclusi = locked.arcs if locked else ()
    return [seq[k] for k in forbidden if k in seq and k not in esclusi]


def mezzi_della_corsa(t: Trip, con_filobus: bool = True) -> list[str]:
    """I tipi di mezzo che possono fare la corsa: il suo, se e' inchiodata;
    altrimenti il dichiarato e un gradino sotto. Lo stesso criterio di
    `trips_vehicle_compatible` e di `chain_servable_by_single_vehicle`.

    `con_filobus=False` toglie il filobus dalle corse NON inchiodate: a pari
    taglia del 12m, per loro serve solo in una catena con una corsa inchiodata
    al filobus, e se nell'orario non ce n'e' nessuna e' un doppione del 12m
    che raddoppia le variabili del modello senza cambiare niente."""
    req = VEHICLE_SIZE.get(t.required_vehicle, 3)
    return [vt for vt in VEHICLE_TYPES
            if (t.forced and vt == t.required_vehicle)
            or (not t.forced and can_vehicle_serve(VEHICLE_SIZE[vt], req)
                and (con_filobus or vt != "filobus"))]


def _sagoma_nel_modello(model: Any, trips: list[Trip], arcs: list[Arc],
                        seq: dict[tuple[int, int], Any], locked: LockedPlan | None,
                        tag: str, hint_chains: list[list[int]] | None = None) -> int:
    """La sagoma DENTRO il modello ad archi.

    Un arco dice solo che le sue due corse hanno un mezzo in comune, e la
    compatibilita' non e' transitiva: autosnodato → 12m → 10m e' valida coppia
    per coppia, ma nessun mezzo fa tutta la catena. Quelle catene si tagliavano
    dopo il solve (`enforce_sagoma_chains`) e ogni taglio era una vettura che
    il modello non aveva contato: il tetto di flotta saltava senza avviso.

    Qui ogni corsa sceglie il tipo del mezzo che la fa (una booleana per tipo
    possibile, esattamente una accesa) e ogni arco acceso porta un tipo che le
    sue due corse ammettono entrambe: in ogni corsa entra al piu' un arco di
    quel tipo e ne esce al piu' uno, e solo se la corsa ha quel tipo. E' il
    flusso per tipo di mezzo: una catena del modello ha un mezzo solo per
    costruzione e il numero di vetture del modello e' quello del piano. La
    forma a flusso tiene stretto il rilassamento lineare: la versione con
    l'uguaglianza condizionata sugli archi era giusta ma lenta (su 480 corse
    in 60 s restava a 32 vetture contro 26).

    Gli agganci del lucchetto restano fuori: li ha decisi l'operatore e non si
    spezzano. Ritorna gli archi che hanno avuto bisogno di una scelta di tipo.
    """
    con_filobus = any(t.forced and t.required_vehicle == "filobus" for t in trips)
    possibili = [mezzi_della_corsa(t, con_filobus) for t in trips]
    bloccati = locked.arcs if locked else frozenset()
    # la corsa e' di un tipo solo: una booleana per tipo possibile
    tipo: list[dict[str, Any]] = []
    for i, tipi in enumerate(possibili):
        vs = {vt: model.new_bool_var(f"{tag}_t{i}_{vt}") for vt in tipi}
        if vs:
            model.add_exactly_one(vs.values())
        tipo.append(vs)
    entra: dict[tuple[int, str], list[Any]] = defaultdict(list)
    esce: dict[tuple[int, str], list[Any]] = defaultdict(list)
    scelte = 0
    for a in arcs:
        key = (a.i, a.j)
        if key in bloccati:
            continue
        comuni = [vt for vt in possibili[a.i] if vt in tipo[a.j]]
        if len(comuni) == 1:
            # un tipo solo possibile: l'arco stesso e' «di quel tipo»
            per_tipo = {comuni[0]: seq[key]}
        else:
            per_tipo = {vt: model.new_bool_var(f"{tag}_a{a.i}_{a.j}_{vt}") for vt in comuni}
            # comuni vuoto non capita (l'arco non esisterebbe): l'arco resta spento
            model.add(seq[key] == sum(per_tipo.values()))
            scelte += 1
        for vt, x in per_tipo.items():
            esce[(a.i, vt)].append(x)
            entra[(a.j, vt)].append(x)
    for (i, vt), xs in esce.items():
        model.add(sum(xs) <= tipo[i][vt])
    for (j, vt), xs in entra.items():
        model.add(sum(xs) <= tipo[j][vt])
    # partenza a caldo: alle catene che un mezzo solo puo' fare si suggerisce
    # quel mezzo; le altre (scale ereditate) restano senza suggerimento
    for c in hint_chains or []:
        comuni_c = set(possibili[c[0]]) if c else set()
        for i in c:
            comuni_c &= set(possibili[i])
        if not comuni_c:
            continue
        scelto = assign_vehicle_type(c, trips)
        vt = scelto if scelto in comuni_c else sorted(comuni_c, key=lambda x: -VEHICLE_SIZE[x])[0]
        for i in c:
            for altro, var in tipo[i].items():
                model.add_hint(var, 1 if altro == vt else 0)
    return scelte


def _scorpora(chains: list[list[int]], locked: LockedPlan | None
              ) -> tuple[list[list[int]], list[list[int]]]:
    """(catene libere, catene bloccate). Le euristiche che rimaneggiano le
    catene lavorano solo sulle prime; le seconde tornano intatte in coda."""
    if not locked:
        return [list(c) for c in chains], []
    libere: list[list[int]] = []
    bloccate: list[list[int]] = []
    for c in chains:
        (bloccate if locked.is_locked_chain(c) else libere).append(list(c))
    return libere, bloccate


def validate_locked(chains: list[list[int]], locked: LockedPlan | None,
                    trips: list[Trip], where: str = "") -> list[str]:
    """Ogni turno bloccato deve comparire nel piano tale e quale. Ritorna le
    violazioni (vuoto = tutto a posto) e le logga."""
    if not locked:
        return []
    forme = {tuple(c) for c in chains}
    rotti: list[str] = []
    for c, vid in zip(locked.chains, locked.vehicle_ids):
        if tuple(c) not in forme:
            rotti.append(f"{vid or '#'} ({len(c)} corse, prima {_corsa_parlante(trips[c[0]])})")
    if rotti:
        log(f"  [VSP-LOCK{(' ' + where) if where else ''}] LUCCHETTO ROTTO su {len(rotti)} turni: "
            + "; ".join(rotti[:5]))
    return rotti


def greedy_warmstart(
    trips: list[Trip], arcs: list[Arc], arcs_lookup: dict[tuple[int, int], Arc],
    rates: VehicleCostRates, rng: random.Random | None = None,
    pref: str = "cost",
    new_vehicle_penalty_eur: float = 0.0,
    locked: LockedPlan | None = None,
) -> list[list[int]]:
    """Greedy warmstart. `pref` controlla l'euristica di assegnazione:
       - 'cost'      : minimizza costo incrementale (default)
       - 'route'     : preferisce same-route anche a costo maggiore
       - 'nearest'   : preferisce arco con minor gap
       - 'saturate'  : preferisce IL VEICOLO PIU' PIENO (max trip già assegnati)
                       → satura un veicolo prima di passare al successivo
       - 'random'    : tra le opzioni feasible ne sceglie una casuale

    FIX-VSP-6: `new_vehicle_penalty_eur` (default 0 = nessun effetto)
    introduce un costo virtuale per la creazione di un nuovo veicolo:
    quando >0, il greedy preferisce il riuso anche con archi peggiori,
    rifiutando il nuovo veicolo se penalty supera il delta. In modalità
    strict/lexicographic si imposta a ~3× fixed_daily medio per saturare
    al massimo i veicoli esistenti.
    """
    n = len(trips)
    sorted_indices = sorted(range(n), key=lambda i: trips[i].departure_min)
    adj: dict[int, list[Arc]] = defaultdict(list)
    for a in arcs:
        adj[a.i].append(a)

    vehicles: list[list[int]] = []
    vehicle_last: list[int] = []
    vehicle_types: list[str] = []
    # Finestra delle taglie richieste dal blocco: il mezzo non si sceglie sulla
    # prima corsa (lo faceva, e con la sagoma perdeva catene fattibili — un
    # blocco aperto su una 12m rifiutava una 10m che un solo 10m avrebbe
    # coperto entrambe), ma sull'insieme delle corse che il blocco serve.
    vehicle_min: list[int] = []
    vehicle_max: list[int] = []
    vehicle_forced: list[str | None] = []
    assigned = [False] * n
    # Il lucchetto: le corse dei turni bloccati non entrano nel greedy; i loro
    # turni tornano in coda tali e quali.
    if locked:
        for idx in locked.trips:
            assigned[idx] = True

    def _open_vehicle(idx: int, t: Trip) -> None:
        s = VEHICLE_SIZE.get(t.required_vehicle, 3)
        vehicles.append([idx])
        vehicle_last.append(idx)
        noto = t.required_vehicle in VEHICLE_TYPES
        vehicle_types.append(t.required_vehicle if (t.forced and noto)
                             else t.required_vehicle if noto
                             else canonical_vehicle_type(s))
        vehicle_min.append(s)
        vehicle_max.append(s)
        vehicle_forced.append(t.required_vehicle if t.forced else None)

    def _accept(vi: int, idx: int, t: Trip) -> None:
        s = VEHICLE_SIZE.get(t.required_vehicle, 3)
        vehicles[vi].append(idx)
        vehicle_last[vi] = idx
        vehicle_min[vi] = min(vehicle_min[vi], s)
        vehicle_max[vi] = max(vehicle_max[vi], s)
        if t.forced and not vehicle_forced[vi]:
            vehicle_forced[vi] = t.required_vehicle
        vehicle_types[vi] = (vehicle_forced[vi]
                             or canonical_vehicle_type(vehicle_min[vi]))

    for idx in sorted_indices:
        if assigned[idx]:
            continue
        trip = trips[idx]
        req_size = VEHICLE_SIZE.get(trip.required_vehicle, 3)
        candidates = []

        for vi in range(len(vehicles)):
            vtype = vehicle_types[vi]
            vsize = VEHICLE_SIZE.get(vtype, 3)
            forced_here = vehicle_forced[vi]
            if trip.forced and forced_here and forced_here != trip.required_vehicle:
                continue
            if forced_here:
                # blocco inchiodato: la corsa deve tollerare quel mezzo
                if not can_vehicle_serve(VEHICLE_SIZE.get(forced_here, 3), req_size):
                    continue
            elif trip.forced:
                # la corsa inchioda il blocco: il mezzo deve servire anche le altre
                fs = VEHICLE_SIZE.get(trip.required_vehicle, 3)
                if fs > vehicle_min[vi] or (vehicle_max[vi] - fs) > MAX_DOWNSIZE_LEVELS:
                    continue
            elif (max(vehicle_max[vi], req_size) - min(vehicle_min[vi], req_size)) > MAX_DOWNSIZE_LEVELS:
                continue
            last_idx = vehicle_last[vi]
            arc_found = None
            for a in adj[last_idx]:
                if a.j == idx:
                    arc_found = a
                    break
            if arc_found is None:
                continue
            gap = trip.departure_min - trips[last_idx].arrival_min
            dh_cost = arc_found.dh_km * rates.per_deadhead_km.get(vtype, 0.80)
            idle_min = max(0, gap - max(arc_found.dh_min, MIN_LAYOVER))
            idle_cost = idle_min * rates.idle_per_min
            depot_cost = rates.per_depot_return if arc_found.depot_return else 0
            base_score = dh_cost + idle_cost + depot_cost
            same_route = trips[last_idx].route_id == trip.route_id

            if pref == "route":
                score = base_score - (10.0 if same_route else 0.0)
            elif pref == "nearest":
                score = gap
            elif pref == "saturate":
                # Più trip ha già il veicolo, più è preferibile (score basso = meglio)
                # Aggiungiamo penalità minima per coerenza di costo
                score = -len(vehicles[vi]) * 100.0 + base_score * 0.01
            elif pref == "random":
                score = 0  # scelta random dopo
            else:
                score = base_score
            candidates.append((score, vi))

        if candidates:
            if pref == "random" and rng is not None:
                _, best_v = rng.choice(candidates)
                _accept(best_v, idx, trip)
                assigned[idx] = True
            else:
                candidates.sort(key=lambda x: x[0])
                best_score, best_v = candidates[0]
                # FIX-VSP-6: in saturation mode (penalty>0), accetta SEMPRE il riuso
                # anche quando il costo incrementale è alto, finché < soglia.
                # Il default 0.0 preserva il comportamento storico (sempre riuso).
                if new_vehicle_penalty_eur > 0:
                    # Score effettivo "nuovo veicolo" = fixed_daily + penalty
                    # Se best_score (in unità score, ~EUR) supera questa soglia
                    # virtuale, conviene creare un nuovo veicolo.
                    new_veh_threshold = (
                        rates.fixed_daily.get(trip.required_vehicle, 42.0)
                        + new_vehicle_penalty_eur
                    )
                    if best_score > new_veh_threshold:
                        _open_vehicle(idx, trip)
                        assigned[idx] = True
                        continue
                _accept(best_v, idx, trip)
                assigned[idx] = True
        else:
            _open_vehicle(idx, trip)
            assigned[idx] = True
    if locked:
        return [list(c) for c in locked.chains] + vehicles
    return vehicles


def generate_diverse_warmstarts(
    trips: list[Trip], arcs: list[Arc], arcs_lookup: dict[tuple[int, int], Arc],
    rates: VehicleCostRates, n_variants: int,
    new_vehicle_penalty_eur: float = 0.0,
    locked: LockedPlan | None = None,
) -> list[list[list[int]]]:
    """FIX-1: genera N warm-start strutturalmente diversi per iniettare
    diversità nei primi scenari del portfolio.

    FIX-VSP-6: propaga `new_vehicle_penalty_eur` ai greedy sottostanti.
    """
    variants = []
    prefs = ["saturate", "cost", "route", "nearest", "saturate", "random"]
    for i in range(n_variants):
        pref = prefs[i % len(prefs)]
        rng = random.Random(1000 + i * 17)
        try:
            chains = greedy_warmstart(
                trips, arcs, arcs_lookup, rates, rng=rng, pref=pref,
                new_vehicle_penalty_eur=new_vehicle_penalty_eur,
                locked=locked,
            )
            if chains:
                variants.append(chains)
        except Exception as e:
            log(f"  [WS-variant-{i}/{pref}] failed: {e}")
    return variants


# ─── CP-SAT MODEL ───────────────────────────────────────────────────────

def solve_vsp_cost_based(
    trips: list[Trip], arcs: list[Arc],
    arc_costs: dict[tuple[int, int], int], fixed_costs: list[int],
    rates: VehicleCostRates, category: str,
    time_limit: int = 60,
    warmstart_chains: list[list[int]] | None = None,
    intensity: str = "normal", seed: int = 42, label: str = "balanced",
    # FIX-3: no-good cuts tra scenari
    forbidden_arc_sets: list[set[tuple[int, int]]] | None = None,
    min_arc_diff_pct: float = 0.12,
    min_arc_diff_abs: int = 5,
    # REGOLA #1: bonus extra (in COST_SCALE units) aggiunto a ogni first[i]
    # per spingere il solver a minimizzare il numero di turni macchina.
    vehicle_priority_bonus: int = 0,
    # LUCCHETTO: turni decisi dall'operatore, vincolo duro (vedi _pin_locked)
    locked: LockedPlan | None = None,
) -> tuple[str, list[list[int]], dict]:
    n = len(trips)
    if n == 0:
        return "OPTIMAL", [], _empty_metrics()

    t0 = time.time()
    model = cp_model.CpModel()

    seq: dict[tuple[int, int], Any] = {}
    for a in arcs:
        seq[(a.i, a.j)] = model.new_bool_var(f"s_{a.i}_{a.j}")

    first = [model.new_bool_var(f"f_{i}") for i in range(n)]
    last = [model.new_bool_var(f"l_{i}") for i in range(n)]

    in_arcs: dict[int, list[tuple[int, int]]] = defaultdict(list)
    out_arcs: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for a in arcs:
        in_arcs[a.j].append((a.i, a.j))
        out_arcs[a.i].append((a.i, a.j))

    for j in range(n):
        predecessors = [seq[k] for k in in_arcs[j]]
        model.add(sum(predecessors) + first[j] == 1)

    for i in range(n):
        successors = [seq[k] for k in out_arcs[i]]
        model.add(sum(successors) + last[i] == 1)

    num_vehicles = model.new_int_var(0, n, "nv")
    model.add(num_vehicles == sum(first))
    _pin_locked(model, seq, first, last, locked)
    _sagoma_nel_modello(model, trips, arcs, seq, locked, "c", warmstart_chains)

    # FIX-3: NO-GOOD CUTS - forza diversità strutturale rispetto a soluzioni già viste
    nogood_count = 0
    if forbidden_arc_sets:
        for forbidden in forbidden_arc_sets:
            vars_in_forbidden = _nogood_vars(seq, forbidden, locked)
            if not vars_in_forbidden:
                continue
            min_diff = max(min_arc_diff_abs, int(len(vars_in_forbidden) * min_arc_diff_pct))
            # Almeno min_diff archi del forbidden set NON devono essere selezionati
            # -> sum <= len - min_diff
            model.add(sum(vars_in_forbidden) <= len(vars_in_forbidden) - min_diff)
            nogood_count += 1

    # Objective: real costs in COST_SCALE units
    obj_terms: list = []
    for i in range(n):
        # REGOLA #1: il bonus si SOMMA al costo fisso. Se vehicle_priority_bonus
        # è enorme (modalità lexicographic), il solver minimizzerà il numero
        # di first[i]=1 PRIMA di considerare i costi variabili.
        obj_terms.append(first[i] * (fixed_costs[i] + vehicle_priority_bonus))
    for a in arcs:
        cost_unit = arc_costs.get((a.i, a.j), 0)
        if cost_unit > 0:
            obj_terms.append(seq[(a.i, a.j)] * cost_unit)
    # REGOLA DEL GIRO: chiudere il turno macchina su un capolinea periferico
    # che ha la corsa di ritorno in partenza costa come saltare il giro
    if rates.per_missed_turnaround > 0 and _TURNAROUND_NEXT:
        end_cost = int(round(rates.per_missed_turnaround * COST_SCALE))
        for i in _TURNAROUND_NEXT:
            obj_terms.append(last[i] * end_cost)

    model.minimize(sum(obj_terms))

    # Warm start
    if warmstart_chains:
        first_set: set[int] = set()
        last_set: set[int] = set()
        seq_set: set[tuple[int, int]] = set()
        for chain in warmstart_chains:
            if not chain:
                continue
            first_set.add(chain[0])
            last_set.add(chain[-1])
            for k in range(len(chain) - 1):
                seq_set.add((chain[k], chain[k + 1]))
        for i in range(n):
            model.add_hint(first[i], 1 if i in first_set else 0)
            model.add_hint(last[i], 1 if i in last_set else 0)
        for key, var in seq.items():
            model.add_hint(var, 1 if key in seq_set else 0)

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = time_limit
    solver.parameters.log_search_progress = False
    solver.parameters.random_seed = seed
    solver.parameters.randomize_search = True
    if intensity == "fast":
        solver.parameters.num_workers = 4
    elif intensity == "deep":
        solver.parameters.num_workers = 12
        solver.parameters.linearization_level = 2
        solver.parameters.symmetry_level = 2
    elif intensity == "extreme":
        solver.parameters.num_workers = 16
        solver.parameters.linearization_level = 2
        solver.parameters.symmetry_level = 2
        solver.parameters.cp_model_probing_level = 3
    else:
        solver.parameters.num_workers = 8

    log(f"  [VSP-{category}/{label}] Model: {n} trips, {len(arcs)} arcs, "
        f"tl={time_limit}s, seed={seed}, int={intensity}, nogood_cuts={nogood_count}, "
        f"veh_prio_bonus={vehicle_priority_bonus}")
    status_code = solver.solve(model)
    elapsed = time.time() - t0
    status_str = solver.status_name(status_code)

    if status_code not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        log(f"  [VSP-{category}/{label}] Status={status_str}, no solution in {elapsed:.1f}s")
        return status_str, [], _empty_metrics(elapsed)

    chains = _extract_chains(n, arcs, seq, first, solver)
    num_veh = solver.value(num_vehicles)
    obj_euro = solver.objective_value / COST_SCALE

    total_dh_km = 0.0
    depot_ret = 0
    for a in arcs:
        if solver.value(seq[(a.i, a.j)]):
            total_dh_km += a.dh_km
            if a.depot_return:
                depot_ret += 1

    log(f"  [VSP-{category}/{label}] {status_str}, veh={num_veh}, dh={total_dh_km:.1f}km, "
        f"depot={depot_ret}, cost=EUR{obj_euro:.2f}, t={elapsed:.1f}s")

    return status_str, chains, {
        "vehicles": num_veh, "deadheadKm": round(total_dh_km, 1),
        "depotReturns": depot_ret, "solveTimeSec": round(elapsed, 1),
        "status": status_str, "objectiveValue": round(obj_euro, 2),
    }


def _extract_chains(n, arcs, seq, first, solver):
    start_nodes = [i for i in range(n) if solver.value(first[i])]
    successor = {}
    for a in arcs:
        if solver.value(seq[(a.i, a.j)]):
            successor[a.i] = a.j
    chains = []
    for s in start_nodes:
        chain = [s]
        current = s
        visited = {s}
        while current in successor:
            nxt = successor[current]
            if nxt in visited:
                break
            chain.append(nxt)
            visited.add(nxt)
            current = nxt
        chains.append(chain)
    return chains


def _empty_metrics(elapsed=0.0):
    return {"vehicles": 0, "deadheadKm": 0, "depotReturns": 0,
            "solveTimeSec": round(elapsed, 1), "status": "NO_SOLUTION", "objectiveValue": 0}


def validate_solution(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], n: int, where: str = "",
) -> bool:
    """Insurance: verifica gli invarianti di una soluzione VSP e LOGGA (non
    solleva) se qualcosa è rotto. Copre i requisiti fondamentali del MDVSP:
      - copertura+partizione: ogni corsa in ESATTAMENTE una catena;
      - feasibility d'arco: ogni transizione consecutiva è un arco valido;
      - ordine temporale: arrivo_i ≤ partenza_{i+1};
      - compatibilità veicolo sull'intera catena (downsize).
    Oggi questi invarianti reggono per costruzione (grafo DAG time-forward +
    kept-set), ma il guard blinda da regressioni future a costo ~zero.
    """
    ok = True
    flat = [t for c in chains for t in c]
    if sorted(flat) != list(range(n)):
        ok = False
        log(f"  [VSP-VALIDATE{(' ' + where) if where else ''}] COPERTURA ROTTA: "
            f"{len(flat)} corse ({len(set(flat))} uniche) vs n={n}")
    for ci, c in enumerate(chains):
        for k in range(len(c) - 1):
            if (c[k], c[k + 1]) not in arcs_lookup:
                ok = False
                log(f"  [VSP-VALIDATE] arco assente in catena {ci}: {c[k]}→{c[k+1]}")
            elif trips[c[k]].arrival_min > trips[c[k + 1]].departure_min:
                ok = False
                log(f"  [VSP-VALIDATE] overlap temporale catena {ci}: "
                    f"{c[k]}(arr {trips[c[k]].arrival_min}) > {c[k+1]}(dep {trips[c[k+1]].departure_min})")
        if not chain_servable_by_single_vehicle(c, trips):
            ok = False
            log(f"  [VSP-VALIDATE] catena {ci} non servibile da un solo veicolo (downsize)")
    return ok


def chains_to_arc_set(chains: list[list[int]]) -> set[tuple[int, int]]:
    """Estrae il set di archi (i,j) usati da una soluzione."""
    s: set[tuple[int, int]] = set()
    for chain in chains:
        for k in range(len(chain) - 1):
            s.add((chain[k], chain[k + 1]))
    return s


def _set_workers_by_intensity(solver: cp_model.CpSolver, intensity: str) -> None:
    """FIX-VSP-2: helper condiviso per il setup workers/parametri CP-SAT."""
    solver.parameters.log_search_progress = False
    solver.parameters.randomize_search = True
    if intensity == "fast":
        solver.parameters.num_workers = 4
    elif intensity == "deep":
        solver.parameters.num_workers = 12
        solver.parameters.linearization_level = 2
        solver.parameters.symmetry_level = 2
    elif intensity == "extreme":
        solver.parameters.num_workers = 16
        solver.parameters.linearization_level = 2
        solver.parameters.symmetry_level = 2
        solver.parameters.cp_model_probing_level = 3
    else:
        solver.parameters.num_workers = 8


def solve_vsp_lexicographic(
    trips: list[Trip], arcs: list[Arc],
    arc_costs: dict[tuple[int, int], int], fixed_costs: list[int],
    rates: VehicleCostRates, category: str,
    time_limit: int,
    warmstart_chains: list[list[int]] | None = None,
    intensity: str = "normal", seed: int = 42, label: str = "lexico",
    forbidden_arc_sets: list[set[tuple[int, int]]] | None = None,
    min_arc_diff_pct: float = 0.12,
    min_arc_diff_abs: int = 5,
    locked: LockedPlan | None = None,
) -> tuple[str, list[list[int]], dict]:
    """FIX-VSP-2: solve lessicografico vero a 2 fasi.

      Fase 1: minimizza solo num_vehicles (objective = Σ first[i]).
      Fase 2: vincola num_vehicles == ottimo fase 1, poi minimizza costi variabili.

    Garantito che la fase 2 NON aumenti mai i veicoli rispetto alla fase 1.
    Sostituisce il bonus "enorme ma finito" della modalità lexicographic legacy,
    che era fragile rispetto a max_arc_cost · |archi|.
    """
    n = len(trips)
    if n == 0:
        return "OPTIMAL", [], _empty_metrics()

    in_arcs: dict[int, list[tuple[int, int]]] = defaultdict(list)
    out_arcs: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for a in arcs:
        in_arcs[a.j].append((a.i, a.j))
        out_arcs[a.i].append((a.i, a.j))

    # ── FASE 1: min num_vehicles puro ──────────────────────────────────
    t_phase1 = time.time()
    phase1_budget = max(15, int(time_limit * 0.4))

    model1 = cp_model.CpModel()
    seq1: dict[tuple[int, int], Any] = {}
    for a in arcs:
        seq1[(a.i, a.j)] = model1.new_bool_var(f"s1_{a.i}_{a.j}")
    first1 = [model1.new_bool_var(f"f1_{i}") for i in range(n)]
    last1 = [model1.new_bool_var(f"l1_{i}") for i in range(n)]

    for j in range(n):
        model1.add(sum(seq1[k] for k in in_arcs[j]) + first1[j] == 1)
    for i in range(n):
        model1.add(sum(seq1[k] for k in out_arcs[i]) + last1[i] == 1)

    nv1 = model1.new_int_var(0, n, "nv1")
    model1.add(nv1 == sum(first1))
    _pin_locked(model1, seq1, first1, last1, locked)
    _sagoma_nel_modello(model1, trips, arcs, seq1, locked, "l1", warmstart_chains)

    if forbidden_arc_sets:
        for forbidden in forbidden_arc_sets:
            vars_in_forbidden = _nogood_vars(seq1, forbidden, locked)
            if not vars_in_forbidden:
                continue
            min_diff = max(min_arc_diff_abs, int(len(vars_in_forbidden) * min_arc_diff_pct))
            model1.add(sum(vars_in_forbidden) <= len(vars_in_forbidden) - min_diff)

    if warmstart_chains:
        first_set = {c[0] for c in warmstart_chains if c}
        last_set = {c[-1] for c in warmstart_chains if c}
        seq_set = {(c[k], c[k + 1]) for c in warmstart_chains for k in range(len(c) - 1)}
        for i in range(n):
            model1.add_hint(first1[i], 1 if i in first_set else 0)
            model1.add_hint(last1[i], 1 if i in last_set else 0)
        for key, var in seq1.items():
            model1.add_hint(var, 1 if key in seq_set else 0)

    model1.minimize(nv1)

    solver1 = cp_model.CpSolver()
    solver1.parameters.max_time_in_seconds = phase1_budget
    solver1.parameters.random_seed = seed
    _set_workers_by_intensity(solver1, intensity)

    log(f"  [VSP-LEXI/{label}] Phase 1: minimize #vehicles, "
        f"tl={phase1_budget}s, n={n}, |arcs|={len(arcs)}")
    sc1 = solver1.solve(model1)
    elapsed1 = time.time() - t_phase1
    status1 = solver1.status_name(sc1)

    if sc1 not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        log(f"  [VSP-LEXI/{label}] Phase 1 FAILED: {status1} in {elapsed1:.1f}s")
        return status1, [], _empty_metrics(elapsed1)

    best_nv = solver1.value(nv1)
    phase1_chains = _extract_chains(n, arcs, seq1, first1, solver1)
    log(f"  [VSP-LEXI/{label}] Phase 1 {status1}: {best_nv} veicoli in {elapsed1:.1f}s")

    # ── FASE 2: min costo variabile, num_vehicles bloccato ─────────────
    phase2_budget = max(15, time_limit - int(elapsed1))

    model2 = cp_model.CpModel()
    seq2: dict[tuple[int, int], Any] = {}
    for a in arcs:
        seq2[(a.i, a.j)] = model2.new_bool_var(f"s2_{a.i}_{a.j}")
    first2 = [model2.new_bool_var(f"f2_{i}") for i in range(n)]
    last2 = [model2.new_bool_var(f"l2_{i}") for i in range(n)]

    for j in range(n):
        model2.add(sum(seq2[k] for k in in_arcs[j]) + first2[j] == 1)
    for i in range(n):
        model2.add(sum(seq2[k] for k in out_arcs[i]) + last2[i] == 1)

    nv2 = model2.new_int_var(0, n, "nv2")
    model2.add(nv2 == sum(first2))
    _pin_locked(model2, seq2, first2, last2, locked)
    _sagoma_nel_modello(model2, trips, arcs, seq2, locked, "l2", phase1_chains)
    # ★ vincolo lessicografico ★
    # Se la fase 1 è OPTIMAL, best_nv È il minimo → blocca `==`. Se invece è solo
    # FEASIBLE (timeout), best_nv NON è dimostrato minimo: con `==` la fase 2
    # ottimizzerebbe il costo a parità di un n_veicoli potenzialmente riducibile.
    # Con `<=` la fase 2 può ancora scendere, restando coerente con l'obiettivo
    # primario "min veicoli".
    if status1 == "OPTIMAL":
        model2.add(nv2 == best_nv)
    else:
        model2.add(nv2 <= best_nv)

    if forbidden_arc_sets:
        for forbidden in forbidden_arc_sets:
            vars_in_forbidden = _nogood_vars(seq2, forbidden, locked)
            if not vars_in_forbidden:
                continue
            min_diff = max(min_arc_diff_abs, int(len(vars_in_forbidden) * min_arc_diff_pct))
            model2.add(sum(vars_in_forbidden) <= len(vars_in_forbidden) - min_diff)

    p1_first = {c[0] for c in phase1_chains if c}
    p1_last = {c[-1] for c in phase1_chains if c}
    p1_seq = {(c[k], c[k + 1]) for c in phase1_chains for k in range(len(c) - 1)}
    for i in range(n):
        model2.add_hint(first2[i], 1 if i in p1_first else 0)
        model2.add_hint(last2[i], 1 if i in p1_last else 0)
    for key, var in seq2.items():
        model2.add_hint(var, 1 if key in p1_seq else 0)

    obj_terms: list = []
    for i in range(n):
        obj_terms.append(first2[i] * fixed_costs[i])
    for a in arcs:
        cost_unit = arc_costs.get((a.i, a.j), 0)
        if cost_unit > 0:
            obj_terms.append(seq2[(a.i, a.j)] * cost_unit)
    model2.minimize(sum(obj_terms))

    solver2 = cp_model.CpSolver()
    solver2.parameters.max_time_in_seconds = phase2_budget
    solver2.parameters.random_seed = seed + 1
    _set_workers_by_intensity(solver2, intensity)

    log(f"  [VSP-LEXI/{label}] Phase 2: minimize cost, #veh={best_nv} (locked), "
        f"tl={phase2_budget}s")
    sc2 = solver2.solve(model2)
    elapsed2 = time.time() - t_phase1 - elapsed1
    elapsed_tot = time.time() - t_phase1
    status2 = solver2.status_name(sc2)

    if sc2 not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        log(f"  [VSP-LEXI/{label}] Phase 2 failed ({status2}), uso soluzione fase 1")
        total_dh_km = sum(a.dh_km for a in arcs if solver1.value(seq1[(a.i, a.j)]))
        depot_ret = sum(1 for a in arcs
                        if solver1.value(seq1[(a.i, a.j)]) and a.depot_return)
        return status1, phase1_chains, {
            "vehicles": best_nv,
            "deadheadKm": round(total_dh_km, 1),
            "depotReturns": depot_ret,
            "solveTimeSec": round(elapsed_tot, 1),
            "status": f"PHASE1_ONLY_{status1}",
            "objectiveValue": 0,
            "lexicographic": True,
            "phase1Vehicles": best_nv,
            "phase1TimeSec": round(elapsed1, 1),
            "phase2TimeSec": round(elapsed2, 1),
        }

    chains = _extract_chains(n, arcs, seq2, first2, solver2)
    obj_euro = solver2.objective_value / COST_SCALE
    total_dh_km = sum(a.dh_km for a in arcs if solver2.value(seq2[(a.i, a.j)]))
    depot_ret = sum(1 for a in arcs
                    if solver2.value(seq2[(a.i, a.j)]) and a.depot_return)

    log(f"  [VSP-LEXI/{label}] Phase 2 {status2}: {best_nv} veh (locked), "
        f"cost EUR{obj_euro:.2f}, dh={total_dh_km:.1f}km, "
        f"phase1={elapsed1:.1f}s + phase2={elapsed2:.1f}s")

    return status2, chains, {
        "vehicles": best_nv,
        "deadheadKm": round(total_dh_km, 1),
        "depotReturns": depot_ret,
        "solveTimeSec": round(elapsed_tot, 1),
        "status": f"LEXI_{status2}",
        "objectiveValue": round(obj_euro, 2),
        "lexicographic": True,
        "phase1Vehicles": best_nv,
        "phase1TimeSec": round(elapsed1, 1),
        "phase2TimeSec": round(elapsed2, 1),
    }


# ─── ITERATIVE VEHICLE REDUCTION ────────────────────────────────────────

def solve_vsp_feasibility_with_bound(
    trips: list[Trip], arcs: list[Arc],
    arc_costs: dict[tuple[int, int], int], fixed_costs: list[int],
    max_vehicles: int, time_limit: float,
    warmstart_chains: list[list[int]] | None = None,
    intensity: str = "deep", seed: int = 42, label: str = "feas",
    locked: LockedPlan | None = None,
) -> tuple[str, list[list[int]] | None]:
    """Cerca QUALSIASI assegnazione con #veicoli ≤ max_vehicles.

    Modello: minimizza Σ first[i] (numero veicoli) soggetto a `nv ≤ max_vehicles`,
    con costi variabili come tie-breaker (peso piccolo). Se OPTIMAL/FEASIBLE
    con nv ≤ max_vehicles, ritorna le catene. Se INFEASIBLE, ritorna None.
    """
    n = len(trips)
    if n == 0:
        return "OPTIMAL", []

    in_arcs: dict[int, list[tuple[int, int]]] = defaultdict(list)
    out_arcs: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for a in arcs:
        in_arcs[a.j].append((a.i, a.j))
        out_arcs[a.i].append((a.i, a.j))

    model = cp_model.CpModel()
    seq: dict[tuple[int, int], Any] = {}
    for a in arcs:
        seq[(a.i, a.j)] = model.new_bool_var(f"feq_{a.i}_{a.j}")
    first = [model.new_bool_var(f"ff_{i}") for i in range(n)]
    last = [model.new_bool_var(f"fl_{i}") for i in range(n)]

    for j in range(n):
        model.add(sum(seq[k] for k in in_arcs[j]) + first[j] == 1)
    for i in range(n):
        model.add(sum(seq[k] for k in out_arcs[i]) + last[i] == 1)

    nv = model.new_int_var(0, n, "nv_feas")
    model.add(nv == sum(first))
    model.add(nv <= max_vehicles)         # ★ HARD BOUND ★
    _pin_locked(model, seq, first, last, locked)
    # la sagoma nel modello: senza, il bound valeva su catene che poi si
    # spezzavano, e il piano finale usciva sopra il tetto
    _sagoma_nel_modello(model, trips, arcs, seq, locked, "b", warmstart_chains)

    # Objective: minimize nv (con peso DOMINANTE) + costo variabile tie-breaker.
    # In questo modo se anche nv-1 è feasible, il solver ce lo dirà gratis.
    BIG = 10_000_000
    obj_terms = [nv * BIG]
    for i in range(n):
        if fixed_costs[i] > 0:
            obj_terms.append(first[i] * fixed_costs[i])
    for a in arcs:
        c = arc_costs.get((a.i, a.j), 0)
        if c > 0:
            obj_terms.append(seq[(a.i, a.j)] * c)
    model.minimize(sum(obj_terms))

    if warmstart_chains:
        first_set = {c[0] for c in warmstart_chains if c}
        last_set = {c[-1] for c in warmstart_chains if c}
        seq_set = {(c[k], c[k + 1]) for c in warmstart_chains for k in range(len(c) - 1)}
        for i in range(n):
            model.add_hint(first[i], 1 if i in first_set else 0)
            model.add_hint(last[i], 1 if i in last_set else 0)
        for key, var in seq.items():
            model.add_hint(var, 1 if key in seq_set else 0)

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = float(time_limit)
    solver.parameters.random_seed = seed
    _set_workers_by_intensity(solver, intensity)

    log(f"  [VSP-FEAS/{label}] Cerco soluzione con #veh ≤ {max_vehicles}, "
        f"tl={time_limit:.0f}s")
    sc = solver.solve(model)
    status = solver.status_name(sc)

    if sc not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        log(f"  [VSP-FEAS/{label}] {status}: nessuna soluzione con ≤{max_vehicles} veicoli")
        return status, None

    chains = _extract_chains(n, arcs, seq, first, solver)
    actual_nv = solver.value(nv)
    log(f"  [VSP-FEAS/{label}] {status}: trovata soluzione con {actual_nv} veicoli "
        f"(bound era ≤{max_vehicles})")
    return status, chains


def iterative_vehicle_reduction(
    chains: list[list[int]], trips: list[Trip], arcs: list[Arc],
    arc_costs: dict[tuple[int, int], int], fixed_costs: list[int],
    time_budget_sec: float,
    intensity: str = "deep", seed: int = 4242,
    locked: LockedPlan | None = None,
) -> tuple[list[list[int]], dict]:
    """Riduzione iterativa veicoli: dato N=len(chains), prova target N-1, N-2,...
    finché il solver dimostra infeasibility o si esaurisce il time budget.

    Esattamente quello che farebbe un operatore manuale: "11 va, 10 anche?
    9 anche? Se non riesco con 8, mi fermo".
    """
    t0 = time.time()
    initial = len(chains)
    if initial <= 1:
        return chains, {"initial": initial, "final": initial, "attempts": 0,
                        "infeasibleAt": None, "elapsedSec": 0}

    best = chains
    attempts = 0
    infeasible_at = None
    proven_optimal = False

    log(f"  [VSP-ITER-RED] Inizio: {initial} veicoli, budget {time_budget_sec:.0f}s")

    while True:
        elapsed = time.time() - t0
        remaining = time_budget_sec - elapsed
        if remaining < 10:
            log(f"  [VSP-ITER-RED] Budget esaurito ({elapsed:.1f}s)")
            break

        target = len(best) - 1
        if target < 1:
            break
        # Distribuisci budget: più tempo se siamo vicini al limite (target piccolo)
        attempt_budget = min(remaining, max(30.0, time_budget_sec / 3))
        attempts += 1

        status, found = solve_vsp_feasibility_with_bound(
            trips, arcs, arc_costs, fixed_costs,
            max_vehicles=target, time_limit=attempt_budget,
            warmstart_chains=best,
            intensity=intensity, seed=seed + attempts,
            label=f"target{target}",
            locked=locked,
        )
        if found is None:
            # INFEASIBLE → abbiamo dimostrato il minimo... ma SOLO se il grafo
            # degli archi è completo. Se è stato applicato il pruning anti-OOM,
            # l'INFEASIBLE è relativo al SOTTOGRAFO potato e NON dimostra
            # l'infeasibilità reale: il vero minimo potrebbe essere più basso.
            if status == "INFEASIBLE":
                infeasible_at = target
                if _LAST_ARCS_PRUNED:
                    proven_optimal = False
                    log(f"  [VSP-ITER-RED] ≤{target} infeasible sul grafo POTATO "
                        f"(pruning anti-OOM attivo): {len(best)} è best-effort, "
                        f"NON un minimo dimostrato")
                else:
                    proven_optimal = True
                    log(f"  [VSP-ITER-RED] Provato che ≤{target} è IMPOSSIBILE: "
                        f"{len(best)} è il minimo assoluto")
            else:
                log(f"  [VSP-ITER-RED] Timeout su target={target} ({status}): "
                    f"non posso scendere oltre {len(best)} entro il budget")
            break
        # Successo → accetta e continua
        best = found
        log(f"  [VSP-ITER-RED] ✔ Ridotto a {len(best)} veicoli (attempt #{attempts})")

    elapsed = time.time() - t0
    log(f"  [VSP-ITER-RED] Fine: {initial} → {len(best)} veicoli "
        f"(-{initial - len(best)}), {attempts} tentativi, {elapsed:.1f}s "
        f"{'[OTTIMO PROVATO]' if proven_optimal else '[best-effort]'}")
    return best, {
        "initial": initial,
        "final": len(best),
        "vehiclesEliminated": initial - len(best),
        "attempts": attempts,
        "infeasibleAt": infeasible_at,
        "provenOptimal": proven_optimal,
        "elapsedSec": round(elapsed, 1),
    }


def assign_vehicle_type(chain: list[int], trips: list[Trip]) -> str:
    """Il mezzo GIUSTO per la catena, non il piu' piccolo che ci sta.

    Il tipo dichiarato da ogni linea e' un tetto di sagoma, quindi il veicolo del
    blocco non puo' superare il requisito piu' PICCOLO fra le sue corse: quella
    taglia e' il mezzo giusto del blocco, e le corse di linee piu' esigenti che
    ci convivono risultano declassate di un gradino (mai due: lo impedisce
    `chain_servable_by_single_vehicle`).

    La versione precedente cercava «la taglia minima che serve tutte le corse» e
    declassava quindi a tappeto anche i blocchi monolinea, che nessuno aveva
    chiesto di declassare: un blocco di sole corse da 12m usciva su un 10m.
    """
    if not chain:
        return "12m"
    forced = {trips[i].required_vehicle for i in chain if trips[i].forced}
    if len(forced) == 1:
        return next(iter(forced))
    if len(forced) > 1:
        # Catena malformata (il guard la rifiuta e enforce_sagoma_chains la
        # spezza): finche' esiste, si prende il lucchetto piu' RESTRITTIVO,
        # cosi' l'esito resta dalla parte sicura della sagoma.
        return min(forced, key=lambda t: VEHICLE_SIZE.get(t, 3))
    target = min(VEHICLE_SIZE.get(trips[i].required_vehicle, 3) for i in chain)
    # Fra tipi di pari taglia (12m e filobus) vince quello che le corse
    # dichiarano davvero: il filobus vive solo sulle linee elettrificate e non
    # deve mai comparire come ripiego automatico di un 12m.
    dichiarati = {trips[i].required_vehicle for i in chain
                  if VEHICLE_SIZE.get(trips[i].required_vehicle, 3) == target}
    # Un solo tipo dichiarato a quella taglia: e' quello. Se invece nella catena
    # convivono tipi diversi di pari taglia (12m e filobus), si prende il tipo
    # canonico: mettere un filobus sotto una corsa di linea non elettrificata
    # sarebbe un mezzo che li' non puo' circolare.
    if len(dichiarati) == 1:
        solo = next(iter(dichiarati))
        # Solo se e' un tipo davvero modellato: `target` nasce da un
        # VEHICLE_SIZE.get(..., 3), quindi un'etichetta sconosciuta arriverebbe
        # fin qui e diventerebbe il vehicleType del blocco.
        if solo in VEHICLE_TYPES and (
                solo != "filobus"
                or all(trips[i].required_vehicle == "filobus" for i in chain)):
            return solo
    return canonical_vehicle_type(target)


def _arc_idle_min(arc: Arc) -> float:
    return max(0, arc.gap_min - max(arc.dh_min, MIN_LAYOVER))


def chain_cost_detailed(
    chain: list[int], trips: list[Trip], arcs_lookup: dict[tuple[int, int], Arc],
    rates: VehicleCostRates,
) -> VehicleShiftCost:
    """Compute full real-EUR cost with quadratic penalties for a chain."""
    if not chain:  # catena vuota = nessun veicolo = costo 0
        return VehicleShiftCost()
    vtype = assign_vehicle_type(chain, trips)
    service_km = sum(_estimate_trip_km(trips[i], rates) for i in chain)

    deadhead_km = 0.0
    deadhead_km_netto_eur = 0.0
    deadhead_min = 0.0
    idle_minutes = 0.0
    attesa_presidiata = 0.0
    depot_returns = 0
    vcsp_pen = 0.0
    costo_km_vuoto = rates.per_deadhead_km.get(vtype, 0.80)
    for k in range(len(chain) - 1):
        arc = arcs_lookup.get((chain[k], chain[k + 1]))
        if arc:
            deadhead_km += arc.dh_km
            # ogni vuoto al netto del corrispettivo della corsa che va a servire
            deadhead_km_netto_eur += arc.dh_km * max(
                0.0, costo_km_vuoto - corrispettivo_vuoti(trips[chain[k + 1]], rates))
            deadhead_min += max(0.0, float(arc.dh_min or 0))
            idle_minutes += _arc_idle_min(arc)
            if arc.depot_return:
                depot_returns += 1
            else:
                # Attesa al capolinea oltre il limite di vettura incustodita:
                # la presidia il conducente, ed e' tempo pagato.
                attesa_presidiata += max(
                    0.0, _arc_idle_min(arc) - int(rates.terminal_wait_free_min or 0))
            vcsp_pen += arc.penalty_eur

    shift_start = trips[chain[0]].departure_min
    shift_end = trips[chain[-1]].arrival_min
    nastro = shift_end - shift_start

    cost = VehicleShiftCost()
    cost.fixed_daily = rates.fixed_daily.get(vtype, 42.0)
    cost.service_km_cost = service_km * rates.per_service_km.get(vtype, 0.95)
    # Il km a vuoto e' compensato dal corrispettivo, dove la rete lo paga sui
    # vuoti: resta l'eventuale quota non coperta, piu' il TEMPO che impegna il
    # conducente. E' il tempo, non la distanza, la cosa che si spende davvero.
    cost.deadhead_km_cost = (deadhead_km_netto_eur
                             + deadhead_min * rates.driver_cost_per_min)

    idle_cost = idle_minutes * rates.idle_per_min
    long_idle = max(0, idle_minutes - rates.long_idle_threshold)
    idle_cost += long_idle * rates.long_idle_per_min
    idle_cost += attesa_presidiata * rates.driver_cost_per_min
    cost.idle_cost = idle_cost

    cost.depot_return_cost = depot_returns * rates.per_depot_return

    delta = nastro - rates.target_shift_duration
    cost.balance_penalty = delta * delta * rates.balance_quadratic_coeff

    working = sum(trips[i].duration_min for i in chain)
    gap = nastro - working
    cost.gap_penalty = max(0, gap) ** 2 * rates.gap_quadratic_coeff

    vsize = VEHICLE_SIZE.get(vtype, 3)
    ds_pen = 0.0
    req_max = vsize
    for i in chain:
        t = trips[i]
        rs = VEHICLE_SIZE.get(t.required_vehicle, 3)
        req_max = max(req_max, rs)
        if vsize < rs:
            levels = rs - vsize
            if is_peak_hour(t.departure_min):
                ds_pen += levels * t.duration_min * rates.downsize_peak_per_level_per_min
            else:
                ds_pen += levels * t.duration_min * rates.downsize_offpeak_per_level_per_min
    # Un mezzo piu' piccolo costa meno: senza correzione il declassamento si
    # ripaga da solo e il motore lo sceglie a tappeto, che e' l'opposto della
    # regola («ultima spiaggia»). Qui si restituisce il vantaggio economico del
    # mezzo ridotto, così declassare conviene solo quando toglie davvero un
    # veicolo o accorcia i vuoti — mai per il solo risparmio di classe.
    if vsize < req_max:
        req_type = canonical_vehicle_type(req_max)
        ds_pen += max(0.0, rates.fixed_daily.get(req_type, 42.0)
                      - rates.fixed_daily.get(vtype, 42.0))
        ds_pen += max(0.0, service_km * (rates.per_service_km.get(req_type, 0.95)
                                         - rates.per_service_km.get(vtype, 0.95)))
        ds_pen += max(0.0, deadhead_km * (rates.per_deadhead_km.get(req_type, 0.80)
                                          - rates.per_deadhead_km.get(vtype, 0.80)))
    cost.downsize_penalty = ds_pen
    cost.vcsp_penalty = vcsp_pen
    cost.normativa_cost = chain_normativa_cost(chain, trips, rates)

    cost.compute()
    return cost


# Cluster dei capolinea usati dall'ultimo build_compatible_arcs_fast: le
# verifiche di normativa devono vedere gli stessi «stessi punti» degli archi.
_LAST_CLUSTER_OF: dict[str, int] = {}


def internal_deadhead_km(a: Trip, b: Trip) -> float:
    """Km di vuoto fra due corse consecutive con lo stesso criterio degli archi:
    stesso stop, stesse coordinate (~100 m) o stesso cluster = 0."""
    if a.last_stop_id == b.first_stop_id:
        return 0.0
    if abs(a.last_stop_lat - b.first_stop_lat) < 0.001 and abs(a.last_stop_lon - b.first_stop_lon) < 0.001:
        return 0.0
    co = _LAST_CLUSTER_OF
    if co and a.last_stop_id in co and b.first_stop_id in co and co[a.last_stop_id] == co[b.first_stop_id]:
        return 0.0
    km, _ = estimate_deadhead(a.last_stop_lat, a.last_stop_lon, b.first_stop_lat, b.first_stop_lon, a.category)
    return km


def chain_normativa_cost(chain: list[int], trips: list[Trip], rates: VehicleCostRates) -> float:
    """Costi/penalità della normativa VSP a livello di blocco.

    - costo per cambio di linea (VINCOLO_CAMBI_LINEA);
    - costo TRIPPER per blocchi "ritaglio" (1 corsa o servizio sotto soglia);
    - penalità PROIBITIVE (10k EUR/violazione) per superamento dei cap hard
      (max cambi linea, max corse per blocco): guidano greedy e local search
      lontano dalle violazioni; il post-pass di split garantisce comunque il
      rispetto hard.
    """
    turn_cost = 0.0
    if rates.per_missed_turnaround > 0 and _TURNAROUND_NEXT:
        for k, i in enumerate(chain):
            j = _TURNAROUND_NEXT.get(i)
            if j is None:
                continue
            nxt = chain[k + 1] if k + 1 < len(chain) else None
            if nxt != j:
                turn_cost += rates.per_missed_turnaround
    if (rates.cost_per_line_change <= 0 and rates.tripper_cost <= 0
            and rates.max_line_changes < 0 and rates.max_pieces_per_block <= 0
            and not rates.forbid_line_changes and not rates.forbid_internal_deadheads):
        return turn_cost
    cost = turn_cost
    line_changes = sum(1 for k in range(len(chain) - 1)
                       if trips[chain[k]].route_id != trips[chain[k + 1]].route_id)
    if rates.cost_per_line_change > 0:
        cost += line_changes * rates.cost_per_line_change
    if rates.tripper_cost > 0:
        service_min = sum(trips[i].duration_min for i in chain)
        if len(chain) == 1 or service_min < rates.tripper_min_service_min:
            cost += rates.tripper_cost
    if rates.forbid_line_changes and line_changes > 0:
        cost += 10_000.0 * line_changes
    if rates.max_line_changes >= 0 and line_changes > rates.max_line_changes:
        cost += 10_000.0 * (line_changes - rates.max_line_changes)
    if rates.max_pieces_per_block > 0 and len(chain) > rates.max_pieces_per_block:
        cost += 10_000.0 * (len(chain) - rates.max_pieces_per_block)
    if rates.forbid_internal_deadheads:
        # VIETA_VAV_INTERNI: qualunque trasferimento a vuoto tra capolinea
        # diversi in linea è una violazione (la LS/eliminazione veicoli può
        # fondere catene senza passare dagli archi filtrati).
        for k in range(len(chain) - 1):
            a, b = trips[chain[k]], trips[chain[k + 1]]
            if internal_deadhead_km(a, b) > rates.min_deadhead_km:
                cost += 10_000.0
    return cost


def chain_cost_fast(
    chain: list[int], trips: list[Trip], arcs_lookup: dict[tuple[int, int], Arc],
    rates: VehicleCostRates,
) -> float:
    """Approssimazione veloce senza penalità quadratiche."""
    # Una catena vuota = nessun veicolo = costo 0. Senza questo, la local search
    # vedrebbe ~fixed_daily su una catena svuotata e non valorizzerebbe il
    # risparmio dell'eliminazione del veicolo (FIX-VSP-4).
    if not chain:
        return 0.0
    vtype = assign_vehicle_type(chain, trips)
    fixed = rates.fixed_daily.get(vtype, 42.0)
    service_km = sum(_estimate_trip_km(trips[i], rates) for i in chain)
    dh_km = 0.0
    idle_min = 0.0
    depot_ret = 0
    vcsp_pen = 0.0
    for k in range(len(chain) - 1):
        arc = arcs_lookup.get((chain[k], chain[k + 1]))
        if arc:
            dh_km += arc.dh_km
            idle_min += _arc_idle_min(arc)
            if arc.depot_return:
                depot_ret += 1
            vcsp_pen += arc.penalty_eur
    return (fixed
            + service_km * rates.per_service_km.get(vtype, 0.95)
            + dh_km * rates.per_deadhead_km.get(vtype, 0.80)
            + idle_min * rates.idle_per_min
            + depot_ret * rates.per_depot_return
            + vcsp_pen
            + chain_normativa_cost(chain, trips, rates))


def chain_cost_accept(
    chain: list[int], trips: list[Trip], arcs_lookup: dict[tuple[int, int], Arc],
    rates: VehicleCostRates, use_detailed: bool,
) -> float:
    """FIX-4: funzione di accettazione per la local search.

    Se use_detailed=True, include penalità quadratiche (balance/gap/downsize)
    e aggiunge ~30% tempo ma migliora direzione di ottimizzazione."""
    if use_detailed:
        return chain_cost_detailed(chain, trips, arcs_lookup, rates).total
    return chain_cost_fast(chain, trips, arcs_lookup, rates)


# ─── ADVANCED LOCAL SEARCH ──────────────────────────────────────────────

def _try_merge(chains, idx_a, idx_b, trips, arcs_lookup, rates, use_detailed):
    ca, cb = chains[idx_a], chains[idx_b]
    arc = arcs_lookup.get((ca[-1], cb[0]))
    if not arc:
        return None
    merged = ca + cb
    # La compatibilita' pairwise non e' transitiva: va verificata sulla catena
    # INTERA, altrimenti la ricerca locale ricompone blocchi che nessun mezzo
    # reale puo' coprire (due gradini di declassamento).
    if not chain_servable_by_single_vehicle(merged, trips):
        return None
    old_cost = (chain_cost_accept(ca, trips, arcs_lookup, rates, use_detailed)
                + chain_cost_accept(cb, trips, arcs_lookup, rates, use_detailed))
    new_cost = chain_cost_accept(merged, trips, arcs_lookup, rates, use_detailed)
    if new_cost < old_cost - 0.01:
        return (new_cost - old_cost, merged, idx_a, idx_b)
    return None


def _try_relocate(chains, src_idx, pos_in_src, dst_idx, trips, arcs_lookup, rates, use_detailed):
    src = chains[src_idx]
    # FIX-VSP-4: rimosso `if len(src) <= 1: return None`.
    # Permettiamo di svuotare la chain d'origine: il caller filtra
    # `chains = [c for c in chains if c]` riducendo il numero di veicoli di 1.
    if not src:
        return None
    trip_idx = src[pos_in_src]
    new_src = src[:pos_in_src] + src[pos_in_src + 1:]
    dst = chains[dst_idx]
    best = None
    for insert_pos in range(len(dst) + 1):
        new_dst = dst[:insert_pos] + [trip_idx] + dst[insert_pos:]
        ok = True
        for k in range(len(new_dst) - 1):
            if (new_dst[k], new_dst[k + 1]) not in arcs_lookup:
                ok = False
                break
        if not ok:
            continue
        for k in range(len(new_src) - 1):
            if (new_src[k], new_src[k + 1]) not in arcs_lookup:
                ok = False
                break
        if not ok:
            continue
        # new_src perde una corsa (l'intervallo di taglie puo' solo restringersi),
        # new_dst ne acquista una: e' quella da riverificare sull'intera catena.
        if not chain_servable_by_single_vehicle(new_dst, trips):
            continue
        old_cost = (chain_cost_accept(src, trips, arcs_lookup, rates, use_detailed)
                    + chain_cost_accept(dst, trips, arcs_lookup, rates, use_detailed))
        new_cost = (chain_cost_accept(new_src, trips, arcs_lookup, rates, use_detailed)
                    + chain_cost_accept(new_dst, trips, arcs_lookup, rates, use_detailed))
        delta = new_cost - old_cost
        if delta < -0.01 and (best is None or delta < best[0]):
            best = (delta, new_src, new_dst, src_idx, dst_idx)
    return best


def _try_swap(chains, idx_a, pos_a, idx_b, pos_b, trips, arcs_lookup, rates, use_detailed):
    ca, cb = list(chains[idx_a]), list(chains[idx_b])
    ca[pos_a], cb[pos_b] = cb[pos_b], ca[pos_a]
    for c in (ca, cb):
        for k in range(len(c) - 1):
            if (c[k], c[k + 1]) not in arcs_lookup:
                return None
        if not chain_servable_by_single_vehicle(c, trips):
            return None
    old_cost = (chain_cost_accept(chains[idx_a], trips, arcs_lookup, rates, use_detailed)
                + chain_cost_accept(chains[idx_b], trips, arcs_lookup, rates, use_detailed))
    new_cost = (chain_cost_accept(ca, trips, arcs_lookup, rates, use_detailed)
                + chain_cost_accept(cb, trips, arcs_lookup, rates, use_detailed))
    if new_cost < old_cost - 0.01:
        return (new_cost - old_cost, ca, cb, idx_a, idx_b)
    return None


def _try_or_opt(chains, idx, seg_start, seg_len, new_pos, trips, arcs_lookup, rates, use_detailed):
    chain = chains[idx]
    if seg_start + seg_len > len(chain):
        return None
    segment = chain[seg_start:seg_start + seg_len]
    rest = chain[:seg_start] + chain[seg_start + seg_len:]
    if new_pos > len(rest):
        return None
    new_chain = rest[:new_pos] + segment + rest[new_pos:]
    for k in range(len(new_chain) - 1):
        if (new_chain[k], new_chain[k + 1]) not in arcs_lookup:
            return None
    old_cost = chain_cost_accept(chain, trips, arcs_lookup, rates, use_detailed)
    new_cost = chain_cost_accept(new_chain, trips, arcs_lookup, rates, use_detailed)
    if new_cost < old_cost - 0.01:
        return (new_cost - old_cost, new_chain, idx)
    return None


def _try_rebalance(chains, idx_long, idx_short, trips, arcs_lookup, rates, use_detailed):
    cl, cs = chains[idx_long], chains[idx_short]
    if len(cl) <= 2:
        return None
    trip_idx = cl[-1]
    new_long = cl[:-1]
    arc = arcs_lookup.get((cs[-1], trip_idx))
    if not arc:
        return None
    new_short = cs + [trip_idx]
    for k in range(len(new_short) - 1):
        if (new_short[k], new_short[k + 1]) not in arcs_lookup:
            return None
    if not chain_servable_by_single_vehicle(new_short, trips):
        return None
    old_cost = (chain_cost_accept(cl, trips, arcs_lookup, rates, use_detailed)
                + chain_cost_accept(cs, trips, arcs_lookup, rates, use_detailed))
    new_cost = (chain_cost_accept(new_long, trips, arcs_lookup, rates, use_detailed)
                + chain_cost_accept(new_short, trips, arcs_lookup, rates, use_detailed))
    if new_cost < old_cost - 0.01:
        return (new_cost - old_cost, new_long, new_short, idx_long, idx_short)
    return None


def advanced_local_search(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], rates: VehicleCostRates,
    max_iter: int = 3000, max_time_sec: float = 15.0,
    use_detailed_cost: bool = True,
    no_improve_limit: int = 500,
    saturation_mode: bool = False,
    locked: LockedPlan | None = None,
) -> list[list[int]]:
    """Ricerca locale sulle sole catene libere: i turni bloccati (lucchetto)
    non si toccano e tornano in coda tali e quali. Il lavoro e' in
    _advanced_local_search_libere."""
    libere, bloccate = _scorpora(chains, locked)
    if not bloccate:
        libere = chains
    mosse = _advanced_local_search_libere(
        libere, trips, arcs_lookup, rates,
        max_iter=max_iter, max_time_sec=max_time_sec,
        use_detailed_cost=use_detailed_cost,
        no_improve_limit=no_improve_limit, saturation_mode=saturation_mode)
    return bloccate + mosse if bloccate else mosse


def _advanced_local_search_libere(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], rates: VehicleCostRates,
    max_iter: int = 3000, max_time_sec: float = 15.0,
    use_detailed_cost: bool = True,
    no_improve_limit: int = 500,
    saturation_mode: bool = False,
) -> list[list[int]]:
    """FIX-4: use_detailed_cost=True usa chain_cost_detailed come funzione
    di accettazione - coerente con il costo reportato al cliente.

    FIX-VSP-3: saturation_mode=True (regola#1 strict/lexicographic) disattiva
    le penalità anti-saturazione (balance/gap/downsize quadratiche) forzando
    use_detailed_cost=False. Questo permette catene lunghe e dense che
    minimizzano il numero di veicoli, anche a costo di nastri non bilanciati.
    """
    if len(chains) <= 1:
        return chains

    if saturation_mode and use_detailed_cost:
        log(f"  [LS] saturation_mode=ON → use_detailed_cost forzato a False "
            f"(anti-saturation penalties disabled)")
        use_detailed_cost = False

    t0 = time.time()
    chains = [list(c) for c in chains]
    best_total = sum(chain_cost_accept(c, trips, arcs_lookup, rates, use_detailed_cost)
                     for c in chains)
    no_improve = 0
    rng = random.Random(42)
    move_weights = [30, 25, 20, 15, 10]
    moves = ["merge", "relocate", "swap", "or_opt", "rebalance"]
    iteration = 0

    log(f"  [LS] start: {len(chains)} chains, EUR{best_total:.2f}, "
        f"detailed={use_detailed_cost}, no_improve_limit={no_improve_limit}")

    for iteration in range(max_iter):
        if time.time() - t0 > max_time_sec:
            break
        if no_improve > no_improve_limit:
            break

        move = rng.choices(moves, weights=move_weights, k=1)[0]
        result = None
        nc = len(chains)
        if nc < 2 and move in ("merge", "relocate", "swap", "rebalance"):
            no_improve += 1
            continue

        if move == "merge":
            a, b = rng.sample(range(nc), 2)
            result = _try_merge(chains, a, b, trips, arcs_lookup, rates, use_detailed_cost)
            if result:
                _, merged, ia, ib = result
                chains[ia] = merged
                chains.pop(ib)
        elif move == "relocate":
            a, b = rng.sample(range(nc), 2)
            if chains[a]:
                pos = rng.randrange(len(chains[a]))
                result = _try_relocate(chains, a, pos, b, trips, arcs_lookup, rates, use_detailed_cost)
                if result:
                    _, new_src, new_dst, ia, ib = result
                    chains[ia] = new_src
                    chains[ib] = new_dst
                    chains = [c for c in chains if c]
        elif move == "swap":
            a, b = rng.sample(range(nc), 2)
            if chains[a] and chains[b]:
                pa = rng.randrange(len(chains[a]))
                pb = rng.randrange(len(chains[b]))
                result = _try_swap(chains, a, pa, b, pb, trips, arcs_lookup, rates, use_detailed_cost)
                if result:
                    _, ca, cb, ia, ib = result
                    chains[ia] = ca
                    chains[ib] = cb
        elif move == "or_opt":
            idx = rng.randrange(nc)
            if len(chains[idx]) >= 3:
                seg_len = rng.choice([1, 2, 3])
                seg_start = rng.randrange(max(1, len(chains[idx]) - seg_len + 1))
                new_pos = rng.randrange(max(1, len(chains[idx]) - seg_len + 1))
                result = _try_or_opt(chains, idx, seg_start, seg_len, new_pos,
                                     trips, arcs_lookup, rates, use_detailed_cost)
                if result:
                    _, new_chain, ci = result
                    chains[ci] = new_chain
        elif move == "rebalance":
            lengths = [(len(c), i) for i, c in enumerate(chains)]
            lengths.sort(reverse=True)
            if len(lengths) >= 2:
                result = _try_rebalance(chains, lengths[0][1], lengths[-1][1],
                                        trips, arcs_lookup, rates, use_detailed_cost)
                if result:
                    _, new_long, new_short, il, is_ = result
                    chains[il] = new_long
                    chains[is_] = new_short

        if result:
            new_total = sum(chain_cost_accept(c, trips, arcs_lookup, rates, use_detailed_cost)
                            for c in chains)
            if new_total < best_total:
                best_total = new_total
                no_improve = 0
            else:
                no_improve += 1
        else:
            no_improve += 1

    elapsed = time.time() - t0
    log(f"  [LS] done: {iteration + 1} iter, {len(chains)} chains, "
        f"EUR{best_total:.2f}, {elapsed:.1f}s")
    return chains


# ─── POST-PASS: ELIMINAZIONE VEICOLI (regola #1 hard) ───────────────────

def vehicle_elimination_pass(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], rates: VehicleCostRates,
    max_passes: int = 5, time_budget_sec: float = 30.0,
    locked: LockedPlan | None = None,
) -> tuple[list[list[int]], dict]:
    """Eliminazione veicoli sulle sole catene libere: un turno bloccato
    (lucchetto) non e' ne' vittima ne' ricevente, e torna in coda tale e
    quale. Il lavoro e' in _vehicle_elimination_pass_libere."""
    libere, bloccate = _scorpora(chains, locked)
    if not bloccate:
        return _vehicle_elimination_pass_libere(
            chains, trips, arcs_lookup, rates,
            max_passes=max_passes, time_budget_sec=time_budget_sec)
    mosse, stats = _vehicle_elimination_pass_libere(
        libere, trips, arcs_lookup, rates,
        max_passes=max_passes, time_budget_sec=time_budget_sec)
    stats["lockedVehicles"] = len(bloccate)
    return bloccate + mosse, stats


def _vehicle_elimination_pass_libere(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], rates: VehicleCostRates,
    max_passes: int = 5, time_budget_sec: float = 30.0,
) -> tuple[list[list[int]], dict]:
    """Elimina veicoli con strategia aggressiva multi-mossa.

    Strategia per ogni passata:
      FASE A — Chain concatenation (la più potente): per ogni coppia (A, B) di
        catene, se arco (A[-1] -> B[0]) è feasible e i tipi sono compatibili,
        fonde A+B ed elimina la catena risultante più "scarica" come veicolo.
        Ordine di prova: tail-time crescente (cerca prima quelle che finiscono
        presto, perché possono essere prefissi di catene successive).
      FASE B — Block insertion: per ogni catena vittima (piccola), prova a
        inserirla come BLOCCO CONTIGUO in un'altra catena (in qualche posizione
        feasible). Più veloce e robusto della rilocazione trip-per-trip.
      FASE C — Trip-by-trip relocation: fallback. Senza più cap di dimensione
        (rimosso il vecchio limite len > 8); ordina vittime per # trip crescente
        ma considera tutte.
      FASE D — Split 2-way: se la vittima non si riassorbe intera, prova a
        spezzare i suoi trip su 2 catene riceventi (split point ottimale).

    Le fasi vengono ripetute finché si elimina almeno un veicolo per passata
    o si esaurisce il time budget.
    """
    t0 = time.time()
    chains = [list(c) for c in chains if c]
    initial_count = len(chains)
    eliminated_total = 0
    eliminated_by_phase = {"concat": 0, "mid_absorb": 0, "block": 0, "relocate": 0, "split": 0, "ruin": 0}
    passes_done = 0

    log(f"  [VEH-ELIM] Inizio: {initial_count} veicoli, budget {time_budget_sec}s")

    def chain_feasible(c: list[int]) -> bool:
        return all((c[k], c[k + 1]) in arcs_lookup for k in range(len(c) - 1))

    def try_insert_block(target: list[int], block: list[int]) -> list[int] | None:
        """Tenta di inserire `block` come segmento contiguo in `target` in qualche
        posizione preservando feasibility e compatibilità tipo.
        Ritorna la nuova catena oppure None.
        """
        if not block:
            return list(target)
        if not trips_vehicle_compatible(trips[target[0]], trips[block[0]]):
            return None
        # Verifica che il blocco stesso sia internamente feasible
        if not chain_feasible(block):
            return None
        b_first, b_last = block[0], block[-1]
        n = len(target)
        for pos in range(n + 1):
            # join sinistro
            if pos > 0 and (target[pos - 1], b_first) not in arcs_lookup:
                continue
            # join destro
            if pos < n and (b_last, target[pos]) not in arcs_lookup:
                continue
            candidate = target[:pos] + block + target[pos:]
            # La compatibilità pairwise NON è transitiva: verifica che un singolo
            # veicolo serva l'INTERA catena fusa (no sforamento downsize).
            if not chain_servable_by_single_vehicle(candidate, trips):
                continue
            return candidate
        return None

    for pass_idx in range(max_passes):
        if time.time() - t0 > time_budget_sec:
            log(f"  [VEH-ELIM] Time budget esaurito al pass {pass_idx + 1}")
            break

        eliminated_this_pass = 0

        # ─── FASE A: Chain concatenation ────────────────────────────────
        # Cerca coppie (A, B) feasible per concatenazione. Itera fino a
        # quando non trova più coppie utili in questa fase.
        while True:
            if time.time() - t0 > time_budget_sec:
                break
            best_pair: tuple[int, int] | None = None
            # Ordiniamo per "tail time" crescente per A (chi finisce presto)
            # e per "head time" crescente per B (chi parte presto)
            order_a = sorted(range(len(chains)), key=lambda i: trips[chains[i][-1]].arrival_min)
            for ai in order_a:
                a_chain = chains[ai]
                a_last = a_chain[-1]
                a_arr = trips[a_last].arrival_min
                for bi in range(len(chains)):
                    if bi == ai:
                        continue
                    b_chain = chains[bi]
                    b_first = b_chain[0]
                    if trips[b_first].departure_min <= a_arr:
                        continue
                    if not trips_vehicle_compatible(trips[a_chain[0]], trips[b_first]):
                        continue
                    if (a_last, b_first) not in arcs_lookup:
                        continue
                    # Un singolo veicolo deve servire l'intera catena fusa A+B
                    if not chain_servable_by_single_vehicle(a_chain + b_chain, trips):
                        continue
                    best_pair = (ai, bi)
                    break
                if best_pair is not None:
                    break
            if best_pair is None:
                break
            ai, bi = best_pair
            len_a, len_b = len(chains[ai]), len(chains[bi])
            merged = chains[ai] + chains[bi]
            # Sostituisci A con merged e rimuovi B
            new_chains = []
            for k, c in enumerate(chains):
                if k == ai:
                    new_chains.append(merged)
                elif k == bi:
                    continue
                else:
                    new_chains.append(c)
            chains = new_chains
            eliminated_this_pass += 1
            eliminated_total += 1
            eliminated_by_phase["concat"] += 1
            log(f"  [VEH-ELIM] pass {pass_idx + 1} CONCAT: fuse A({len_a}) "
                f"+ B -> merged len {len(merged)}, ora {len(chains)} veicoli")

        # ─── FASE A2: Mid-chain absorption (FIX-VSP-5) ─────────────────
        # Per vittime molto piccole (≤4 trip): prova a inserire OGNI trip
        # in posizione mid-chain di altre catene, accettando split del trip
        # in chain diverse. Più aggressiva di BLOCK (non richiede contiguità)
        # ma più mirata di RELOCATE (limitata alle piccole vittime).
        # Eseguita prima di BLOCK perché spesso sblocca casi che BLOCK rifiuta
        # per impossibilità di mantenere il blocco contiguo.
        order = sorted(range(len(chains)), key=lambda i: len(chains[i]))
        kept = set(range(len(chains)))
        for victim_idx in order:
            if time.time() - t0 > time_budget_sec:
                break
            if victim_idx not in kept:
                continue
            victim = chains[victim_idx]
            if not (1 <= len(victim) <= 4):
                continue
            # Prova relocazione trip-per-trip su tutte le posizioni feasible
            other = {i: list(chains[i]) for i in kept if i != victim_idx}
            relocations: list[tuple[int, list[int]]] = []
            ok_all = True
            for trip_idx in victim:
                trip = trips[trip_idx]
                placed = False
                # Preferisci catene più piene (saturazione)
                cand = sorted(other.keys(), key=lambda i: -len(other[i]))
                for tgt in cand:
                    tc = other[tgt]
                    if not trips_vehicle_compatible(trips[tc[0]], trip):
                        continue
                    # Cerca QUALSIASI posizione feasible (anche mid-chain)
                    for pos in range(len(tc) + 1):
                        if pos > 0 and (tc[pos - 1], trip_idx) not in arcs_lookup:
                            continue
                        if pos < len(tc) and (trip_idx, tc[pos]) not in arcs_lookup:
                            continue
                        nc = tc[:pos] + [trip_idx] + tc[pos:]
                        # Compatibilità veicolo sull'INTERA catena, non solo tc[0]
                        if not chain_servable_by_single_vehicle(nc, trips):
                            continue
                        other[tgt] = nc
                        relocations.append((tgt, nc))
                        placed = True
                        break
                    if placed:
                        break
                if not placed:
                    ok_all = False
                    break
            if ok_all:
                for tgt, nc in relocations:
                    chains[tgt] = nc
                kept.discard(victim_idx)
                eliminated_this_pass += 1
                eliminated_total += 1
                eliminated_by_phase["mid_absorb"] += 1
                log(f"  [VEH-ELIM] pass {pass_idx + 1} MID-ABSORB: vittima "
                    f"({len(victim)} corse) assorbita in posizioni mid-chain")
        chains = [chains[i] for i in sorted(kept)]

        # ─── FASE B: Block insertion ────────────────────────────────────
        # Ordina vittime per # trip crescente (le più scariche prime)
        order = sorted(range(len(chains)), key=lambda i: len(chains[i]))
        kept = set(range(len(chains)))
        for victim_idx in order:
            if time.time() - t0 > time_budget_sec:
                break
            if victim_idx not in kept:
                continue
            victim = chains[victim_idx]
            # Considera anche vittime di dimensione media
            if len(victim) > 12:
                continue
            inserted = False
            # Prova in altre catene, prima quelle più piene (saturazione)
            cand = sorted([i for i in kept if i != victim_idx],
                          key=lambda i: -len(chains[i]))
            for tgt in cand:
                merged = try_insert_block(chains[tgt], victim)
                if merged is not None:
                    chains[tgt] = merged
                    kept.discard(victim_idx)
                    eliminated_this_pass += 1
                    eliminated_total += 1
                    eliminated_by_phase["block"] += 1
                    log(f"  [VEH-ELIM] pass {pass_idx + 1} BLOCK: vittima "
                        f"({len(victim)} corse) inserita in catena {tgt}")
                    inserted = True
                    break
            # nessun else necessario
        chains = [chains[i] for i in sorted(kept)]

        # ─── FASE C: Trip-by-trip relocation (fallback) ─────────────────
        order = sorted(range(len(chains)), key=lambda i: len(chains[i]))
        kept = set(range(len(chains)))
        for victim_idx in order:
            if time.time() - t0 > time_budget_sec:
                break
            if victim_idx not in kept:
                continue
            victim = chains[victim_idx]
            # Rimosso il limite len>8: tentiamo anche catene grandi
            other = {i: list(chains[i]) for i in kept if i != victim_idx}
            relocations: list[tuple[int, list[int]]] = []
            ok_all = True
            for trip_idx in victim:
                trip = trips[trip_idx]
                placed = False
                cand = sorted(other.keys(), key=lambda i: -len(other[i]))
                for tgt in cand:
                    tc = other[tgt]
                    if not trips_vehicle_compatible(trips[tc[0]], trip):
                        continue
                    for pos in range(len(tc) + 1):
                        if pos > 0 and (tc[pos - 1], trip_idx) not in arcs_lookup:
                            continue
                        if pos < len(tc) and (trip_idx, tc[pos]) not in arcs_lookup:
                            continue
                        nc = tc[:pos] + [trip_idx] + tc[pos:]
                        # Compatibilità veicolo sull'INTERA catena, non solo tc[0]
                        if not chain_servable_by_single_vehicle(nc, trips):
                            continue
                        other[tgt] = nc
                        relocations.append((tgt, nc))
                        placed = True
                        break
                    if placed:
                        break
                if not placed:
                    ok_all = False
                    break
            if ok_all:
                for tgt, nc in relocations:
                    chains[tgt] = nc
                kept.discard(victim_idx)
                eliminated_this_pass += 1
                eliminated_total += 1
                eliminated_by_phase["relocate"] += 1
                log(f"  [VEH-ELIM] pass {pass_idx + 1} RELOC: vittima "
                    f"({len(victim)} corse) ridistribuita")
        chains = [chains[i] for i in sorted(kept)]

        # ─── FASE D: Split 2-way (vittima divisa su 2 catene) ───────────
        # Solo per vittime piccole (≤6) altrimenti combinatoriale esplode
        order = sorted(range(len(chains)), key=lambda i: len(chains[i]))
        kept = set(range(len(chains)))
        for victim_idx in order:
            if time.time() - t0 > time_budget_sec:
                break
            if victim_idx not in kept:
                continue
            victim = chains[victim_idx]
            if len(victim) > 6 or len(victim) < 2:
                continue
            placed = False
            # Prova ogni split point: prefix [0..k], suffix [k..]
            for k in range(1, len(victim)):
                prefix, suffix = victim[:k], victim[k:]
                if not (chain_feasible(prefix) and chain_feasible(suffix)):
                    continue
                cand = sorted([i for i in kept if i != victim_idx],
                              key=lambda i: -len(chains[i]))
                # Trova target per prefix
                for tp in cand:
                    new_p = try_insert_block(chains[tp], prefix)
                    if new_p is None:
                        continue
                    # Trova target per suffix (diverso da tp)
                    for ts in cand:
                        if ts == tp:
                            continue
                        new_s = try_insert_block(chains[ts], suffix)
                        if new_s is None:
                            continue
                        chains[tp] = new_p
                        chains[ts] = new_s
                        kept.discard(victim_idx)
                        eliminated_this_pass += 1
                        eliminated_total += 1
                        eliminated_by_phase["split"] += 1
                        log(f"  [VEH-ELIM] pass {pass_idx + 1} SPLIT: vittima "
                            f"({len(victim)} corse) divisa {len(prefix)}+{len(suffix)} "
                            f"su catene {tp},{ts}")
                        placed = True
                        break
                    if placed:
                        break
                if placed:
                    break
        chains = [chains[i] for i in sorted(kept)]

        # ─── FASE E: Ruin & Recreate (dissolve K piccole + reinsert) ────
        # Mossa "manuale": prendi le K catene più scariche, smonta tutti i loro
        # trip in una pool, e prova a reinserirli uno-a-uno (best-fit) nelle
        # catene rimanenti. Se TUTTI inseribili → -K veicoli. Altrimenti
        # rollback. Si prova K = 1, 2, 3 a cascata.
        # Più potente di RELOCATE perché smonta SIMULTANEAMENTE più vittime,
        # liberando posizioni mid-chain che prima erano occupate.
        if len(chains) >= 4 and time.time() - t0 <= time_budget_sec:
            for K in (1, 2, 3):
                if time.time() - t0 > time_budget_sec:
                    break
                if len(chains) < K + 2:
                    continue
                # Le K catene più scariche (per # trip)
                victims_idx = sorted(range(len(chains)),
                                     key=lambda i: len(chains[i]))[:K]
                victim_set = set(victims_idx)
                pool: list[int] = []
                for vi in victims_idx:
                    pool.extend(chains[vi])
                # Ordina la pool per departure_min (greedy stabile)
                pool.sort(key=lambda ti: trips[ti].departure_min)
                # Working copy delle catene riceventi
                working = {i: list(chains[i]) for i in range(len(chains))
                           if i not in victim_set}
                ok_all = True
                for trip_idx in pool:
                    trip = trips[trip_idx]
                    placed = False
                    # Best-fit: prova catene più piene prima
                    cand = sorted(working.keys(), key=lambda i: -len(working[i]))
                    for tgt in cand:
                        tc = working[tgt]
                        if not trips_vehicle_compatible(trips[tc[0]], trip):
                            continue
                        for pos in range(len(tc) + 1):
                            if pos > 0 and (tc[pos - 1], trip_idx) not in arcs_lookup:
                                continue
                            if pos < len(tc) and (trip_idx, tc[pos]) not in arcs_lookup:
                                continue
                            cand = tc[:pos] + [trip_idx] + tc[pos:]
                            if not chain_servable_by_single_vehicle(cand, trips):
                                continue
                            working[tgt] = cand
                            placed = True
                            break
                        if placed:
                            break
                    if not placed:
                        ok_all = False
                        break
                if ok_all:
                    # Successo: applica e abbandona K più alti (le catene sono
                    # cambiate, sarà il prossimo pass a riprovare)
                    chains = [working[i] for i in sorted(working.keys())]
                    eliminated_this_pass += K
                    eliminated_total += K
                    eliminated_by_phase["ruin"] += K
                    log(f"  [VEH-ELIM] pass {pass_idx + 1} RUIN&RECREATE: "
                        f"dissolte {K} catene piccole, {len(pool)} corse riassorbite")
                    break

        passes_done = pass_idx + 1
        if eliminated_this_pass == 0:
            log(f"  [VEH-ELIM] pass {pass_idx + 1}: nessun veicolo eliminabile, fine")
            # ─── DIAGNOSTICA: spiega PERCHÉ le piccole vittime sono bloccate
            small = sorted([i for i in range(len(chains)) if len(chains[i]) <= 8],
                           key=lambda i: len(chains[i]))[:3]
            for vi in small:
                victim = chains[vi]
                first_t = trips[victim[0]]
                last_t = trips[victim[-1]]
                # Quanti archi entranti ha il primo trip della vittima da catene altre
                in_arcs = sum(1 for j in range(len(chains))
                              if j != vi
                              and (chains[j][-1], victim[0]) in arcs_lookup)
                # Quanti archi uscenti dall'ultimo trip della vittima verso primi di altre
                out_arcs = sum(1 for j in range(len(chains))
                               if j != vi
                               and (victim[-1], chains[j][0]) in arcs_lookup)
                log(f"  [VEH-ELIM-DIAG] vittima {len(victim)}t "
                    f"[{first_t.departure_time}→{last_t.arrival_time}, "
                    f"start={first_t.first_stop_name[:18]}, end={last_t.last_stop_name[:18]}]: "
                    f"archi entranti={in_arcs}, uscenti={out_arcs}")
            break

    elapsed = time.time() - t0
    final_count = len(chains)
    log(f"  [VEH-ELIM] Fine: {initial_count} → {final_count} veicoli "
        f"(-{eliminated_total}), {passes_done} passate, {elapsed:.1f}s "
        f"[concat={eliminated_by_phase['concat']}, mid={eliminated_by_phase['mid_absorb']}, "
        f"block={eliminated_by_phase['block']}, reloc={eliminated_by_phase['relocate']}, "
        f"split={eliminated_by_phase['split']}, ruin={eliminated_by_phase['ruin']}]")

    return chains, {
        "initialVehicles": initial_count,
        "finalVehicles": final_count,
        "vehiclesEliminated": eliminated_total,
        "passesDone": passes_done,
        "elapsedSec": round(elapsed, 1),
        "byPhase": eliminated_by_phase,
    }


# ─── CHAIN -> VEHICLE SHIFT CONVERSION ──────────────────────────────────

def chains_to_shifts(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], rates: VehicleCostRates,
    route_names: dict[str, str] | None = None,
    locked: LockedPlan | None = None,
) -> list[VehicleShift]:
    """Convert solver chains to VehicleShift objects matching TypeScript format.

    LUCCHETTO: un turno bloccato tiene la matricola con cui l'operatore lo ha
    bloccato (la numerazione automatica la salta) ed esce con `locked=True`.
    """
    shifts: list[VehicleShift] = []
    # Numerazione separata per rete: U### = urbano, E### = extraurbano
    # (flotte distinte → codifiche distinte, richiesta operatore).
    cat_counters: dict[str, int] = {}
    matricole_prese = {v for v in locked.vehicle_ids if v} if locked else set()

    for vi, chain in enumerate(chains):
        if not chain:
            continue

        vtype = assign_vehicle_type(chain, trips)
        vsize = VEHICLE_SIZE.get(vtype, 3)

        # Le catene sono pure per categoria (vincolo in trips_vehicle_compatible);
        # la maggioranza resta come fallback difensivo su dati legacy.
        cat_count = {"urbano": 0, "extraurbano": 0}
        for idx in chain:
            cat_count[trips[idx].category] = cat_count.get(trips[idx].category, 0) + 1
        category = max(cat_count, key=cat_count.get)
        prefix = "U" if category == "urbano" else "E"
        e_bloccata = bool(locked and locked.is_locked_chain(chain))
        vid_lock = locked.vehicle_id_of(chain) if e_bloccata else None
        if vid_lock:
            vid = vid_lock
        else:
            cat_counters[category] = cat_counters.get(category, 0) + 1
            vid = f"{prefix}{str(cat_counters[category]).zfill(3)}"
            while vid in matricole_prese:
                cat_counters[category] += 1
                vid = f"{prefix}{str(cat_counters[category]).zfill(3)}"

        vs = VehicleShift(
            vehicle_id=vid,
            vehicle_type=vtype,
            category=category,
            locked=e_bloccata,
        )

        for ci, trip_idx in enumerate(chain):
            t = trips[trip_idx]

            if ci > 0:
                prev_idx = chain[ci - 1]
                arc = arcs_lookup.get((prev_idx, trip_idx))
                prev_t = trips[prev_idx]

                if arc and arc.depot_return:
                    # Rientro e nuova uscita con i tempi delle due tratte reali
                    # (archivio fuorilinea); se l'arco non le porta, metà del
                    # tempo complessivo per parte (dati legacy).
                    leg_in = int(getattr(arc, "leg_in_min", 0) or 0)
                    leg_out = int(getattr(arc, "leg_out_min", 0) or 0)
                    if leg_in <= 0 and leg_out <= 0:
                        leg_in = leg_out = max(1, arc.dh_min // 2)
                    depot_dep = prev_t.arrival_min + max(1, leg_in)
                    depot_arr = t.departure_min - max(1, leg_out)
                    vs.trips.append(VShiftTrip(
                        type="depot", trip_id="", route_id="",
                        route_name="Rientro deposito", headsign=None,
                        departure_time=min_to_time(depot_dep),
                        arrival_time=min_to_time(depot_arr),
                        departure_min=depot_dep, arrival_min=depot_arr,
                        deadhead_km=arc.dh_km, deadhead_min=arc.dh_min,
                        # UX: da dove a dove (rientro e nuova uscita dallo stesso deposito)
                        first_stop_name=prev_t.last_stop_name,
                        last_stop_name=t.first_stop_name,
                    ))
                    vs.depot_returns += 1
                    # i km del rientro/uscita contano nel vuoto del turno
                    vs.total_deadhead_min += arc.dh_min
                    vs.total_deadhead_km += arc.dh_km
                elif arc and arc.dh_km > 0.5:
                    dh_start = prev_t.arrival_min + MIN_LAYOVER
                    dh_end = min(dh_start + arc.dh_min, t.departure_min)
                    vs.trips.append(VShiftTrip(
                        type="deadhead", trip_id="", route_id="",
                        route_name=f"Vuoto ({arc.dh_km} km)",
                        headsign=None,
                        departure_time=min_to_time(dh_start),
                        arrival_time=min_to_time(dh_end),
                        departure_min=dh_start, arrival_min=dh_end,
                        deadhead_km=arc.dh_km, deadhead_min=arc.dh_min,
                        # UX: da dove a dove (capolinea arrivo → capolinea partenza)
                        first_stop_name=prev_t.last_stop_name,
                        last_stop_name=t.first_stop_name,
                    ))
                    vs.total_deadhead_min += arc.dh_min
                    vs.total_deadhead_km += arc.dh_km

            req_size = VEHICLE_SIZE.get(t.required_vehicle, 3)
            is_down = vsize < req_size
            rname = (route_names or {}).get(t.route_id, t.route_name)
            vs.trips.append(VShiftTrip(
                type="trip", trip_id=t.trip_id, route_id=t.route_id,
                route_name=rname, headsign=t.headsign,
                departure_time=t.departure_time, arrival_time=t.arrival_time,
                departure_min=t.departure_min, arrival_min=t.arrival_min,
                first_stop_name=t.first_stop_name, last_stop_name=t.last_stop_name,
                stop_count=t.stop_count, duration_min=t.duration_min,
                direction_id=t.direction_id,
                downsized=is_down,
                original_vehicle=t.required_vehicle if is_down else None,
                required_vehicle=t.required_vehicle,
                on_demand=getattr(t, "on_demand", False),
                variant_code=getattr(t, "variant_code", ""),
            ))
            if is_down:
                vs.downsized_trips += 1

            vs.total_service_min += t.duration_min
            vs.trip_count += 1

        first_trip = next((e for e in vs.trips if e.type == "trip"), None)
        last_trip = next((e for e in reversed(vs.trips) if e.type == "trip"), None)
        if first_trip and last_trip:
            vs.start_min = first_trip.departure_min
            vs.end_min = last_trip.arrival_min
            vs.first_out = first_trip.departure_min
            vs.last_in = last_trip.arrival_min
            vs.shift_duration = vs.end_min - vs.start_min

        # Coordinate del primo/ultimo capolinea (per la domiciliazione multi-deposito)
        t_first, t_last = trips[chain[0]], trips[chain[-1]]
        vs.first_stop_lat, vs.first_stop_lon = t_first.first_stop_lat, t_first.first_stop_lon
        vs.last_stop_lat, vs.last_stop_lon = t_last.last_stop_lat, t_last.last_stop_lon

        shifts.append(vs)

    shifts.sort(key=lambda s: s.first_out)
    for idx, s in enumerate(shifts):
        s.fifo_order = idx + 1

    return shifts


def enforce_normativa_split(
    chains: list[list[int]], trips: list[Trip], rates: VehicleCostRates,
    locked: LockedPlan | None = None,
) -> tuple[list[list[int]], int]:
    """Garanzia HARD dei cap di normativa (max cambi linea, max corse/blocco).

    Le penalità proibitive guidano CP-SAT/greedy/LS lontano dalle violazioni,
    ma il modello ad archi non può imporre cap per-catena: questo post-pass
    SPEZZA le catene residue nel punto di violazione (aumentando i veicoli,
    la regola vince sul risparmio).
    """
    if (rates.max_line_changes < 0 and rates.max_pieces_per_block <= 0
            and not rates.forbid_line_changes and not rates.forbid_internal_deadheads):
        return chains, 0
    # vietaCambiLinea equivale a max cambi = 0
    max_lc = 0 if rates.forbid_line_changes else rates.max_line_changes
    out: list[list[int]] = []
    splits = 0
    for chain in chains:
        if not chain:
            continue
        if locked and locked.is_locked_chain(chain):
            out.append(list(chain))      # lucchetto: deciso dall'operatore, non si spezza
            continue
        cur = [chain[0]]
        lc = 0
        for idx in chain[1:]:
            next_lc = lc + (1 if trips[cur[-1]].route_id != trips[idx].route_id else 0)
            over_pieces = rates.max_pieces_per_block > 0 and len(cur) + 1 > rates.max_pieces_per_block
            over_changes = max_lc >= 0 and next_lc > max_lc
            over_dh = False
            if rates.forbid_internal_deadheads and not (over_pieces or over_changes):
                a, b = trips[cur[-1]], trips[idx]
                over_dh = internal_deadhead_km(a, b) > rates.min_deadhead_km
            if over_pieces or over_changes or over_dh:
                out.append(cur)
                cur = [idx]
                lc = 0
                splits += 1
            else:
                cur.append(idx)
                lc = next_lc
        out.append(cur)
    return out, splits


# ═══════════════════════════════════════════════════════════════
#  MULTI-DEPOSITO — domiciliazione capacitata + fuorilinea deposito
# ═══════════════════════════════════════════════════════════════

def assign_depots_to_shifts(
    shifts: list[VehicleShift],
    depots: list[dict],
    time_limit_sec: float = 5.0,
) -> dict:
    """Domicilia ogni turno macchina in un deposito, DENTRO l'ottimizzazione.

    Modello CP-SAT di assegnazione capacitata: ogni turno sceglie esattamente un
    deposito; il n. di turni domiciliati in un deposito non supera maxVehicles
    (vincolo HARD, se indicato); obiettivo = minimizzare i km di fuorilinea
    totali di uscita (deposito → primo capolinea) + rientro (ultimo capolinea →
    deposito). I km usano la matrice fuorilinea (OSRM) quando disponibile.

    Aggiunge ai turni le tratte reali di uscita/rientro deposito (deadhead con
    depotLeg = "out"/"in") e i campi residenza. Ritorna un report:
      { perDepot: [{id,name,vehicles,cap}], totalPulloutKm, totalPullinKm,
        infeasibility: None | {required, available, deficit, note} }
    """
    valid = [d for d in depots
             if d.get("id") and d.get("lat") is not None and d.get("lon") is not None]
    if not valid or not shifts:
        return {"perDepot": [], "totalPulloutKm": 0, "totalPullinKm": 0, "infeasibility": None}

    n, m = len(shifts), len(valid)
    caps: list[int | None] = []
    type_caps: list[dict[str, int] | None] = []   # flotta per TIPOLOGIA per deposito
    for d in valid:
        mv = d.get("maxVehicles")
        fleet = d.get("fleet")
        tc: dict[str, int] | None = None
        if isinstance(fleet, dict):
            tc = {}
            for vt, num in fleet.items():
                if isinstance(num, (int, float)) and num >= 0:
                    tc[str(vt)] = int(num)
            if not tc:
                tc = None
        # cap totale: esplicito, oppure derivato dalla somma della flotta per tipo
        if isinstance(mv, (int, float)) and mv > 0:
            caps.append(int(mv))
        elif tc is not None:
            caps.append(sum(tc.values()))
        else:
            caps.append(None)
        type_caps.append(tc)

    # Costi (out_km, in_km) per coppia turno×deposito — decimi di km interi
    out_km = [[0.0] * m for _ in range(n)]
    in_km = [[0.0] * m for _ in range(n)]
    for si, s in enumerate(shifts):
        for di, d in enumerate(valid):
            ok, _ = estimate_deadhead(d["lat"], d["lon"], s.first_stop_lat, s.first_stop_lon, s.category)
            ik, _ = estimate_deadhead(s.last_stop_lat, s.last_stop_lon, d["lat"], d["lon"], s.category)
            out_km[si][di] = ok
            in_km[si][di] = ik

    def _solve(enforce_caps: bool, enforce_type_caps: bool) -> list[int] | None:
        model = cp_model.CpModel()
        x = [[model.new_bool_var(f"x_{s}_{d}") for d in range(m)] for s in range(n)]
        for s in range(n):
            model.add(sum(x[s]) == 1)
        if enforce_caps:
            for d in range(m):
                if caps[d] is not None:
                    model.add(sum(x[s][d] for s in range(n)) <= caps[d])
        if enforce_type_caps:
            # Flotta per TIPOLOGIA (disponibilità_tipologie_per_deposito):
            # se un deposito dichiara la flotta, quella È la sua dotazione:
            # tipo elencato → cap dichiarato, tipo NON elencato → 0 vetture.
            shift_idxs_by_type: dict[str, list[int]] = {}
            for s in range(n):
                shift_idxs_by_type.setdefault(shifts[s].vehicle_type, []).append(s)
            for d in range(m):
                tc = type_caps[d]
                if not tc:
                    continue
                for vt, idxs in shift_idxs_by_type.items():
                    model.add(sum(x[s][d] for s in idxs) <= tc.get(vt, 0))
        model.minimize(sum(
            x[s][d] * int(round((out_km[s][d] + in_km[s][d]) * 10))
            for s in range(n) for d in range(m)
        ))
        solver = cp_model.CpSolver()
        solver.parameters.max_time_in_seconds = float(time_limit_sec)
        st = solver.solve(model)
        if st not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            return None
        return [next(d for d in range(m) if solver.value(x[s][d])) for s in range(n)]

    has_type_caps = any(tc for tc in type_caps)
    infeasibility = None
    assignment = _solve(enforce_caps=True, enforce_type_caps=has_type_caps)
    if assignment is None and has_type_caps:
        # Flotta per tipo insufficiente: riprova con soli cap totali e riporta
        # il problema per tipologia.
        assignment = _solve(enforce_caps=True, enforce_type_caps=False)
        if assignment is not None:
            need_by_type: dict[str, int] = {}
            for s in shifts:
                need_by_type[s.vehicle_type] = need_by_type.get(s.vehicle_type, 0) + 1
            # Disponibilità per tipo: nei depositi con flotta dichiarata vale il
            # cap (0 se il tipo non è elencato); un deposito SENZA flotta è
            # illimitato per ogni tipo → nessun deficit possibile per quel tipo.
            unbounded = any(not tc for tc in type_caps)
            over_types = []
            if not unbounded:
                for vt, need in need_by_type.items():
                    avail = sum((tc or {}).get(vt, 0) for tc in type_caps)
                    if need > avail:
                        over_types.append({"vehicleType": vt, "required": need,
                                           "available": avail, "deficit": need - avail})
            infeasibility = {
                "required": n,
                "available": sum(c for c in caps if c is not None),
                "deficit": 0,
                "byType": over_types,
                "note": "Flotta per TIPOLOGIA insufficiente: assegnazione senza vincolo di tipo",
            }
    if assignment is None:
        # Cap violabili solo perché Σcap < n. turni: assegna senza cap e riporta
        # il deficit esatto (quante vetture mancano e dove).
        assignment = _solve(enforce_caps=False, enforce_type_caps=False)
        finite_total = sum(c for c in caps if c is not None)
        infeasibility = {
            "required": n,
            "available": finite_total,
            "deficit": max(0, n - finite_total),
            "note": "Capacità depositi insufficiente: assegnazione con overflow",
        }
        if assignment is None:  # difensivo: non dovrebbe accadere
            assignment = [min(range(m), key=lambda d: out_km[s][d] + in_km[s][d]) for s in range(n)]

    counts = [0] * m
    counts_by_type: list[dict[str, int]] = [defaultdict(int) for _ in range(m)]
    tot_out = 0.0
    tot_in = 0.0
    for si, di in enumerate(assignment):
        s, d = shifts[si], valid[di]
        counts[di] += 1
        counts_by_type[di][s.vehicle_type] += 1
        info = {"id": d["id"], "name": d.get("name") or "Deposito", "color": d.get("color") or "#3b82f6"}
        s.residenza_depot_id = info["id"]
        s.residenza_name = info["name"]
        s.residenza_color = info["color"]
        s.depot_out = info
        s.depot_in = info

        # Tratte reali di uscita/rientro dal deposito domiciliatario
        ok, omin = estimate_deadhead(d["lat"], d["lon"], s.first_stop_lat, s.first_stop_lon, s.category)
        ik, imin = estimate_deadhead(s.last_stop_lat, s.last_stop_lon, d["lat"], d["lon"], s.category)
        first_trip = next((e for e in s.trips if e.type == "trip"), None)
        last_trip = next((e for e in reversed(s.trips) if e.type == "trip"), None)
        if first_trip and ok >= 0.15:
            dep_min = max(0, first_trip.departure_min - omin)
            s.trips.insert(0, VShiftTrip(
                type="deadhead", trip_id="", route_id="",
                route_name=f"Uscita {info['name']} ({ok} km)", headsign=None,
                departure_time=min_to_time(dep_min), arrival_time=min_to_time(first_trip.departure_min),
                departure_min=dep_min, arrival_min=first_trip.departure_min,
                deadhead_km=ok, deadhead_min=omin, depot_leg="out",
                # UX: da dove a dove (deposito → primo capolinea)
                first_stop_name=f"Deposito {info['name']}",
                last_stop_name=first_trip.first_stop_name,
            ))
            s.total_deadhead_km += ok
            s.total_deadhead_min += omin
            tot_out += ok
        if last_trip and ik >= 0.15:
            s.trips.append(VShiftTrip(
                type="deadhead", trip_id="", route_id="",
                route_name=f"Rientro {info['name']} ({ik} km)", headsign=None,
                departure_time=min_to_time(last_trip.arrival_min), arrival_time=min_to_time(last_trip.arrival_min + imin),
                departure_min=last_trip.arrival_min, arrival_min=last_trip.arrival_min + imin,
                deadhead_km=ik, deadhead_min=imin, depot_leg="in",
                # UX: da dove a dove (ultimo capolinea → deposito)
                first_stop_name=last_trip.last_stop_name,
                last_stop_name=f"Deposito {info['name']}",
            ))
            s.total_deadhead_km += ik
            s.total_deadhead_min += imin
            tot_in += ik

    per_depot = [{"id": valid[d]["id"], "name": valid[d].get("name") or "Deposito",
                  "vehicles": counts[d], "cap": caps[d],
                  "byType": dict(counts_by_type[d]) if counts_by_type[d] else None,
                  "fleet": type_caps[d]} for d in range(m)]
    if infeasibility is not None:
        over = [{"id": p["id"], "name": p["name"], "vehicles": p["vehicles"], "cap": p["cap"],
                 "over": p["vehicles"] - p["cap"]} for p in per_depot
                if p["cap"] is not None and p["vehicles"] > p["cap"]]
        infeasibility["perDepot"] = over
    return {
        "perDepot": per_depot,
        "totalPulloutKm": round(tot_out, 1),
        "totalPullinKm": round(tot_in, 1),
        "infeasibility": infeasibility,
    }


def compute_shift_costs(
    chains: list[list[int]], trips: list[Trip],
    arcs_lookup: dict[tuple[int, int], Arc], rates: VehicleCostRates,
) -> dict:
    """Post-processing: detailed cost breakdown per shift and aggregated."""
    shift_costs: list[dict] = []
    totals = VehicleShiftCost()

    for v_idx, chain in enumerate(chains):
        if not chain:
            continue
        sc = chain_cost_detailed(chain, trips, arcs_lookup, rates)
        d = sc.to_dict()
        d["vehicleId"] = v_idx + 1
        d["vehicleType"] = assign_vehicle_type(chain, trips)
        d["numTrips"] = len(chain)
        shift_costs.append(d)
        totals.fixed_daily += sc.fixed_daily
        totals.service_km_cost += sc.service_km_cost
        totals.deadhead_km_cost += sc.deadhead_km_cost
        totals.idle_cost += sc.idle_cost
        totals.depot_return_cost += sc.depot_return_cost
        totals.balance_penalty += sc.balance_penalty
        totals.gap_penalty += sc.gap_penalty
        totals.downsize_penalty += sc.downsize_penalty
        totals.vcsp_penalty += sc.vcsp_penalty
        totals.normativa_cost += sc.normativa_cost
        totals.total += sc.total

    return {
        "perShift": shift_costs,
        "aggregated": totals.to_dict(),
        "numVehicles": len(shift_costs),
    }


# ─── MULTI-SCENARIO PORTFOLIO ───────────────────────────────────────────

def optimize_vsp_multi_scenario(
    trips: list[Trip], arcs: list[Arc], arcs_lookup: dict[tuple[int, int], Arc],
    rates: VehicleCostRates, total_time_limit: int,
    greedy_chains: list[list[int]],
    vsp_config: VSPConfig,
    new_vehicle_penalty_eur: float = 0.0,
    seed_chains: list[list[int]] | None = None,
    locked: LockedPlan | None = None,
) -> tuple[list[list[int]], dict]:
    """Esegue N scenari CP-SAT con strategie + seed + warm-start diversificati,
    applica no-good cuts per forzare diversità, e ritorna il migliore.

    FIX-1: warm-start split (prima metà diversificazione, seconda metà intensificazione)
    FIX-3: no-good cuts verso soluzioni già esplorate
    FIX-5: polish con strategia complementare al best
    VCSP: `seed_chains` e' il piano del round migliore del giro in corso — la
    partenza a caldo. Entra come PRIMO warm-start del portafoglio (li' i
    no-good cut sono ancora vuoti, quindi il suggerimento non contraddice
    nessun taglio) e, se sotto i costi di QUESTO round e' meglio del greedy,
    come baseline da battere. Resta un suggerimento: il solver puo' fare di
    meglio e spesso lo fa.
    """
    global LAST_VSP_SCENARIOS, LAST_VSP_ANALYSIS

    LAST_VSP_SCENARIOS = []
    LAST_VSP_ANALYSIS = {}

    intensity = vsp_config.intensity
    use_detailed_ls = vsp_config.ls_use_detailed_cost

    # Numero scenari
    if vsp_config.scenarios_override is not None:
        n_scenarios = max(1, int(vsp_config.scenarios_override))
    else:
        n_scenarios = {"fast": 3, "normal": 5, "deep": 8, "extreme": 12}.get(intensity, 5)

    # Limita al numero di strategie disponibili * 2 (max 2 seed per strategia)
    n_scenarios = min(n_scenarios, len(vsp_config.strategies_enabled) * 2)
    n_scenarios = max(1, n_scenarios)

    # Budget tempi
    polish_time = 0
    if vsp_config.enable_polish:
        polish_time = max(20, int(total_time_limit * vsp_config.polish_time_pct))
    scenario_budget = max(15, int((total_time_limit - polish_time) / n_scenarios))

    log(f"  [VSP-MULTI] {n_scenarios} scenari × {scenario_budget}s + polish {polish_time}s "
        f"(totale {total_time_limit}s, int={intensity})")
    log(f"  [VSP-MULTI] Config: {vsp_config.summary()}")

    # ── REGOLA #1: calcolo bonus priorità min veicoli ──────────────
    # Il bonus viene sommato al fixed_cost di ogni potenziale "primo trip"
    # di una catena. Più alto è, più il solver risparmierà veicoli.
    #   off            -> 0 (nessun bonus extra)
    #   soft           -> bonus pari a 1x il fixed_daily medio (~42 EUR)
    #   strict         -> bonus pari a 5x il fixed_daily medio (~210 EUR)
    #   lexicographic  -> bonus = upper-bound del costo TOTALE di tutti gli
    #                     archi possibili. Garantisce che ridurre di 1 il
    #                     numero di veicoli batta SEMPRE qualunque aumento
    #                     di costo variabile (ordine lessicografico vero).
    avg_fixed = sum(rates.fixed_daily.values()) / max(1, len(rates.fixed_daily))
    prio = vsp_config.min_vehicles_priority
    if prio == "off":
        veh_prio_bonus = 0
    elif prio == "strict":
        veh_prio_bonus = int(avg_fixed * 5.0 * COST_SCALE)
    elif prio == "lexicographic":
        # Upper bound (in COST_SCALE units): max costo arco × num archi × safety
        max_arc_cost = 0
        # Pre-calcolo costo balanced per stimare ub
        tmp_costs = precompute_arc_costs(arcs, trips, rates,
                                         strategy=VSP_STRATEGIES["balanced"],
                                         amplifier=vsp_config.strategy_amplifier)
        if tmp_costs:
            max_arc_cost = max(tmp_costs.values())
        # Bound = (max costo arco × num archi possibili) + max fixed × n trips, ×2 safety
        ub_var = max_arc_cost * max(1, len(arcs))
        ub_fix = int(max(rates.fixed_daily.values()) * COST_SCALE) * len(trips)
        veh_prio_bonus = (ub_var + ub_fix) * 2 + 1
        log(f"  [VSP-MULTI] LEXICOGRAPHIC: vehicle_priority_bonus={veh_prio_bonus} "
            f"(garantisce min veicoli prima del costo)")
    else:  # soft
        veh_prio_bonus = int(avg_fixed * 1.0 * COST_SCALE)
    log(f"  [VSP-MULTI] Priorità min-veicoli: {prio} → bonus={veh_prio_bonus} "
        f"(scaled, ~EUR {veh_prio_bonus / COST_SCALE:.0f})")

    # Scelta strategie: prima 'balanced' poi rotazione.
    # Se prefer_monolinea: 'monolinea' diventa prima e duplicata per più seed.
    available = list(vsp_config.strategies_enabled)
    if vsp_config.prefer_monolinea:
        if "monolinea" not in available:
            available = ["monolinea"] + available
        else:
            available = ["monolinea"] + [s for s in available if s != "monolinea"]
        log(f"  [VSP-MULTI] prefer_monolinea ON → strategia monolinea prioritaria")
    elif "balanced" in available:
        available = ["balanced"] + [s for s in available if s != "balanced"]
    chosen = [available[i % len(available)] for i in range(n_scenarios)]

    # FIX-1: genera warm-start diversificati per i primi scenari
    n_diverse_ws = max(1, int(n_scenarios * vsp_config.warmstart_split))
    log(f"  [VSP-MULTI] warm-start: primi {n_diverse_ws} scenari con greedy diversificati, "
        f"poi {n_scenarios - n_diverse_ws} con hint dal best")
    diverse_ws = generate_diverse_warmstarts(
        trips, arcs, arcs_lookup, rates,
        n_variants=max(vsp_config.greedy_perturbations, n_diverse_ws),
        new_vehicle_penalty_eur=new_vehicle_penalty_eur,
        locked=locked,
    )
    if not diverse_ws:
        diverse_ws = [greedy_chains]
    if seed_chains:
        diverse_ws = [seed_chains] + diverse_ws
    # Semi coerenti con la sagoma: il modello ora la impone, e un seme con una
    # catena a scala sarebbe un suggerimento impossibile da seguire (il solver
    # perde tempo a ripararlo invece di partire da una soluzione valida).
    diverse_ws = [enforce_sagoma_chains(ws, trips, locked=locked)[0] for ws in diverse_ws]

    # FIX-3: accumula set di archi delle soluzioni già esplorate per no-good cuts
    forbidden_arc_sets: list[set[tuple[int, int]]] = []

    best_chains: list[list[int]] = greedy_chains
    best_cost = sum(chain_cost_fast(c, trips, arcs_lookup, rates) for c in greedy_chains)
    best_label = "greedy"
    best_detailed_cost = sum(chain_cost_accept(c, trips, arcs_lookup, rates, use_detailed_ls)
                             for c in greedy_chains)
    if seed_chains:
        seme_cost = sum(chain_cost_fast(c, trips, arcs_lookup, rates) for c in seed_chains)
        seme_detailed = sum(chain_cost_accept(c, trips, arcs_lookup, rates, use_detailed_ls)
                            for c in seed_chains)
        log(f"  [VSP-MULTI] partenza a caldo: {len(seed_chains)} blocchi, "
            f"EUR{seme_cost:.2f} contro EUR{best_cost:.2f} del greedy "
            f"({len(greedy_chains)} blocchi)")
        if seme_detailed < best_detailed_cost:
            best_chains, best_cost, best_detailed_cost = seed_chains, seme_cost, seme_detailed
            best_label = "seme"

    for sc_idx, strat_key in enumerate(chosen):
        strat = VSP_STRATEGIES[strat_key]
        seed = 42 + sc_idx * 101

        # Pre-calcola costi per QUESTA strategia (con amplifier utente)
        # Se prefer_monolinea, amplifico ulteriormente di 1.5×
        eff_amp = vsp_config.strategy_amplifier
        if vsp_config.prefer_monolinea and strat_key in ("monolinea", "balanced"):
            eff_amp = eff_amp * 1.5
        arc_costs_s = precompute_arc_costs(arcs, trips, rates, strategy=strat,
                                           amplifier=eff_amp)
        fixed_costs_s = precompute_fixed_costs(trips, rates, strategy=strat,
                                               amplifier=eff_amp)

        # FIX-1: scegli warm-start
        if sc_idx < n_diverse_ws:
            ws = diverse_ws[sc_idx % len(diverse_ws)]
            ws_type = f"diverse#{sc_idx % len(diverse_ws)}"
        else:
            ws = best_chains
            ws_type = f"best_so_far({best_label})"

        # FIX-3: no-good cuts (solo se abilitati E abbiamo già soluzioni)
        nogood = forbidden_arc_sets if (vsp_config.enable_no_good_cuts and forbidden_arc_sets) else None

        progress_pct = 30 + int(40 * sc_idx / max(1, n_scenarios))
        report_progress("VSP", progress_pct,
                        f"Scenario {sc_idx + 1}/{n_scenarios}: {strat['label']} ({ws_type})")

        # FIX-VSP-2: dispatch a 2-fasi lessicografico vero quando richiesto
        if prio == "lexicographic":
            status, chains, metrics = solve_vsp_lexicographic(
                trips, arcs, arc_costs_s, fixed_costs_s, rates, "ALL",
                time_limit=scenario_budget,
                warmstart_chains=ws,
                intensity=intensity, seed=seed, label=strat_key,
                forbidden_arc_sets=nogood,
                min_arc_diff_pct=vsp_config.min_arc_diff_pct,
                min_arc_diff_abs=vsp_config.min_arc_diff_abs,
                locked=locked,
            )
        else:
            status, chains, metrics = solve_vsp_cost_based(
                trips, arcs, arc_costs_s, fixed_costs_s, rates, "ALL",
                time_limit=scenario_budget,
                warmstart_chains=ws,
                intensity=intensity, seed=seed, label=strat_key,
                forbidden_arc_sets=nogood,
                min_arc_diff_pct=vsp_config.min_arc_diff_pct,
                min_arc_diff_abs=vsp_config.min_arc_diff_abs,
                vehicle_priority_bonus=veh_prio_bonus,
                locked=locked,
            )
        if not chains:
            log(f"    Scenario {sc_idx + 1} ({strat_key}) → no solution")
            continue

        # Valutazione con funzione di accettazione (detailed se abilitato)
        cost_fast = sum(chain_cost_fast(c, trips, arcs_lookup, rates) for c in chains)
        cost_accept = sum(chain_cost_accept(c, trips, arcs_lookup, rates, use_detailed_ls)
                          for c in chains)

        improvement = best_detailed_cost - cost_accept
        is_best = cost_accept < best_detailed_cost

        LAST_VSP_SCENARIOS.append({
            "index": sc_idx + 1,
            "strategy": strat_key,
            "strategyLabel": strat["label"],
            "strategyDesc": strat["desc"],
            "seed": seed,
            "warmStartType": ws_type,
            "noGoodCutsApplied": len(nogood) if nogood else 0,
            "vehicles": len(chains),
            "costEur": round(cost_fast, 2),
            "costDetailedEur": round(cost_accept, 2),
            "improvementEur": round(improvement, 2),
            "isBest": is_best,
            "status": status,
            "solveTimeSec": metrics.get("solveTimeSec", 0),
        })

        log(f"    Scenario {sc_idx + 1} ({strat_key}, ws={ws_type}): "
            f"{len(chains)} veh, fast=EUR{cost_fast:.2f}, detailed=EUR{cost_accept:.2f} "
            f"({'+' if improvement > 0 else ''}{improvement:.2f}) "
            f"{'★ NEW BEST' if is_best else ''}")

        # Aggiungi la soluzione corrente al set di "già esplorate"
        forbidden_arc_sets.append(chains_to_arc_set(chains))

        if is_best:
            best_chains = chains
            best_cost = cost_fast
            best_detailed_cost = cost_accept
            best_label = strat_key

    # FIX-5: POLISH con strategia COMPLEMENTARE al best
    polish_improvement = 0.0
    if vsp_config.enable_polish and polish_time > 0:
        if vsp_config.polish_strategy == "auto":
            polish_key = POLISH_COMPLEMENT.get(best_label, "balanced")
        else:
            polish_key = vsp_config.polish_strategy
            if polish_key not in VSP_STRATEGIES:
                polish_key = "balanced"
        polish_strat = VSP_STRATEGIES[polish_key]
        log(f"  [VSP-MULTI] Polish: best={best_label} -> complement={polish_key}")
        report_progress("VSP", 72, f"Polish ({polish_strat['label']}): rifinitura...")

        arc_costs_p = precompute_arc_costs(arcs, trips, rates, strategy=polish_strat,
                                           amplifier=vsp_config.strategy_amplifier)
        fixed_costs_p = precompute_fixed_costs(trips, rates, strategy=polish_strat,
                                               amplifier=vsp_config.strategy_amplifier)
        # FIX-VSP-2: anche il polish in modalità lessicografica
        if prio == "lexicographic":
            p_status, p_chains, p_metrics = solve_vsp_lexicographic(
                trips, arcs, arc_costs_p, fixed_costs_p, rates, "ALL",
                time_limit=polish_time, warmstart_chains=best_chains,
                intensity=intensity, seed=99991, label=f"polish-{polish_key}",
                forbidden_arc_sets=None,
                locked=locked,
            )
        else:
            p_status, p_chains, p_metrics = solve_vsp_cost_based(
                trips, arcs, arc_costs_p, fixed_costs_p, rates, "ALL",
                time_limit=polish_time, warmstart_chains=best_chains,
                intensity=intensity, seed=99991, label=f"polish-{polish_key}",
                # Polish NON usa no-good cuts: deve poter raffinare il best
                forbidden_arc_sets=None,
                vehicle_priority_bonus=veh_prio_bonus,
                locked=locked,
            )
        if p_chains:
            polish_cost = sum(chain_cost_accept(c, trips, arcs_lookup, rates, use_detailed_ls)
                              for c in p_chains)
            polish_improvement = best_detailed_cost - polish_cost
            if polish_cost < best_detailed_cost:
                log(f"    Polish migliora: EUR{best_detailed_cost:.2f} → EUR{polish_cost:.2f}")
                best_chains = p_chains
                best_detailed_cost = polish_cost
                best_label = f"polish-{polish_key}"
            LAST_VSP_SCENARIOS.append({
                "index": len(LAST_VSP_SCENARIOS) + 1,
                "strategy": f"polish-{polish_key}",
                "strategyLabel": f"Polish ({polish_strat['label']})",
                "strategyDesc": f"Rifinitura complementare a {best_label}",
                "seed": 99991,
                "warmStartType": f"best({best_label})",
                "noGoodCutsApplied": 0,
                "vehicles": len(p_chains),
                "costEur": round(polish_cost, 2),
                "costDetailedEur": round(polish_cost, 2),
                "improvementEur": round(polish_improvement, 2),
                "isBest": best_label.startswith("polish"),
                "isPolish": True,
                "status": p_status,
                "solveTimeSec": p_metrics.get("solveTimeSec", 0),
            })

    costs_only = [s["costDetailedEur"] for s in LAST_VSP_SCENARIOS if s.get("costDetailedEur", 0) > 0]
    spread = (max(costs_only) - min(costs_only)) if costs_only else 0
    spread_pct = (spread / min(costs_only) * 100) if costs_only and min(costs_only) > 0 else 0

    LAST_VSP_ANALYSIS = {
        "scenariosRun": len([s for s in LAST_VSP_SCENARIOS if not s.get("isPolish")]),
        "totalScenarios": len(LAST_VSP_SCENARIOS),
        "strategiesUsed": sorted(set(s["strategy"] for s in LAST_VSP_SCENARIOS)),
        "bestStrategy": best_label,
        "bestStrategyLabel": VSP_STRATEGIES.get(best_label.replace("polish-", ""),
                                                 {}).get("label", best_label),
        "costSpreadEur": round(spread, 2),
        "costSpreadPct": round(spread_pct, 2),
        "polishImprovementEur": round(polish_improvement, 2) if polish_improvement > 0 else 0,
        "intensity": intensity,
        "totalTimeBudgetSec": total_time_limit,
        "nogoodCutsEnabled": vsp_config.enable_no_good_cuts,
        "warmstartDiversePhase": n_diverse_ws,
        # Chi ha vinto il portafoglio: se resta "seme" nessuno scenario ha
        # battuto il piano ereditato dal round migliore, e il round non ha
        # aggiunto niente se non stabilita'.
        "bestWarmStartLabel": best_label,
        "seedChainsGiven": len(seed_chains) if seed_chains else 0,
        "lsDetailedCost": use_detailed_ls,
        "minVehiclesPriority": vsp_config.min_vehicles_priority,
        "vehiclePriorityBonusEur": round(veh_prio_bonus / COST_SCALE, 2),
    }
    return best_chains, LAST_VSP_ANALYSIS


# ─── MAIN ───────────────────────────────────────────────────────────────

def run(data: dict) -> dict:
    """Esegue il VSP su un input già parsato e RITORNA l'output (dict).

    Entrypoint riusabile dall'orchestratore VCSP (vcsp_orchestrator.py), che
    chiama run() più volte nello stesso processo con penalità d'arco diverse.
    main() resta il wrapper stdin→stdout.
    """
    t_start = time.time()
    config = data.get("config", {})
    forced = config.get("forced", False)

    # Parse cost rates from operator config
    vehicle_costs_cfg = config.get("vehicleCosts", {})
    rates = VehicleCostRates.from_config(vehicle_costs_cfg)

    # Sagoma: fasce di punta (il festivo ne ha una sola, pomeridiana) e tetti
    # di declassamento. Vanno impostate PRIMA di calcolare i costi d'arco,
    # perche' la penalita' di declassamento le legge.
    sagoma_cfg = config.get("sagoma", {}) or {}
    _fasce = sagoma_cfg.get("fascePunta") or sagoma_cfg.get("peakWindows")
    # Sempre, anche quando manca: l'orchestratore VCSP chiama run() piu' volte
    # nello stesso processo e le fasce del giro precedente resterebbero appese.
    set_peak_windows(_fasce)
    if _fasce:
        log(f"  [VSP-SAGOMA] fasce di punta: {get_peak_windows()}")

    # FIX-7: parametri utente avanzati
    vsp_config = VSPConfig.from_config(config)

    # Override costi dalla UI (vspAdvanced.costRatesOverride) — se presenti
    # vincono sui vehicleCosts globali. Permette all'utente di "fissare" i
    # parametri dei costi senza toccare la config operatore globale.
    if vsp_config.cost_rates_override:
        rates = VehicleCostRates.from_config({**vehicle_costs_cfg,
                                              **vsp_config.cost_rates_override})
        log(f"  [VSP] Cost rates override applicato: "
            f"{list(vsp_config.cost_rates_override.keys())}")

    # ── NORMATIVA VSP: cambi linea, tripper, sosta capolinea,
    # max pezzi, vieta vuoti interni. config.normativa (tutte opzionali).
    normativa_active = rates.apply_normativa(config.get("normativa"))
    if normativa_active:
        log(f"  [VSP-NORMATIVA] regole attive: {', '.join(normativa_active)}")

    # FIX-VSP-1/3/6/8 (wiring): coordinazione strict/lexicographic.
    # Se l'utente ha scelto strict o lexicographic come priorità min-veicoli,
    # attiviamo automaticamente:
    #   - finestra arc-creation più larga (max_idle_for_arc_min ≥ 600 min)
    #     se non già impostata dall'utente
    #   - saturation_mode in local search (no anti-saturation penalties)
    #   - new_vehicle_penalty_eur in greedy (~3× fixed_daily medio)
    if vsp_config.max_idle_for_arc_min is not None:
        rates.max_idle_for_arc_min = vsp_config.max_idle_for_arc_min
    elif vsp_config.min_vehicles_priority in ("strict", "lexicographic"):
        if rates.max_idle_for_arc_min < 600:
            log(f"  [VSP] min_vehicles_priority={vsp_config.min_vehicles_priority} "
                f"→ auto-raise max_idle_for_arc_min "
                f"{rates.max_idle_for_arc_min}→600 min")
            rates.max_idle_for_arc_min = 600

    saturation_mode = vsp_config.min_vehicles_priority in ("strict", "lexicographic")
    avg_fixed_eur = sum(rates.fixed_daily.values()) / max(1, len(rates.fixed_daily))
    new_vehicle_penalty_eur = avg_fixed_eur * 3.0 if saturation_mode else 0.0
    if saturation_mode:
        log(f"  [VSP] saturation_mode=ON (priority={vsp_config.min_vehicles_priority}) "
            f"new_vehicle_penalty=EUR{new_vehicle_penalty_eur:.2f}")

    intensity = vsp_config.intensity

    # Tempi totali
    if vsp_config.total_time_override_sec is not None:
        time_limit = int(vsp_config.total_time_override_sec)
    else:
        time_limit = {"fast": 60, "normal": 180, "deep": 420, "extreme": 900}.get(intensity, 180)

    # Local search budget
    if vsp_config.ls_time_override_sec is not None:
        ls_time = float(vsp_config.ls_time_override_sec)
    else:
        ls_time = {"fast": 8.0, "normal": 25.0, "deep": 60.0, "extreme": 120.0}.get(intensity, 25.0)
    if vsp_config.ls_iter_override is not None:
        ls_iter = int(vsp_config.ls_iter_override)
    else:
        ls_iter = {"fast": 1500, "normal": 5000, "deep": 12000, "extreme": 25000}.get(intensity, 5000)

    route_names: dict[str, str] = {}
    for rd in data.get("routeDetails", []):
        route_names[rd["routeId"]] = rd.get("routeName", rd["routeId"])

    trips_data = data.get("trips", [])
    if not trips_data:
        log("No trips provided")
        return {"vehicleShifts": [], "metrics": _empty_metrics(),
                "costBreakdown": {"perShift": [], "aggregated": {}, "numVehicles": 0}}

    # una corsa senza le coordinate dei capolinea va al centro delle altre
    ripiego = centro_delle_corse(trips_data)
    trips: list[Trip] = [trip_from_dict(td, i, ripiego) for i, td in enumerate(trips_data)]
    trips.sort(key=lambda t: (t.departure_min, t.arrival_min))
    for i, t in enumerate(trips):
        t.idx = i
    n = len(trips)

    log(f"=== CP-SAT Vehicle Scheduler v3 (diversity-aware) ===")
    log(f"  Trips: {n}, intensity: {intensity}, forced: {forced}")
    log(f"  {vsp_config.summary()}")
    report_progress("VSP", 5, f"Loaded {n} trips")

    # USER-CLUSTERS da Planning Studio (data.psClusters):
    # formato atteso: [{"stopIds": ["s1","s2",...]}, ...]
    # Costruiamo dict stop_id -> cluster_id (int >= 1_000_000 per non
    # collidere con i cluster geografici generati internamente).
    user_clusters: dict[str, int] = {}
    ps_clusters_raw = data.get("psClusters") or []
    if isinstance(ps_clusters_raw, list):
        next_id = 1_000_000
        for grp in ps_clusters_raw:
            stops = grp.get("stopIds") if isinstance(grp, dict) else None
            if not stops or not isinstance(stops, list):
                continue
            cid = next_id
            next_id += 1
            for sid in stops:
                if isinstance(sid, str) and sid:
                    user_clusters[sid] = cid
        if user_clusters:
            log(f"  [VSP-USER-CLUSTER] ricevuti {len(ps_clusters_raw)} cluster "
                f"PS, {len(user_clusters)} fermate mappate")

    # Matrice fuorilinea (km stradali reali, es. OSRM) — installata PRIMA della
    # costruzione degli archi così ogni deadhead capolinea↔capolinea la usa.
    dh_pairs = set_deadhead_matrix(data.get("deadheadKm"))
    if dh_pairs:
        log(f"  [VSP-DH-MATRIX] {dh_pairs} coppie fuorilinea stradali ricevute")
    dh_min_pairs = set_deadhead_min_matrix(data.get("deadheadMin"))
    if dh_min_pairs:
        log(f"  [VSP-DH-MATRIX] {dh_min_pairs} coppie con TEMPO dall'archivio fuorilinea (custom_min o travel_min: "
            f"usato così com'è, senza stima km/velocità né buffer)")
    # Archivio «Archi fuorilinea» del progetto: le coppie capolinea↔capolinea
    # assenti arrivano vietate (km sopra il massimo), le tratte deposito fuori
    # archivio restano stimate ma vengono contate.
    dh_archive = data.get("deadheadArchive") if isinstance(data.get("deadheadArchive"), dict) else None
    if dh_archive:
        log(f"  [VSP-DH-ARCHIVE] archivio {dh_archive.get('scope')}: {dh_archive.get('arcs')} archi, "
            f"{dh_archive.get('ttAllowed')} coppie capolinea ammesse, {dh_archive.get('ttForbidden')} vietate, "
            f"{dh_archive.get('depotLegsOutsideArchive')} tratte deposito fuori archivio (stimate), "
            f"tempi dell'archivio su {dh_archive.get('timesApplied', 0)} coppie "
            f"({dh_archive.get('customTimes', 0)} archi con tempo curato a mano)")
        for miss in (dh_archive.get("depotLegsMissing") or [])[:20]:
            log(f"  [VSP-DH-ARCHIVE] tratta deposito SENZA arco (stimata): {miss}")

    # Depositi selezionati (multi-deposito): domiciliazione + cap per deposito
    depots_data = [d for d in (data.get("depots") or [])
                   if isinstance(d, dict) and d.get("id")]
    if depots_data:
        log(f"  [VSP-DEPOTS] {len(depots_data)} depositi: "
            + ", ".join(f"{d.get('name', d['id'])}"
                        f"(cap={d.get('maxVehicles', '∞')})" for d in depots_data))

    # ── DELAY-ROBUST (Fase 2): buffer δ per corsa dai dati di puntualità reali ──
    # config.robustness = { level: "off"|"media"|"alta",
    #                       delayByHour: { "0".."23": min di ritardo atteso per
    #                                       ORA di corsa in quella fascia } }
    # δ_i = fattore(level) × delayByHour[ora_arrivo_i] × durata_i/60, cap 15 min.
    robustness_cfg = config.get("robustness") or {}
    delay_buffers, robust_level, robust_factor, robust_from_siri, profilo_reale = buffer_ritardi(trips, robustness_cfg)
    if delay_buffers or robust_from_siri:
        avg_buf = sum(delay_buffers.values()) / max(1, len(delay_buffers))
        log(f"  [VSP-ROBUST] robustezza={robust_level} (×{robust_factor}): "
            f"buffer su {len(delay_buffers)}/{n} corse, media {avg_buf:.1f} min"
            + (f" · ritardo SIRI per {robust_from_siri} corse" if robust_from_siri else "")
            + (" · profilo ritardi REALE" if profilo_reale else " · profilo di default"))

    # Build arcs
    report_progress("VSP", 10, "Building compatibility arcs...")
    _VIA_DEPOT_ARCS["count"] = 0
    _VIA_DEPOT_ARCS["forbiddenDirect"] = 0
    _VIA_DEPOT_ARCS["chosenOverDirect"] = 0
    lock_pairs = locked_pairs_from_input(data.get("lockedChains"), trips)
    sosta_by_stop, sosta_default = parse_sosta_minima(config.get("sostaMinima"))
    if sosta_by_stop or sosta_default is not None:
        log(f"  [VSP-SOSTA] sosta minima su {len(sosta_by_stop)} capolinea"
            + (f", {sosta_default}′ per gli altri" if sosta_default is not None else ""))
    arcs = build_compatible_arcs_fast(trips, rates, user_clusters=user_clusters or None,
                                      delay_buffers=delay_buffers or None,
                                      depots=depots_data or None,
                                      keep_pairs=lock_pairs or None,
                                      min_layover_by_stop=sosta_by_stop or None,
                                      min_layover_default=sosta_default)
    if _LAST_LAYOVER_DROPPED:
        log(f"  [VSP-SOSTA] {_LAST_LAYOVER_DROPPED} concatenamenti scartati per la sosta minima al capolinea")
    if _VIA_DEPOT_ARCS["forbiddenDirect"]:
        log(f"  [VSP-DH-ARCHIVE] {_VIA_DEPOT_ARCS['forbiddenDirect']} coppie con riposizionamento diretto vietato, "
            f"{_VIA_DEPOT_ARCS['count']} instradate via deposito")
    if _VIA_DEPOT_ARCS["chosenOverDirect"]:
        log(f"  [VSP-DEPOSITO] {_VIA_DEPOT_ARCS['chosenOverDirect']} soste oltre "
            f"{rates.depot_alternative_min_gap}' in cui il rientro in deposito costa meno "
            f"che tenere il bus fermo al capolinea")
    arcs_lookup: dict[tuple[int, int], Arc] = {(a.i, a.j): a for a in arcs}

    # ── IL LUCCHETTO: turni decisi dall'operatore, vincolo duro ──
    # Se un turno bloccato non sta in questo modello l'errore e' parlante e
    # torna com'e' al frontend (422), senza aggiustare nulla in silenzio.
    try:
        locked = locked_plan_from_input(data.get("lockedChains"), trips, arcs_lookup)
    except LockedChainError as e:
        log(f"  [VSP-LOCK] {e}")
        return {"error": str(e), "errorKind": "lockedChains", "vehicleShifts": [],
                "metrics": {**_empty_metrics(), "status": "LOCKED_CHAINS_INFEASIBLE"},
                "costBreakdown": {"perShift": [], "aggregated": {}, "numVehicles": 0}}
    if locked:
        log(f"  [VSP-LOCK] {len(locked.chains)} turni bloccati ({len(locked.trips)} corse, "
            f"{len(locked.arcs)} agganci) entrano come vincoli duri: "
            + ", ".join(v or "#" for v in locked.vehicle_ids))

    # ── REGOLA DEL GIRO: capolinea del centro = nodi di interscambio PS ──
    center_stops: list[str] = []
    if isinstance(ps_clusters_raw, list):
        kinds_present = any(isinstance(g, dict) and g.get("kind") for g in ps_clusters_raw)
        for grp in ps_clusters_raw:
            if not isinstance(grp, dict):
                continue
            if kinds_present and str(grp.get("kind") or "") != "interchange":
                continue
            center_stops.extend(str(x) for x in (grp.get("stopIds") or []) if x)
    set_center_stops(center_stops)
    _TURNAROUND_NEXT.clear()
    _TURNAROUND_NEXT.update(compute_natural_turnarounds(trips, arcs_lookup, int(rates.turnaround_max_gap)))
    if _TURNAROUND_NEXT:
        log(f"  [VSP-GIRO] {len(_TURNAROUND_NEXT)} corse con ritorno naturale dal capolinea periferico "
            f"(su {_TURNAROUND_STATS['peripheralArrivals']} arrivi periferici, {len(center_stops)} fermate del centro): "
            f"saltarlo costa {rates.per_missed_turnaround:.0f} EUR")

    # ── VCSP: penalità d'arco dal feedback CSP (costi-ombra) ──
    # Formato input: data.arcPenalties = { "tripIdA|tripIdB": eur }. Applicate
    # come costo aggiuntivo sull'arco: il solver evita di ri-formare i pairing
    # che al round precedente hanno prodotto blocchi mal tagliabili in turni
    # guida legali.
    arc_pen_raw = data.get("arcPenalties") or {}
    arc_pen_applied = 0
    if isinstance(arc_pen_raw, dict) and arc_pen_raw:
        MAX_ARC_PENALTY_EUR = 500.0
        for a in arcs:
            key = trips[a.i].trip_id + "|" + trips[a.j].trip_id
            p = arc_pen_raw.get(key)
            if p is not None:
                try:
                    a.penalty_eur = min(MAX_ARC_PENALTY_EUR, max(0.0, float(p)))
                    if a.penalty_eur > 0:
                        arc_pen_applied += 1
                except (TypeError, ValueError):
                    pass
        if arc_pen_applied:
            log(f"  [VCSP] {arc_pen_applied} penalità d'arco applicate "
                f"(su {len(arc_pen_raw)} ricevute)")
    log(f"  Arcs: {len(arcs)}")
    report_progress("VSP", 15, f"Built {len(arcs)} arcs")

    # Greedy warmstart (solo baseline - le varianti diversificate sono generate dopo)
    report_progress("VSP", 20, "Greedy warmstart...")
    greedy_chains = greedy_warmstart(
        trips, arcs, arcs_lookup, rates,
        new_vehicle_penalty_eur=new_vehicle_penalty_eur,
        locked=locked,
    )
    greedy_cost_total = sum(chain_cost_fast(c, trips, arcs_lookup, rates) for c in greedy_chains)
    log(f"  Greedy baseline: {len(greedy_chains)} vehicles, EUR{greedy_cost_total:.2f}")
    report_progress("VSP", 25, f"Greedy: {len(greedy_chains)} vehicles")

    # ── VCSP: partenza a caldo dal round migliore ──
    # Formato input: data.warmStartChains = [[tripIdA, tripIdB, ...], ...],
    # cioe' i blocchi del piano migliore trovato finora nel giro. Senza questo
    # canale ogni round del VCSP era un solve da capo: il greedy rifaceva una
    # baseline nuova e il risultato dipendeva da dove le penalita' d'arco la
    # spingevano, con round che oscillavano invece di migliorare (giro BA: 25,
    # 25, 27, 21, 33 vetture sullo stesso orario).
    seed_chains, seed_diag = chains_from_trip_ids(
        data.get("warmStartChains"), trips, arcs_lookup)
    if seed_chains:
        log(f"  [VCSP] partenza a caldo: {seed_diag['catenePassate']} blocchi ricevuti → "
            f"{seed_diag['catene']} usabili ({seed_diag['corseRiconosciute']} corse; "
            f"{seed_diag['aggancioMancante']} agganci caduti, "
            f"{seed_diag['corseIgnote']} corse ignote, "
            f"{seed_diag['corseDoppie']} doppie, "
            f"{seed_diag['corseAggiunte']} aggiunte da sole)")

    # CP-SAT MULTI-SCENARIO PORTFOLIO con fix 1/3/5
    report_progress("VSP", 30, "Avvio portfolio multi-scenario...")
    cpsat_chains, vsp_analysis = optimize_vsp_multi_scenario(
        trips, arcs, arcs_lookup, rates, time_limit, greedy_chains, vsp_config,
        new_vehicle_penalty_eur=new_vehicle_penalty_eur,
        seed_chains=seed_chains or None,
        locked=locked,
    )
    report_progress("VSP", 70,
                    f"CP-SAT: {len(cpsat_chains)} vehicles · {vsp_analysis['scenariosRun']} scenari")

    if not cpsat_chains:
        cpsat_chains = greedy_chains
        log("  Fallback to greedy solution")

    # FIX-4: Local search con cost function coerente
    report_progress("VSP", 75, "Local search optimization...")
    improved_chains = advanced_local_search(
        cpsat_chains, trips, arcs_lookup, rates,
        max_iter=ls_iter, max_time_sec=ls_time,
        use_detailed_cost=vsp_config.ls_use_detailed_cost,
        no_improve_limit=vsp_config.ls_no_improve_limit,
        saturation_mode=saturation_mode,
        locked=locked,
    )
    validate_locked(improved_chains, locked, trips, where="post-LS")
    report_progress("VSP", 88, f"Post-LS: {len(improved_chains)} vehicles")

    # ── REGOLA #1 hard: post-pass eliminazione veicoli ──
    # Tenta di rimuovere veicoli ridistribuendo le loro corse su altri.
    # Eseguito DOPO la local search perché necessita di una soluzione stabile.
    elim_stats: dict = {}
    if vsp_config.enable_vehicle_elimination:
        report_progress("VSP", 90, "Eliminazione veicoli ridondanti...")
        # FIX-VSP-RUIN: budget alto di default (45s o tutto il ls_time).
        # L'utente preferisce attendere piuttosto che vedere turni in eccesso.
        if vsp_config.vehicle_elimination_time_sec is not None:
            elim_budget = float(vsp_config.vehicle_elimination_time_sec)
        else:
            elim_budget = max(45.0, ls_time)
        improved_chains, elim_stats = vehicle_elimination_pass(
            improved_chains, trips, arcs_lookup, rates,
            max_passes=vsp_config.vehicle_elimination_max_passes,
            time_budget_sec=elim_budget,
            locked=locked,
        )
        validate_solution(improved_chains, trips, arcs_lookup, len(trips), where="post-elim")
        # Ulteriore LS rapido per pulire archi sub-ottimali post-eliminazione
        if elim_stats.get("vehiclesEliminated", 0) > 0:
            report_progress("VSP", 92, "Re-local search dopo eliminazione...")
            improved_chains = advanced_local_search(
                improved_chains, trips, arcs_lookup, rates,
                max_iter=max(500, ls_iter // 4),
                max_time_sec=max(5.0, ls_time / 4),
                use_detailed_cost=vsp_config.ls_use_detailed_cost,
                no_improve_limit=200,
                saturation_mode=saturation_mode,
                locked=locked,
            )
    report_progress("VSP", 93, f"Finale: {len(improved_chains)} vehicles")

    # ── REGOLA #1 ULTRA-HARD: Iterative Vehicle Reduction ──
    # Forza CP-SAT a cercare soluzioni con #veicoli SEMPRE PIÙ BASSO finché
    # dimostra infeasibility. È la mossa "valuta ogni combinazione" che
    # l'utente vuole — costoso ma può dimostrare matematicamente il minimo.
    iter_red_stats: dict = {}
    if vsp_config.enable_iterative_reduction and len(improved_chains) > 1:
        report_progress("VSP", 94, "Riduzione iterativa: forza il limite...")
        # Usa strategia "balanced" come tie-breaker
        ir_strat = VSP_STRATEGIES["balanced"]
        ir_arc_costs = precompute_arc_costs(arcs, trips, rates, strategy=ir_strat,
                                             amplifier=vsp_config.strategy_amplifier)
        ir_fixed_costs = precompute_fixed_costs(trips, rates, strategy=ir_strat,
                                                 amplifier=vsp_config.strategy_amplifier)
        improved_chains, iter_red_stats = iterative_vehicle_reduction(
            improved_chains, trips, arcs, ir_arc_costs, ir_fixed_costs,
            time_budget_sec=vsp_config.iterative_reduction_time_sec,
            intensity=intensity, seed=4242,
            locked=locked,
        )
        validate_solution(improved_chains, trips, arcs_lookup, len(trips), where="post-iter-red")
        if iter_red_stats.get("vehiclesEliminated", 0) > 0:
            report_progress("VSP", 96, "Re-LS dopo riduzione iterativa...")
            improved_chains = advanced_local_search(
                improved_chains, trips, arcs_lookup, rates,
                max_iter=max(500, ls_iter // 4),
                max_time_sec=max(5.0, ls_time / 4),
                use_detailed_cost=vsp_config.ls_use_detailed_cost,
                no_improve_limit=200,
                saturation_mode=saturation_mode,
                locked=locked,
            )
    report_progress("VSP", 97, f"Pipeline finale: {len(improved_chains)} vehicles")

    # ── NORMATIVA: garanzia HARD dei cap (split delle catene in violazione) ──
    normativa_splits = 0
    if normativa_active:
        improved_chains, normativa_splits = enforce_normativa_split(
            improved_chains, trips, rates, locked=locked)
        if normativa_splits:
            validate_solution(improved_chains, trips, arcs_lookup, len(trips), where="post-normativa")
            log(f"  [VSP-NORMATIVA] {normativa_splits} split applicati per rispettare "
                f"i cap (ora {len(improved_chains)} veicoli)")

    # ── FLOTTA: cap globale HARD = Σ maxVehicles dei depositi selezionati ──
    # Se la soluzione usa più veicoli della flotta disponibile, tentiamo un
    # solve vincolato (nv ≤ Σcap). Se nemmeno così è possibile, riportiamo
    # l'infeasibility con il deficit esatto (il TS la mostra come critica).
    # Sagoma: gli archi sono pairwise e la compatibilita' non e' transitiva, quindi
    # il CP-SAT puo' aver prodotto catene a scala (es. autosnodato→12m→10m) che
    # nessun mezzo copre. Si tagliano PRIMA del vincolo di flotta, altrimenti il
    # conteggio dei veicoli sarebbe quello di una soluzione non realizzabile.
    improved_chains, sagoma_splits = enforce_sagoma_chains(improved_chains, trips, locked=locked)
    if sagoma_splits:
        log(f"  [VSP-SAGOMA] {sagoma_splits} catene spezzate: nessun mezzo unico le copriva "
            f"(oltre {MAX_DOWNSIZE_LEVELS} gradino di declassamento) → {len(improved_chains)} veicoli")
        validate_solution(improved_chains, trips, arcs_lookup, len(trips), where="post-sagoma")

    fleet_cap: int | None = None
    fleet_infeasibility: dict | None = None
    if depots_data:
        # cap per deposito: maxVehicles esplicito, oppure somma della flotta
        # per tipologia (disponibilità_tipologie_per_deposito)
        caps_list = []
        for d in depots_data:
            mv = d.get("maxVehicles")
            fl = d.get("fleet")
            if isinstance(mv, (int, float)) and mv > 0:
                caps_list.append(int(mv))
            elif isinstance(fl, dict) and fl:
                tot = sum(int(v) for v in fl.values() if isinstance(v, (int, float)) and v >= 0)
                caps_list.append(tot if tot > 0 else None)
            else:
                caps_list.append(None)
        if caps_list and all(c is not None for c in caps_list):
            fleet_cap = int(sum(caps_list))
    if fleet_cap is not None and len(improved_chains) > fleet_cap:
        log(f"  [VSP-FLEET] {len(improved_chains)} veicoli > flotta disponibile {fleet_cap}: "
            f"tento solve vincolato...")
        report_progress("VSP", 97, f"Vincolo flotta: cerco soluzione ≤{fleet_cap} veicoli...")
        cap_strat = VSP_STRATEGIES["balanced"]
        cap_arc_costs = precompute_arc_costs(arcs, trips, rates, strategy=cap_strat,
                                             amplifier=vsp_config.strategy_amplifier)
        cap_fixed_costs = precompute_fixed_costs(trips, rates, strategy=cap_strat,
                                                 amplifier=vsp_config.strategy_amplifier)
        cap_status, cap_chains = solve_vsp_feasibility_with_bound(
            trips, arcs, cap_arc_costs, cap_fixed_costs,
            max_vehicles=fleet_cap,
            time_limit=min(90.0, max(20.0, time_limit / 3)),
            warmstart_chains=improved_chains, intensity=intensity,
            seed=7777, label="fleet-cap",
            locked=locked,
        )
        if cap_chains:
            # Il solve vincolato ricostruisce le catene da zero sugli archi
            # pairwise: puo' quindi riproporre le scale che avevamo appena
            # tagliato, e senza questa riapplicazione tornerebbero nel piano.
            cap_chains, cap_splits = enforce_sagoma_chains(cap_chains, trips, locked=locked)
            if cap_splits:
                sagoma_splits += cap_splits
                log(f"  [VSP-SAGOMA] altre {cap_splits} catene spezzate dopo il vincolo di flotta")
            improved_chains = cap_chains
            validate_solution(improved_chains, trips, arcs_lookup, len(trips), where="post-fleet-cap")
            log(f"  [VSP-FLEET] OK: soluzione con {len(improved_chains)} ≤ {fleet_cap} veicoli")
        else:
            fleet_infeasibility = {
                "required": len(improved_chains),
                "available": fleet_cap,
                "deficit": len(improved_chains) - fleet_cap,
                "status": cap_status,
                "note": ("Impossibile coprire il servizio con la flotta indicata: "
                         f"servono {len(improved_chains)} veicoli, disponibili {fleet_cap}."),
            }
            log(f"  [VSP-FLEET] INFEASIBLE: deficit {fleet_infeasibility['deficit']} veicoli")

    # Convert to VehicleShift objects
    # Rete di sicurezza: qualunque fase a valle abbia rimaneggiato le catene,
    # nel piano finale non entra un blocco che nessun mezzo puo' coprire.
    improved_chains, tardy_splits = enforce_sagoma_chains(improved_chains, trips, locked=locked)
    if tardy_splits:
        sagoma_splits += tardy_splits
        log(f"  [VSP-SAGOMA] altre {tardy_splits} catene spezzate in chiusura")
    # Il tetto di flotta si riverifica sul piano FINALE: un taglio dopo il
    # solve vincolato (sagoma, normativa) aggiunge vetture, e senza questo
    # controllo il piano usciva sopra il tetto senza dirlo.
    if (fleet_cap is not None and fleet_infeasibility is None
            and len(improved_chains) > fleet_cap):
        fleet_infeasibility = {
            "required": len(improved_chains),
            "available": fleet_cap,
            "deficit": len(improved_chains) - fleet_cap,
            "status": "SUPERATO_DOPO_I_TAGLI",
            "note": ("Il piano finale supera la flotta indicata: servono "
                     f"{len(improved_chains)} veicoli, disponibili {fleet_cap}, "
                     f"dopo {sagoma_splits} catene spezzate per la sagoma."),
        }
        log(f"  [VSP-FLEET] piano finale oltre il tetto: {len(improved_chains)} > {fleet_cap}")
    # Il lucchetto, verifica finale: per costruzione ogni fase lo rispetta
    # (vincolo nel CP-SAT, scorporo nelle euristiche). Se qui manca qualcosa
    # e' un difetto del programma e va detto, non coperto con un turno che
    # sembra bloccato e non lo e'.
    rotti = validate_locked(improved_chains, locked, trips, where="finale")
    if rotti:
        raise RuntimeError("Lucchetto non rispettato nel piano finale: " + "; ".join(rotti))
    shifts = chains_to_shifts(improved_chains, trips, arcs_lookup, rates, route_names,
                              locked=locked)

    # ── MULTI-DEPOSITO: domiciliazione capacitata + fuorilinea deposito ──
    depot_assignment: dict | None = None
    if depots_data:
        report_progress("VSP", 98, "Domiciliazione turni nei depositi...")
        depot_assignment = assign_depots_to_shifts(shifts, depots_data)
        if depot_assignment.get("infeasibility") and fleet_infeasibility is None:
            fleet_infeasibility = depot_assignment["infeasibility"]
        per_dep = ", ".join(f"{p['name']}={p['vehicles']}"
                            + (f"/{p['cap']}" if p["cap"] is not None else "")
                            for p in depot_assignment["perDepot"])
        log(f"  [VSP-DEPOTS] domiciliazione: {per_dep} · "
            f"uscite {depot_assignment['totalPulloutKm']} km, "
            f"rientri {depot_assignment['totalPullinKm']} km")

    # Cost breakdown
    cost_breakdown = compute_shift_costs(improved_chains, trips, arcs_lookup, rates)
    final_cost = cost_breakdown["aggregated"].get("total", 0)

    # Greedy comparison
    greedy_breakdown = compute_shift_costs(greedy_chains, trips, arcs_lookup, rates)
    greedy_total = greedy_breakdown["aggregated"].get("total", 0)
    savings = greedy_total - final_cost
    savings_pct = (savings / greedy_total * 100) if greedy_total > 0 else 0

    elapsed_total = time.time() - t_start
    log(f"\n=== RESULTS ===")
    log(f"  Vehicles: {len(improved_chains)} (greedy was {len(greedy_chains)})")
    log(f"  Cost: EUR{final_cost:.2f} (greedy EUR{greedy_total:.2f})")
    log(f"  Savings: EUR{savings:.2f} ({savings_pct:.1f}%)")
    log(f"  Scenario spread: EUR{vsp_analysis.get('costSpreadEur', 0):.2f} "
        f"({vsp_analysis.get('costSpreadPct', 0):.1f}%)")
    log(f"  Total time: {elapsed_total:.1f}s / {time_limit}s budget")

    # Regola del giro: quanti ritorni naturali fatti/saltati nelle catene finali
    turnarounds = turnaround_report(improved_chains, trips)
    if turnarounds.get("missed"):
        log(f"  [VSP-GIRO] {turnarounds['chained']} giri fatti, {turnarounds['missed']} saltati:")
        for m_ in turnarounds["missedList"][:8]:
            log(f"    {m_['routeName']} arriva a {m_['atStop']} alle {m_['arriveTime']}: ritorno {m_['returnDepartTime']} "
                f"non fatto, invece {m_['insteadOf']}")

    # Corse di rientro in linea al posto dei rientri a vuoto (proposte)
    try:
        svc_return = service_return_proposals(shifts, trips, rates, depots_data)
    except Exception as _e:  # mai far cadere il giro per una proposta
        log(f"  [VSP-SERVICE-RETURN] analisi non riuscita: {_e}")
        svc_return = []
    if svc_return:
        log(f"  [VSP-SERVICE-RETURN] {len(svc_return)} rientri a vuoto che potrebbero diventare corse di linea "
            f"(km a vuoto risparmiabili {round(sum(float(x['deadheadKmSaved']) for x in svc_return), 1)})")
        for x in svc_return[:8]:
            log(f"    {x['description']}")

    # Metrics
    total_dh_km = sum(s.total_deadhead_km for s in shifts)
    total_dh_min = sum(s.total_deadhead_min for s in shifts)
    total_service_min = sum(s.total_service_min for s in shifts)
    metrics = {
        "vehicles": len(shifts),
        "totalTrips": n,
        "totalServiceKm": round(sum(_estimate_trip_km(trips[i], rates)
                                    for c in improved_chains for i in c), 1),
        "totalDeadheadKm": round(total_dh_km, 1),
        "totalDeadheadMin": round(total_dh_min, 0),
        "totalServiceMin": total_service_min,
        "status": "MULTI_SCENARIO_V3",
        "solveTimeSec": round(elapsed_total, 1),
        "costEur": round(final_cost, 2),
        "greedyVehicles": len(greedy_chains),
        "greedyCostEur": round(greedy_total, 2),
        # Partenza a caldo: quanti blocchi sono arrivati dal round migliore,
        # quanti erano usabili e chi ha vinto fra seme e greedy come baseline.
        "warmStart": ({**seed_diag, "usatoComeBaseline":
                       vsp_analysis.get("bestWarmStartLabel") == "seme"}
                      if seed_chains else None),
        # Il lucchetto: quanti turni l'operatore ha bloccato e con che matricole.
        "lockedChains": ({"turni": len(locked.chains), "corse": len(locked.trips),
                          "vehicleIds": [v for v in locked.vehicle_ids if v]}
                         if locked else None),
        "savingsEur": round(savings, 2),
        "savingsPct": round(savings_pct, 1),
        "intensity": intensity,
        "scenariosRun": vsp_analysis.get("scenariosRun", 0),
        "bestStrategy": vsp_analysis.get("bestStrategyLabel", "balanced"),
        "costSpreadPct": vsp_analysis.get("costSpreadPct", 0),
        "deadheadMatrixPairs": dh_pairs,
        "deadheadArchive": dh_archive,
        "viaDepotArcs": dict(_VIA_DEPOT_ARCS),
        "serviceReturnProposals": svc_return,
        "turnarounds": turnarounds,
        "fleetCap": fleet_cap,
        "fleetInfeasibility": fleet_infeasibility,
        "sagoma": {**build_sagoma_report(shifts, sagoma_cfg, depots_data),
                   "catenSpezzate": sagoma_splits},
        "depotAssignment": depot_assignment,
        # DELAY-ROBUST (Fase 2)
        "robustness": {
            "level": robust_level,
            "tripsBuffered": len(delay_buffers),
            "avgBufferMin": round(sum(delay_buffers.values()) / len(delay_buffers), 1) if delay_buffers else 0,
            "maxBufferMin": max(delay_buffers.values()) if delay_buffers else 0,
            "arcsDropped": _LAST_ROBUST_DROPPED,
            "tripsFromSiri": robust_from_siri,
        } if robust_factor > 0 else None,
        # SOSTA MINIMA al capolinea (Planning Studio)
        "sostaMinima": {
            "capolinea": len(sosta_by_stop),
            "predefinitaMin": sosta_default,
            "archiScartati": _LAST_LAYOVER_DROPPED,
        } if (sosta_by_stop or sosta_default is not None) else None,
        # NORMATIVA VSP
        "normativa": {
            "rules": normativa_active,
            "lineChangesTotal": sum(
                1 for c in improved_chains for k in range(len(c) - 1)
                if trips[c[k]].route_id != trips[c[k + 1]].route_id),
            "trippers": sum(
                1 for c in improved_chains
                if rates.tripper_cost > 0 and (
                    len(c) == 1
                    or sum(trips[i].duration_min for i in c) < rates.tripper_min_service_min)),
            "splitsApplied": normativa_splits,
            "arcsDroppedLineChange": _NORMATIVA_DROPPED["lineChange"],
            "arcsDroppedInternalDeadhead": _NORMATIVA_DROPPED["internalDeadhead"],
        } if normativa_active else None,
    }

    report_progress("VSP", 95, "Writing output...")
    output = {
        "vehicleShifts": [vehicle_shift_to_dict(s) for s in shifts],
        "metrics": metrics,
        "costBreakdown": cost_breakdown,
        "optimizationAnalysis": vsp_analysis,
        "scenarioRanking": LAST_VSP_SCENARIOS,
        "vehicleEliminationStats": elim_stats,
        "vspConfigApplied": {
            "intensity": vsp_config.intensity,
            "strategies": vsp_config.strategies_enabled,
            "nogoodCuts": vsp_config.enable_no_good_cuts,
            "minArcDiffPct": vsp_config.min_arc_diff_pct,
            "warmstartSplit": vsp_config.warmstart_split,
            "polishEnabled": vsp_config.enable_polish,
            "polishStrategy": vsp_config.polish_strategy,
            "lsDetailedCost": vsp_config.ls_use_detailed_cost,
            "strategyAmplifier": vsp_config.strategy_amplifier,
            "minVehiclesPriority": vsp_config.min_vehicles_priority,
            "costRatesOverride": vsp_config.cost_rates_override,
            "preferMonolinea": vsp_config.prefer_monolinea,
            "vehicleEliminationEnabled": vsp_config.enable_vehicle_elimination,
            "iterativeReductionEnabled": vsp_config.enable_iterative_reduction,
            "iterativeReductionStats": iter_red_stats,
        },
        "greedyComparison": {
            "vehicles": len(greedy_chains),
            "costBreakdown": greedy_breakdown,
        },
    }
    report_progress("VSP", 100, f"Done: {len(shifts)} vehicles, EUR{final_cost:.2f}")
    return output


def main():
    write_output(run(load_input()))


if __name__ == "__main__":
    main()