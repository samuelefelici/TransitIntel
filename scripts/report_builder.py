#!/usr/bin/env python3
"""Relazione completa di un piano di esercizio: dal progetto di pianificazione
ai turni guida finali. Legge un DOSSIER (JSON) e produce un HTML autonomo,
stampabile in PDF, con testo tecnico, formule, grafici SVG, disegni e costi.

Uso:  python3 report_builder.py dossier.json > relazione.html
      (oppure via stdin: cat dossier.json | python3 report_builder.py)

Schema del dossier (tutte le chiavi sono facoltative: le sezioni senza dati
vengono omesse o dichiarate mancanti, mai inventate):
{
  "meta": {title, subtitle, generatedAt, projectName, udpName, serviceDate,
           dayType, scenarioName, scenarioId, jobId, isTest, testNote, author,
           company},
  "network": {"lines": [{name, routeId, variants, trips, km, firstDep, lastDep,
                         headway, vehicleType, flexMin}],
              "stopsCount", "nodes": [name],
              "polylines": [{name, points: [[lat, lon], …]}],
              "stops": [{name, lat, lon, node}]},
  "planning": {"timeline": [{at, action, who, via, detail}],
               "activityCounts": {action: n}, "decisions": [{kind, content}],
               "plans": [{id, at, goal, summary, status}],
               "validities": [{name, trips, dayTypes}], "flex": [{line, flexMin}]},
  "runs": [{name, scenarioId, at, params, kpi: {vehicles, duties, byType,
            violations, vehicleCostEur, crewCostEur, totalCostEur,
            selectionScoreEur}, rounds: [...], probe: {...}, selected: bool}],
  "final": {"vsp": {"metrics": {...}, "vehicleShifts": [...]},
            "crew": {"summary": {...}, "driverShifts": [...], "metrics": {...}},
            "params": {vcsp, crewConfig, weights, weightFactors, shiftRules,
                       vehicleRates, driverRates, companyCars}},
  "costs": {"unit": [{label, value, unit, source}], "notes": [str]}
}
"""
from __future__ import annotations

import datetime as _dt
import json
import re
import sys
import traceback
from collections import Counter, defaultdict
from typing import Any

import carico_turni as ct
import report_charts as rc
from report_charts import esc, hm, fmt_eur, fmt_n, _numero

DUTY_TYPE_ORDER = ["intero", "semiunico", "spezzato", "supplemento"]
DUTY_TYPE_LABEL = {"intero": "Interi", "semiunico": "Semiunici", "spezzato": "Spezzati", "supplemento": "Supplementi"}
COST_COMPONENT_LABEL = {
    "baseSalary": "Paga base (lavoro)", "drivingCost": "Guida", "overtimeCost": "Straordinario", "undertimeCost": "Sotto-lavoro (garantito)",
    "idleAtTerminalCost": "Attese al capolinea", "preTurnoCost": "Pre-turno", "transferDepotCost": "Trasferimenti deposito",
    "interruptionCost": "Interruzioni pagate", "companyCarCost": "Auto aziendale", "taxiCost": "Taxi", "cambioCost": "Cambi in linea",
    "fragmentationPenalty": "Penalità frammentazione", "workImbalancePenalty": "Penalità squilibrio lavoro", "bds5Cost": "Costi avanzati",
    "base": "Paga base (lavoro)", "transfer": "Trasferimenti",
}


def g(d: Any, *path, default=None):
    """Accesso tollerante a chiavi annidate."""
    cur = d
    for p in path:
        if isinstance(cur, dict):
            cur = cur.get(p)
        elif isinstance(cur, list) and isinstance(p, int) and 0 <= p < len(cur):
            cur = cur[p]
        else:
            return default
        if cur is None:
            return default
    return cur


def shadow_eur(d: dict) -> float:
    """Le penalita' d'arco REALIZZATE dal piano, in euro.

    Non sono spesa: le inventa l'orchestratore VCSP per spingere il solver dei
    mezzi lontano dagli accostamenti che il lato guida non sa tagliare. Il VSP
    pero' le somma nel proprio totale, e quel totale finiva nel documento come
    «costo vetture». Un piano che ha ricevuto molto segnale sembrava piu' caro
    di quanto fosse, e due relazioni non erano confrontabili fra loro."""
    agg = g(d, "final", "vsp", "costBreakdown", "aggregated", default={}) or {}
    try:
        return max(0.0, float(agg.get("vcspPenalty") or 0.0))
    except (TypeError, ValueError):
        return 0.0


def programma_vetture(d: dict) -> dict:
    """Le vetture del programma di OGGI: quante, km e minuti a vuoto, se il
    programma non e' piu' quello uscito dal calcolo e, in quel caso, il costo
    vetture rifatto con le tariffe uniche.

    Le metriche del calcolo (final.vsp.metrics) restano quelle del motore anche
    dopo un ritocco del programma (una vettura in piu', un mezzo cambiato): la
    relazione diceva 15 vetture su un programma che ne ha 16. Il server le
    conta dai turni macchina salvati (final.vsp.programma, lib/programma-vetture.ts);
    senza, si contano qui dai turni macchina del dossier, ma il costo resta
    quello del calcolo perche' le tariffe e i km dei percorsi stanno sul server."""
    vm = g(d, "final", "vsp", "metrics", default={}) or {}
    vs = g(d, "final", "vsp", "vehicleShifts", default=[]) or []
    p = g(d, "final", "vsp", "programma", default=None)
    if isinstance(p, dict) and p.get("vetture") is not None:
        return {"vetture": int(p.get("vetture") or 0), "kmVuoto": float(p.get("kmVuoto") or 0),
                "minVuoto": int(p.get("minVuoto") or 0), "modificato": bool(p.get("modificato")),
                "costoTariffe": p.get("costoTariffe") if isinstance(p.get("costoTariffe"), (int, float)) else None}
    con_km = any(isinstance(v.get("totalDeadheadKm"), (int, float)) for v in vs)
    km = (sum(float(v.get("totalDeadheadKm") or 0) for v in vs) if con_km else float(vm.get("totalDeadheadKm") or 0))
    mn = (sum(int(v.get("totalDeadheadMin") or 0) for v in vs) if con_km else int(vm.get("totalDeadheadMin") or 0))
    n = len(vs) or int(vm.get("vehicles") or 0)
    calc_n, calc_km = vm.get("vehicles"), vm.get("totalDeadheadKm")
    mod = bool(vs) and calc_n is not None and (
        n != int(calc_n) or (con_km and calc_km is not None and abs(km - float(calc_km)) > 0.5))
    return {"vetture": n, "kmVuoto": km, "minVuoto": mn, "modificato": mod, "costoTariffe": None}


def vehicle_cost_net(d: dict) -> float:
    """Il costo vetture al netto delle penalita' inventate dal motore. Se il
    programma e' stato ritoccato dopo il calcolo, il costo del motore non vale
    piu': quello con le tariffe uniche (lo stesso del Confronto Scenari)."""
    p = programma_vetture(d)
    if p["modificato"] and p["costoTariffe"] is not None:
        return max(0.0, float(p["costoTariffe"]))
    vm = g(d, "final", "vsp", "metrics", default={}) or {}
    try:
        return max(0.0, float(vm.get("costEur") or 0) - shadow_eur(d))
    except (TypeError, ValueError):
        return 0.0


def economia(d: dict) -> dict | None:
    """Incasso, costo e margine del piano, o None se l'incasso manca.

    L'incasso e' il corrispettivo chilometrico (dossier.incasso, calcolato dal
    server con i km veri dei percorsi); il costo e' quello del documento
    (vetture al netto delle penalita' d'arco, piu' guida). Sintesi e capitolo
    dei costi leggono da qui, cosi' non dicono due numeri diversi."""
    inc = d.get("incasso")
    if not isinstance(inc, dict) or inc.get("errore") or not isinstance(inc.get("totale"), dict):
        return None
    tot = inc["totale"]
    cs = g(d, "final", "crew", "summary", default={}) or {}
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    vcost = vehicle_cost_net(d)
    ccost = float(cs.get("totalDailyCost") or sum(float(x.get("costEuro") or 0) for x in ds) or 0)
    euro = float(tot.get("euro") or 0)
    costo = vcost + ccost
    return {"incasso": euro, "euroLinea": float(tot.get("euroLinea") or 0), "euroVuoti": float(tot.get("euroVuoti") or 0),
            "kmLinea": float(tot.get("kmLinea") or 0), "kmVuoto": float(tot.get("kmVuoto") or 0),
            "kmVuotoPagati": float(tot.get("kmVuotoPagati") or 0), "corseSenzaKm": int(tot.get("corseSenzaKm") or 0),
            "corse": int(tot.get("corse") or 0), "costo": costo, "costoVetture": vcost, "costoGuida": ccost,
            "margine": euro - costo, "copertura": (100.0 * euro / costo) if costo > 0 else None,
            "reti": inc.get("reti") or [], "retiSenzaCorrispettivo": inc.get("retiSenzaCorrispettivo") or [],
            "fonte": inc.get("fonte") or ""}


def turni_del_documento(d: dict) -> dict:
    """I numeri dei turni guida DI QUESTO DOCUMENTO (quelli salvati, del dss),
    nella stessa forma dei kpi di un giro della campagna."""
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    cs = g(d, "final", "crew", "summary", default={}) or {}
    st = crew_stats(ds)
    vcost = vehicle_cost_net(d)
    ccost = float(cs.get("totalDailyCost") or st["cost"] or 0)
    return {"duties": cs.get("totalDriverShifts") or len(ds),
            "byType": {k: st["byType"].get(k, 0) for k in ("intero", "semiunico", "spezzato")},
            "violations": st["violations"], "vehicleCostEur": vcost, "crewCostEur": ccost,
            "totalCostEur": vcost + ccost}


def giro_selezionato(d: dict) -> dict | None:
    return next((r for r in (d.get("runs") or []) if r.get("selected")), None)


def turni_ricalcolati(d: dict) -> bool:
    """True se i turni guida del documento non sono quelli che il giro
    selezionato aveva calcolato (ricalcolati e salvati dopo il giro): numero
    di turni o composizione per tipo diversi."""
    sel = giro_selezionato(d)
    k = (sel or {}).get("kpi") or {}
    if not sel or k.get("duties") is None or not g(d, "final", "crew", "driverShifts", default=None):
        return False
    doc = turni_del_documento(d)
    if int(k.get("duties") or 0) != int(doc["duties"] or 0):
        return True
    bt = k.get("byType") or {}
    return bool(bt) and any(int(bt.get(t) or 0) != int(doc["byType"].get(t) or 0) for t in ("intero", "semiunico", "spezzato"))


def _composizione(bt: dict) -> str:
    voci = [f'{int(bt.get(k) or 0)} {DUTY_TYPE_LABEL[k].lower()}' for k in ("intero", "semiunico", "spezzato") if int(bt.get(k) or 0)]
    return ", ".join(voci) or "–"


def section(id_: str, title: str, first: bool = False) -> str:
    cls = ' class="first"' if first else ""
    return f'<h2 id="{id_}"{cls}>{esc(title)}</h2>'


def table(headers, rows, numeric_from=1, total=None, cls="") -> str:
    th = "".join(f'<th class="{"num" if i >= numeric_from else ""}">{esc(h)}</th>' for i, h in enumerate(headers))
    body = []
    for r in rows:
        cells = "".join(f'<td class="{"num" if i >= numeric_from else ""}">{c if isinstance(c, str) and c.startswith("<") else esc(c)}</td>' for i, c in enumerate(r))
        body.append(f"<tr>{cells}</tr>")
    if total:
        cells = "".join(f'<td class="{"num" if i >= numeric_from else ""}">{esc(c)}</td>' for i, c in enumerate(total))
        body.append(f'<tr class="total">{cells}</tr>')
    return f'<table class="{cls}"><thead><tr>{th}</tr></thead><tbody>{"".join(body)}</tbody></table>'


def formula(tex_like: str, words: str = "") -> str:
    w = f'<span class="w">{esc(words)}</span>' if words else ""
    return f'<div class="formula">{tex_like}{w}</div>'


def para(t: str) -> str:
    return f"<p>{t}</p>"


def _dur(m) -> str:
    return hm(m) if m is not None else "–"


# ═══════════════════════════════════════════════════════════════
#  Derivazioni dal risultato finale
# ═══════════════════════════════════════════════════════════════

def vehicles_by_hour(vehicle_shifts: list[dict]) -> tuple[list[str], list[int]]:
    """Vetture contemporaneamente in servizio (fuori deposito) per ora."""
    if not vehicle_shifts:
        return [], []
    t0 = min(int(v.get("startMin") or 0) for v in vehicle_shifts)
    t1 = max(int(v.get("endMin") or 0) for v in vehicle_shifts)
    h0, h1 = t0 // 60, t1 // 60 + 1
    labels, counts = [], []
    for h in range(h0, h1 + 1):
        mid = h * 60 + 30
        n = sum(1 for v in vehicle_shifts if int(v.get("startMin") or 0) <= mid < int(v.get("endMin") or 0))
        labels.append(f"{h % 24:02d}")
        counts.append(n)
    return labels, counts


def vehicle_gantt_rows(vehicle_shifts: list[dict]) -> list[dict]:
    rows = []
    for v in vehicle_shifts:
        segs = []
        for t in v.get("trips", []):
            k = t.get("type")
            kind = {"trip": "trip", "deadhead": "deadhead", "depot": "pullout"}.get(k, "trip")
            if k == "deadhead" and t.get("depotLeg"):
                kind = "pullout"
            s, e = int(t.get("departureMin") or 0), int(t.get("arrivalMin") or 0)
            if e <= s:
                continue
            txt = (f'{t.get("routeName") or ""} {t.get("departureTime") or hm(s)}→{t.get("arrivalTime") or hm(e)} '
                   f'{t.get("firstStopName") or ""} → {t.get("lastStopName") or ""}').strip()
            segs.append({"start": s, "end": e, "kind": kind, "label": t.get("routeName") if kind == "trip" else "", "text": txt})
        # soste fra corse consecutive
        segs.sort(key=lambda x: x["start"])
        rows.append({"label": v.get("vehicleId", "?"), "sub": v.get("vehicleType", ""), "segments": segs})
    return rows


def piece_service_bounds(p: dict) -> tuple[int, int]:
    """(inizio, fine) di SERVIZIO di un pezzo: serviceStart/EndMin del motore,
    altrimenti prima partenza / ultimo arrivo delle corse, altrimenti i confini
    di nastro (unica cosa che il greedy emette)."""
    trips = p.get("trips") or []
    s = p.get("serviceStartMin")
    e = p.get("serviceEndMin")
    if s is None:
        s = min((int(t.get("departureMin") or 0) for t in trips if t.get("departureMin") is not None), default=None)
    if e is None:
        e = max((int(t.get("arrivalMin") or 0) for t in trips if t.get("arrivalMin") is not None), default=None)
    if s is None:
        s = int(p.get("startMin") or 0) + int(p.get("preTurnoMin") or 0) + int(p.get("transferMin") or 0)
    if e is None:
        e = int(p.get("endMin") or 0) - int(p.get("transferBackMin") or 0)
    return int(s), int(e)


def duty_gantt_rows(driver_shifts: list[dict]) -> list[dict]:
    rows = []
    for d in driver_shifts:
        segs = []
        pieces = d.get("riprese") or []
        for i, p in enumerate(pieces):
            trips = p.get("trips") or []
            for t in trips:
                s, e = int(t.get("departureMin") or 0), int(t.get("arrivalMin") or 0)
                if e > s:
                    segs.append({"start": s, "end": e, "kind": "trip", "label": t.get("routeName") or "",
                                 "text": f'{t.get("routeName") or ""} {hm(s)}→{hm(e)} bus {t.get("vehicleId") or ""}'})
            if not trips:
                s, e = int(p.get("startMin") or 0), int(p.get("endMin") or 0)
                if e > s:
                    segs.append({"start": s, "end": e, "kind": "trip", "text": f"pezzo {hm(s)}→{hm(e)}"})
            if p.get("carPoolOut"):
                c = p["carPoolOut"]
                segs.append({"start": int(c.get("departMin") or 0), "end": int(c.get("arriveMin") or 0), "kind": "car", "text": c.get("description") or "auto aziendale"})
            if p.get("carPoolReturn"):
                c = p["carPoolReturn"]
                segs.append({"start": int(c.get("departMin") or 0), "end": int(c.get("arriveMin") or 0), "kind": "car", "text": c.get("description") or "auto aziendale"})
            if i + 1 < len(pieces):
                nxt = pieces[i + 1]
                # Lo stacco fra le riprese è il tempo fermo, come sul foglio turno
                # (righe_del_foglio): dalla fine della prima ripresa col rientro
                # in auto all'inizio della seconda con l'auto, e col pre-ripresa
                # nei semiunici e negli spezzati (negli interi chi rimonta è già
                # al lavoro). Le auto sono lavoro e hanno la loro barra: lo stacco
                # misurato da corsa a corsa le copriva e una sosta di 17′ diventava
                # una «riserva» di 37′.
                pagato = genere_stacco(d.get("type"), 0) != "interruzione"
                s = _confini_foglio(p)[1] + int(p.get("transferBackMin") or 0)
                e = (_confini_foglio(nxt)[0] - int(nxt.get("transferMin") or 0)
                     - (0 if pagato else int(nxt.get("preTurnoMin") or 0)))
                if e > s:
                    segs.append({"start": s, "end": e, "kind": "break", "text": f"{genere_stacco(d.get('type'), e - s)} {hm(s)}→{hm(e)} ({e - s}′)"})
        segs = [s for s in segs if s["end"] > s["start"]]
        segs.sort(key=lambda x: x["start"])
        rows.append({"label": f'{d.get("driverId", "?")} · {TIPO_TURNO.get(d.get("type") or "", d.get("type") or "")}', "sub": d.get("type"), "segments": segs})
    return rows


def km_delle_tratte_a_vuoto(v: dict) -> dict[int, float]:
    """I km a vuoto di ogni tratta non di servizio del turno macchina: i vuoti
    e i rientri in deposito a meta' giornata. Il salvataggio di prima di fine
    novembre 2026 toglieva i km ai rientri, che pero' stanno nel totale del
    turno: per quegli scenari la differenza si divide fra i rientri senza km
    (la stessa regola dell'incasso, lib/incasso.ts)."""
    voci = v.get("trips") or []
    km: dict[int, float] = {}
    senza: list[int] = []
    somma = 0.0
    for i, t in enumerate(voci):
        if t.get("type") not in ("deadhead", "depot"):
            continue
        k = float(t.get("deadheadKm") or 0)
        if k > 0:
            km[i] = k
            somma += k
        elif t.get("type") == "depot":
            senza.append(i)
    mancano = float(v.get("totalDeadheadKm") or 0) - somma
    if mancano > 0.05 and senza:
        for i in senza:
            km[i] = mancano / len(senza)
    return km


def deadhead_table(vehicle_shifts: list[dict]) -> tuple[list, dict]:
    rows = []
    agg = Counter()
    for v in vehicle_shifts:
        km_vuoti = km_delle_tratte_a_vuoto(v)
        for i, t in enumerate(v.get("trips", [])):
            if t.get("type") in ("deadhead", "depot"):
                km = km_vuoti.get(i, 0.0)
                mn = int(t.get("deadheadMin") or 0)
                leg = "deposito (rientro e uscita)" if t.get("type") == "depot" else (t.get("depotLeg") or "linea")
                rows.append((v.get("vehicleId"), hm(t.get("departureMin")), t.get("firstStopName") or "–", t.get("lastStopName") or "–", leg, mn, round(km, 1)))
                agg[leg] += km
    return rows, agg


def crew_stats(driver_shifts: list[dict]) -> dict:
    by_type = Counter(d.get("type") for d in driver_shifts)
    nastro = [int(d.get("nastroMin") or 0) for d in driver_shifts]
    work = [int(d.get("workMin") or 0) for d in driver_shifts]
    interruptions = [int(d.get("interruptionMin") or 0) for d in driver_shifts if d.get("type") in ("semiunico", "spezzato")]
    cambi = sum(int(d.get("cambiCount") or 0) for d in driver_shifts)
    cost = sum(float(d.get("costEuro") or 0) for d in driver_shifts)
    viol = 0
    viol_msgs = Counter()
    warn = 0
    warn_msgs = Counter()
    for d in driver_shifts:
        bv = d.get("bdsValidation") or {}
        for v in bv.get("violations") or []:
            viol += 1
            viol_msgs[(v.get("message") if isinstance(v, dict) else str(v))] += 1
        for v in bv.get("warnings") or []:
            warn += 1
            warn_msgs[(v.get("message") if isinstance(v, dict) else str(v))] += 1
    return {"byType": by_type, "nastro": nastro, "work": work, "interruptions": interruptions,
            "cambi": cambi, "cost": cost, "violations": viol, "violationMsgs": viol_msgs,
            "warnings": warn, "warningMsgs": warn_msgs}


def cars_timeline(driver_shifts: list[dict]) -> tuple[list[str], list[int]]:
    """Auto aziendali fuori (consegna/ritiro) per ora, dai carPool delle riprese."""
    events = []
    for d in driver_shifts:
        for p in d.get("riprese") or []:
            for key in ("carPoolOut", "carPoolReturn"):
                c = p.get(key)
                if c and c.get("departMin") is not None and c.get("arriveMin") is not None:
                    events.append((int(c["departMin"]), int(c["arriveMin"])))
    if not events:
        return [], []
    t0, t1 = min(e[0] for e in events) // 60, max(e[1] for e in events) // 60 + 1
    labels, counts = [], []
    for h in range(t0, t1 + 1):
        n = max((sum(1 for s, e in events if s <= m < e) for m in range(h * 60, h * 60 + 60, 5)), default=0)
        labels.append(f"{h % 24:02d}"); counts.append(n)
    return labels, counts


# ═══════════════════════════════════════════════════════════════
#  Sezioni
# ═══════════════════════════════════════════════════════════════

TOC = [("sintesi", "1. Sintesi"), ("rete", "2. Rete e contesto"),
       ("pianificazione", "3. Pianificazione del servizio"), ("metodo", "4. Metodo e modelli matematici"),
       ("macchina", "5. Turni macchina"), ("guida", "6. Turni guida"),
       ("ciclo", "7. Il ciclo integrato"), ("coincidenze", "8. Coincidenze fra linee"),
       ("costi", "9. Costi, incasso e margine"), ("scenari", "10. Scenari confrontati"), ("allegati", "11. Allegati")]


def render_cover(d: dict) -> str:
    """La copertina: un frontespizio, non un titolo e via.

    Questo documento esce dall'azienda e finisce sul tavolo di qualcuno che non
    era nella stanza. Deve dire subito di chi e', di che cosa parla, a quale
    giorno si riferisce e quando e' stato prodotto — e deve reggere la stampa,
    dove una copertina sciatta e' la prima cosa che si nota."""
    m = d.get("meta") or {}
    title = m.get("title") or f'Relazione del piano di esercizio \u00b7 {m.get("udpName") or m.get("projectName") or ""}'
    sub = m.get("subtitle") or ""
    gen = m.get("generatedAt") or _dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    azienda = m.get("company") or ""

    out = ['<section class="copertina">']
    out.append('<div class="marchio"><span class="bollo"></span>'
               f'<span class="chi">{esc(azienda) if azienda else "Piano di esercizio"}</span>'
               '<span class="prodotto">Cerbero</span></div>')
    out.append(f"<h1>{esc(title)}</h1>")
    if sub:
        out.append(f'<p class="lead">{esc(sub)}</p>')

    voci = [("Progetto", m.get("projectName")),
            ("Unit\u00e0 di validit\u00e0", m.get("udpName")),
            ("Giorno di servizio", m.get("serviceDate")),
            ("Giorno-tipo", m.get("dayType")),
            ("Scenario", m.get("scenarioName")),
            ("Redatta da", m.get("author")),
            ("Prodotta il", gen)]
    righe = "".join(f'<div class="voce"><dt>{esc(k)}</dt><dd>{esc(str(v))}</dd></div>'
                    for k, v in voci if v)
    out.append(f'<dl class="frontespizio">{righe}</dl>')
    if m.get("isTest"):
        out.append('<div class="banner"><b>Versione di prova.</b> '
                   + esc(m.get("testNote") or "I costi unitari e i fuorilinea non sono ancora stati "
                                              "verificati: i valori economici sono indicativi.")
                   + "</div>")
    out.append('<nav class="toc"><div class="toc-t">Indice</div>'
               + "".join(f'<div><a href="#{i_}">{esc(t)}</a></div>' for i_, t in TOC)
               + "</nav>")
    out.append("</section>")
    return "".join(out)


def render_summary(d: dict) -> str:
    vm = g(d, "final", "vsp", "metrics", default={}) or {}
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    cs = g(d, "final", "crew", "summary", default={}) or {}
    st = crew_stats(ds)
    n_duties = cs.get("totalDriverShifts") or len(ds)
    pv = programma_vetture(d)
    vehicles = pv["vetture"]
    vcost = vehicle_cost_net(d)
    ccost = float(cs.get("totalDailyCost") or st["cost"] or 0)
    total = vcost + ccost
    cars = g(d, "final", "params", "companyCars", default=None)
    car_peak = cs.get("companyCarsMaxSimultaneous")
    eco = economia(d)
    km_linea = (f'{fmt_n(eco["kmLinea"], 1)} km di linea' if eco and eco["kmLinea"] > 0
                else f'{fmt_n(vm.get("totalServiceKm") or 0, 1)} km di linea (stima)')
    tiles = [("Corse coperte", fmt_n(vm.get("totalTrips") or 0), km_linea),
             ("Vetture", fmt_n(vehicles), f'{fmt_n(pv["kmVuoto"], 1)} km fuorilinea'),
             ("Turni guida", fmt_n(n_duties), " · ".join(f'{st["byType"].get(k, 0)} {DUTY_TYPE_LABEL[k].lower()}' for k in DUTY_TYPE_ORDER if st["byType"].get(k))),
             ("Violazioni normative", fmt_n(st["violations"]), f'{st["warnings"]} avvisi'),
             ("Costo giornaliero", fmt_eur(total), f'vetture {fmt_eur(vcost)} · guida {fmt_eur(ccost)}')]
    if eco:
        tiles.append(("Incasso giornaliero", fmt_eur(eco["incasso"]),
                      f'corrispettivo km: linea {fmt_eur(eco["euroLinea"])} · vuoti {fmt_eur(eco["euroVuoti"])}'))
        _cop = f' · copre il {fmt_n(eco["copertura"], 1)} % del costo' if eco["copertura"] is not None else ""
        tiles.append(("Margine giornaliero", fmt_eur(eco["margine"]), f"incasso − costo{_cop}"))
    if car_peak is not None:
        _mov = cs.get("companyCarsMovements")
        _conf = cs.get("companyCarsConflicts") or 0
        tiles.append(("Auto aziendali (picco)", f'{car_peak}{f" / {cars}" if cars is not None else ""}',
                      (f"{_mov} viaggi per i cambi" if _mov is not None else "cambi in linea") + (f" · {_conf} senza auto" if _conf else "")))
    out = [section("sintesi", "1. Sintesi", first=True), rc.kpi_row(tiles)]
    avg_work = sum(st["work"]) / len(st["work"]) if st["work"] else 0
    avg_nastro = sum(st["nastro"]) / len(st["nastro"]) if st["nastro"] else 0
    msgs = []
    if vehicles:
        msgs.append(f'Il servizio ({fmt_n(vm.get("totalTrips") or 0)} corse) è coperto con <b>{vehicles} vetture</b> e <b>{n_duties} turni guida</b>; '
                    f'lavoro medio {hm(avg_work)}, nastro medio {hm(avg_nastro)}.')
    if st["violations"] == 0 and ds:
        msgs.append("Tutti i turni rispettano le regole di struttura (nastro, lavoro, interruzioni, soste): <b>nessuna violazione</b>.")
    elif ds:
        msgs.append(f'<b>{st["violations"]} violazioni</b> delle regole di struttura da sanare prima dell\'esercizio (dettaglio nel capitolo 6).')
    if st["warnings"]:
        msgs.append(f'{st["warnings"]} avvisi non bloccanti (pause pasto): parametro di severità impostato ad «avviso».')
    if eco:
        _segno = "un avanzo" if eco["margine"] >= 0 else "un disavanzo"
        msgs.append(f'Il corrispettivo chilometrico porta <b>{fmt_eur(eco["incasso"])}</b> al giorno '
                    f'({fmt_n(eco["kmLinea"], 1)} km in linea e {fmt_n(eco["kmVuotoPagati"], 1)} km a vuoto pagati); '
                    f'contro un costo di {fmt_eur(eco["costo"])} lascia {_segno} di <b>{fmt_eur(abs(eco["margine"]))}</b>'
                    + (f' (copertura {fmt_n(eco["copertura"], 1)} %).' if eco["copertura"] is not None else ".")
                    + ' Dettaglio rete per rete nel capitolo 9.')
    if car_peak is not None and cars is not None:
        msgs.append(f'Le auto aziendali per i cambi in linea raggiungono un picco di {car_peak} su {cars} disponibili' + (" (vincolo rispettato)." if car_peak <= cars else " (<b>vincolo superato</b>)."))
    runs = d.get("runs") or []
    sel = giro_selezionato(d)
    ks = (sel or {}).get("kpi") or {}
    doc = turni_del_documento(d)
    if turni_ricalcolati(d):
        _nome = g(d, "meta", "dssName", default=None)
        msgs.append(f'I turni guida di questo documento{f" («{esc(_nome)}»)" if _nome else ""} sono stati <b>ricalcolati dopo il giro</b>: '
                    f'il giro selezionato ne aveva {fmt_n(ks.get("duties"))} ({_composizione(ks.get("byType") or {})}), '
                    f'qui sono {fmt_n(doc["duties"])} ({_composizione(doc["byType"])}). Numeri, costi e fogli sono quelli di questi turni.')
    if len(runs) >= 2 and sel is not None and runs[0] is not sel:
        k0 = runs[0].get("kpi") or {}
        if k0.get("duties") and doc["duties"]:
            msgs.append(f'Dal primo giro della campagna ({len(runs)} giri) a questo piano i turni guida sono passati da {k0["duties"]} a {doc["duties"]} '
                        f'e il costo da {fmt_eur(k0.get("totalCostEur"))} a {fmt_eur(doc["totalCostEur"])}.')
    for mm in msgs:
        out.append(para(mm))
    out.append(render_carico(d))
    if st["byType"]:
        cats = [DUTY_TYPE_LABEL[k] for k in DUTY_TYPE_ORDER if st["byType"].get(k)]
        vals = [st["byType"].get(k, 0) for k in DUTY_TYPE_ORDER if st["byType"].get(k)]
        out.append(rc.bar_h(list(zip(cats, vals)), "Turni guida per tipo", unit="turni",
                            subtitle="Struttura del piano: gli interi sono la forma preferita nel festivo."))
    return "".join(out)


# le tinte delle classi di carico, scure abbastanza da leggersi come testo
TINTA_CLASSE = {"pesante": "#b42318", "medio": "#9a5b00", "leggero": "#006300"}


def classe_html(c: str) -> str:
    return f'<span style="color:{TINTA_CLASSE.get(c, "inherit")};font-weight:600">{esc(c)}</span>'


def _pct(x: float) -> str:
    return f"{ct.arrotonda(x * 100)}%"


def classi_in_parole(c: dict, grassetto: bool = False) -> str:
    """«2 pesanti, 1 medio e 0 leggeri», con il numero giusto."""
    voce = lambda n, uno, tanti: f"{n} {uno if n == 1 else tanti}"  # noqa: E731
    pes = voce(c["pesanti"], "pesante", "pesanti")
    return (f"<b>{pes}</b>" if grassetto else pes) + f', {voce(c["medi"], "medio", "medi")} e {voce(c["leggeri"], "leggero", "leggeri")}'


NOTA_CARICO = ("Come si legge l'indice (da 0 a 100): fino a 30 punti per il lavoro rispetto a 7h15; fino a 25 per la "
               "parte del lavoro passata alla guida (0 al 50%, pieno dal 90%); fino a 25 per il tratto più lungo di "
               "guida senza scendere, cioè con soste sotto i 5′ (0 fino a 1h, pieno da 3h); fino a 10 per il tempo più "
               "lungo senza una pausa di almeno 15′ (0 fino a 3h, pieno da 5h); 5 se il turno comincia prima delle 6:00 "
               "e 5 se finisce dopo le 22:00. Leggero sotto 40, medio da 40 a 59, pesante da 60. L'indice legge gli orari "
               "programmati: dove una percorrenza contiene già un margine, l'autista nella realtà si ferma di più.")


def render_carico(d: dict, colore: str | None = None, larghezza: int | None = None) -> str:
    """Il cruscotto del carico di lavoro in apertura: a chi legge la relazione
    interessano prima di tutto i turni guida, e di un turno guida conta quanto
    pesa a chi lo guida, non solo quanto costa (carico_turni.py)."""
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    c = ct.carico_del_piano(ds)
    if not c["n"]:
        return ""
    turni = c["turni"]
    piu = turni[0]
    out = ["<h3>1.1 Carico di lavoro dei turni guida</h3>"]
    frase = (f'Su {c["n"]} turni guida, {classi_in_parole(c, grassetto=True)}; '
             f'indice medio <b>{fmt_n(c["indiceMedio"], 0)} su 100</b>. Il turno più pesante è <b>{esc(piu["turno"])}</b> '
             f'({piu["indice"]}' + (f': {esc("; ".join(piu["motivi"]))}' if piu["motivi"] else "") + ").")
    if c["oltre2hSenzaScendere"]:
        frase += (f' {c["oltre2hSenzaScendere"]} {"turno guida" if c["oltre2hSenzaScendere"] == 1 else "turni guidano"} '
                  f'più di 2 ore di fila senza scendere dal bus.')
    else:
        frase += " Nessun turno guida più di 2 ore di fila senza scendere dal bus."
    out.append(para(frase))
    out.append(rc.kpi_row([
        ("Indice di carico medio", f'{fmt_n(c["indiceMedio"], 0)} / 100', classi_in_parole(c)),
        ("Turno più pesante", f'{piu["turno"]} · {piu["indice"]}', piu["classe"]),
        ("Guida sul lavoro", _pct(c["quotaGuida"]), f'in media {hm(c["guidaMedia"])} di guida a turno'),
        ("Guida senza scendere (max)", hm(c["staffettaMax"]),
         f'{c["staffettaTurno"]} · {c["oltre2hSenzaScendere"]} turni oltre 2h'),
        ("Senza una pausa di 15′ (max)", hm(c["senzaPausaMax"]),
         f'{c["senzaPausaTurno"]} · {c["oltre4hSenzaPausa"]} turni oltre 4h'),
        ("Orari disagiati", fmt_n(c["comincianoPresto"] + c["finisconoTardi"]),
         f'{c["comincianoPresto"]} prima delle 6:00 · {c["finisconoTardi"]} dopo le 22:00'),
    ]))
    out.append(rc.histogram([k["indice"] for k in turni], "Turni per indice di carico", 0, 10, 10, unit="punti",
                            subtitle="Quanti turni per fascia di 10 punti: a sinistra i leggeri, a destra i pesanti.",
                            label=lambda lo, hi: f"{int(lo)}–{int(hi) - 1}", marker=ct.PESANTE, marker_label="da qui pesante",
                            color=colore, **({"width": larghezza} if larghezza else {})))
    scelti = [k for k in turni if k["classe"] == "pesante"][:10] or turni[:3]
    out.append(f'<h4>{"I turni pesanti" if scelti[0]["classe"] == "pesante" else "I turni più carichi"}</h4>')
    out.append(table(["Turno", "Tipo", "Perché", "Indice", "Lavoro", "Guida", "Senza scendere", "Senza pausa 15′"],
                     [(k["turno"], k["tipo"], "; ".join(k["motivi"]) or "–", f'{k["indice"]}', hm(k["lavoro"]),
                       f'{hm(k["guida"])} ({_pct(k["quotaGuida"])})', hm(k["staffetta"]), hm(k["senzaPausa"])) for k in scelti],
                     numeric_from=3))
    out.append(para(f'<span class="small">{esc(NOTA_CARICO)} Tutti i turni, uno per uno, nella sezione 6.6.</span>'))
    return "".join(out)


def tabella_carico(d: dict) -> str:
    """Il carico turno per turno, dal più pesante (capitolo 6)."""
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    c = ct.carico_del_piano(ds)
    if not c["n"]:
        return ""
    rows = []
    for k in c["turni"]:
        orario = f'{ora_del_giorno(k["inizio"])}–{ora_del_giorno(k["fine"])}' if k["inizio"] is not None and k["fine"] is not None else "–"
        rows.append((k["turno"], k["tipo"], classe_html(k["classe"]), orario, f'{k["indice"]}', hm(k["lavoro"]), hm(k["guida"]),
                     _pct(k["quotaGuida"]), hm(k["staffetta"]), hm(k["senzaPausa"]), fmt_n(k["pause"]),
                     "–" if k["sostaMedia"] is None else f'{fmt_n(k["sostaMedia"], 1)}′'))
    return ("<h3>6.6 Carico di lavoro turno per turno</h3>"
            + table(["Turno", "Tipo", "Carico", "Nastro", "Indice", "Lavoro", "Guida", "% guida", "Senza scendere",
                     "Senza pausa 15′", "Pause ≥15′", "Sosta media"], rows, numeric_from=4)
            + para(f'<span class="small">{esc(NOTA_CARICO)} «Pause ≥15′» conta anche lo stacco fra le riprese; la sosta media '
                   f'è fra una corsa e la successiva dentro le riprese.</span>'))


def ora_del_giorno(x) -> str:
    """Un orario di servizio oltre la mezzanotte (25:22 nel GTFS) come si legge:
    01:22 (+1)."""
    t = str(x or "").strip()
    m = re.match(r"^(\d{1,2}):(\d{2})", t)
    if not m:
        return t or "–"
    h = int(m.group(1))
    return f"{h - 24:02d}:{m.group(2)} (+1)" if h >= 24 else f"{h:02d}:{m.group(2)}"


def render_network(d: dict) -> str:
    net = d.get("network") or {}
    lines = net.get("lines") or []
    out = [section("rete", "2. Rete e contesto")]
    if not lines and not net.get("polylines"):
        out.append(para("<i>Dati di rete non disponibili nel dossier.</i>"))
        return "".join(out)
    nodi = net.get("nodes") or []
    out.append(para(f'La rete del giorno-tipo comprende <b>{len(lines)} linee</b>'
                    + (f' e {fmt_n(net["stopsCount"])} fermate' if net.get("stopsCount") else "")
                    + (f', e tocca <b>{fmt_n(len(nodi))} nodi di interscambio</b>.' if nodi else ".")))
    out.append("<h3>2.1 Le linee</h3>")
    rows = []
    for l in sorted(lines, key=lambda x: -(x.get("trips") or 0)):
        rows.append((l.get("name"), l.get("variants") or "–", fmt_n(l.get("trips") or 0), fmt_n(l.get("km") or 0, 1),
                     ora_del_giorno(l.get("firstDep")), ora_del_giorno(l.get("lastDep")), l.get("headway") or "–", l.get("vehicleType") or "–",
                     f'±{l["flexMin"]}′' if l.get("flexMin") else "–"))
    tot_trips = sum(l.get("trips") or 0 for l in lines)
    tot_km = sum(l.get("km") or 0 for l in lines)
    out.append(table(["Linea", "Varianti", "Corse", "km", "Prima", "Ultima", "Cadenza", "Vettura", "Flessibilità"], rows,
                     numeric_from=1, total=("Totale", "", fmt_n(tot_trips), fmt_n(tot_km, 1), "", "", "", "", "")))
    if lines:
        out.append(rc.bar_h([(l.get("name"), l.get("trips") or 0) for l in sorted(lines, key=lambda x: -(x.get("trips") or 0))],
                            "Corse per linea", unit="corse"))
    out.append(render_nodi(net))
    if net.get("polylines"):
        out.append("<h3>2.3 Il disegno della rete</h3>")
        out.append(rc.network_map([{"name": pl.get("name"), "points": rc.alleggerisci(pl.get("points") or [])}
                                   for pl in net["polylines"]],
                                  net.get("stops") or [], "Disegno della rete",
                                  subtitle="Tracciati delle linee del giorno-tipo; i nodi di interscambio sono evidenziati.",
                                  note="Proiezione equirettangolare semplificata; le prime otto linee hanno una tinta propria, le altre sono in grigio."))
    out.append(render_percorsi(net))
    out.append(render_territorio(d))
    return "".join(out)


MEZZI_PENDOLARI = {'car_driver': 'auto, alla guida', 'car_passenger': 'auto, passeggero', 'bus_urban': 'bus urbano', 'bus_extraurban': 'bus extraurbano', 'train': 'treno', 'bike': 'bicicletta', 'walk': 'a piedi', 'other': 'altro'}

FASCE_PENDOLARI = {'before_715': 'prima delle 7:15', '715_815': '7:15 – 8:15', '815_915': '8:15 – 9:15', 'after_915': 'dopo le 9:15'}

MOTIVI_PENDOLARI = {'work': 'lavoro', 'study': 'studio'}


def _voci(elenco, dizionario) -> list:
    """Le voci di una ripartizione, tradotte e col peso in percentuale."""
    righe = [v for v in (elenco or []) if isinstance(v, dict)]
    tot = sum(int(v.get("n") or 0) for v in righe) or 1
    return [(dizionario.get(v.get("nome"), v.get("nome") or ""), fmt_n(v.get("n") or 0),
             f'{(int(v.get("n") or 0) / tot * 100):.0f} %') for v in righe]


def render_territorio(d: dict) -> str:
    """2.5 — IL TERRITORIO: chi ci abita, come si muove, quanto e' trafficato.

    La rete non esiste nel vuoto. Qui ci sono i due dati di contesto che
    spiegano la domanda e i tempi di percorrenza: gli spostamenti pendolari del
    Censimento e i rilievi di traffico. I pendolari stanno a livello COMUNALE,
    e va detto: dicono chi entra e chi esce da un comune, non chi sale a una
    fermata."""
    t = g(d, "analisi", "territorio", default=None)
    if not isinstance(t, dict) or (not t.get("pendolari") and not t.get("traffico")):
        return ""
    out = ["<h3>2.5 Il territorio e come si muove</h3>"]
    com = t.get("comune") if isinstance(t.get("comune"), dict) else {}
    if com.get("nome"):
        out.append(para(f'Il piano insiste sul comune di <b>{esc(com["nome"])}</b> '
                        f'({fmt_n(com.get("abitanti") or 0)} abitanti nelle sezioni di censimento '
                        f'sotto la rete).'))

    p_ = t.get("pendolari") if isinstance(t.get("pendolari"), dict) else None
    if p_:
        ent = p_.get("entrano") or {}
        esc_ = p_.get("escono") or {}
        inte = p_.get("interni") or {}
        out.append("<h4>Chi entra e chi esce</h4>")
        out.append(para(
            f'{esc(p_.get("fonte") or "Censimento ISTAT")}. Il dato è a livello '
            f'<b>{esc(p_.get("livello") or "comunale")}</b>: dice quante persone si spostano da un '
            f'comune all\'altro per lavoro o per studio, con quale mezzo e in quale fascia — '
            f'non quante salgono a una fermata. È il bacino potenziale, non la domanda servita.'))
        out.append(rc.kpi_row([
            ("In entrata", fmt_n(ent.get("totale") or 0), "da altri comuni"),
            ("In uscita", fmt_n(esc_.get("totale") or 0), "verso altri comuni"),
            ("Dentro il comune", fmt_n(inte.get("totale") or 0), "spostamenti interni"),
        ]))
        for titolo, dati in (("Da dove arrivano", ent.get("comuni")), ("Dove vanno", esc_.get("comuni"))):
            righe = [(v.get("nome") or "", fmt_n(v.get("n") or 0)) for v in (dati or []) if isinstance(v, dict)]
            if righe:
                out.append(table([titolo, "Persone"], righe, numeric_from=1))
        for titolo, dati, diz in (("Con quale mezzo entrano", ent.get("mezzi"), MEZZI_PENDOLARI),
                                  ("In quale fascia entrano", ent.get("fasce"), FASCE_PENDOLARI),
                                  ("Per quale motivo entrano", ent.get("motivi"), MOTIVI_PENDOLARI)):
            righe = _voci(dati, diz)
            if righe:
                out.append(table([titolo, "Persone", "Quota"], righe, numeric_from=1))
        mezzi_int = _voci(inte.get("mezzi"), MEZZI_PENDOLARI)
        if mezzi_int:
            out.append(table(["Mezzo dentro il comune", "Persone", "Quota"], mezzi_int, numeric_from=1))

    tr = t.get("traffico") if isinstance(t.get("traffico"), dict) else None
    if tr and (tr.get("perOra") or tr.get("peggiori")):
        ore = [x for x in (tr.get("perOra") or []) if isinstance(x, dict)]
        out.append("<h4>Il traffico sulle strade della rete</h4>")
        out.append(para(
            f'Rilievi di velocità sui segmenti stradali dentro l\'area della rete '
            f'({fmt_n(tr.get("rilievi") or 0)} misure). La <b>congestione</b> è quanto la velocità '
            f'reale sta sotto quella a strada libera: è il motivo per cui i tempi di percorrenza '
            f'del quadro orario sono quelli, e cambia con l\'ora.'))
        if ore:
            out.append(rc.lines([f'{int(x.get("ora") or 0):02d}' for x in ore],
                                [("velocità reale", [float(x.get("velocita") or 0) for x in ore]),
                                 ("a strada libera", [float(x.get("libera") or 0) for x in ore])],
                                "Velocità ora per ora", subtitle="km/h medi sui segmenti dell'area"))
            out.append(table(["Ora", "Congestione", "Velocità", "A strada libera", "Rilievi"],
                             [(f'{int(x.get("ora") or 0):02d}:00', f'{float(x.get("congestione") or 0) * 100:.0f} %',
                               f'{float(x.get("velocita") or 0):.0f} km/h', f'{float(x.get("libera") or 0):.0f} km/h',
                               fmt_n(x.get("rilievi") or 0)) for x in ore], numeric_from=1))
        peg = [x for x in (tr.get("peggiori") or []) if isinstance(x, dict)]
        if peg:
            out.append(table(["Segmento", "Congestione", "Velocità", "A strada libera", "Rilievi"],
                             [(x.get("segmento") or "", f'{float(x.get("congestione") or 0) * 100:.0f} %',
                               f'{float(x.get("velocita") or 0):.0f} km/h', f'{float(x.get("libera") or 0):.0f} km/h',
                               fmt_n(x.get("rilievi") or 0)) for x in peg], numeric_from=1))
    return "".join(out)


def render_nodi(net: dict) -> str:
    """2.2 — I NODI DI INTERSCAMBIO: quali sono, e che cosa raggruppano.

    Qui finivano i cluster di tutta la rete aziendale: su un piano urbano
    comparivano i nodi di altre quattro città, che nessuna di queste linee
    tocca, e lo stesso nodo era ripetuto otto volte. Ora ci
    sono solo i nodi attraversati davvero, ognuno con le fermate che tiene
    insieme — perche' «Piazza Cavour» per un cambio vettura non e' un punto,
    e' un gruppo di banchine."""
    gruppi = [c for c in (net.get("clusters") or []) if isinstance(c, dict) and c.get("stops")]
    if not gruppi:
        nodi = net.get("nodes") or []
        if not nodi:
            return ""
        return ("<h3>2.2 I nodi di interscambio</h3>"
                + para("Nodi attraversati dalle linee del piano: " + esc(", ".join(nodi)) + ".")
                + para('<span class="small">Il dettaglio delle fermate raggruppate non è disponibile '
                       'in questo dossier.</span>'))
    out = ["<h3>2.2 I nodi di interscambio</h3>"]
    fermate = sum(len(c["stops"]) for c in gruppi)
    out.append(para(
        f'Un nodo di interscambio non è una fermata: è il gruppo di fermate fra le quali un conducente '
        f'può passare a piedi per cambiare vettura. Il piano ne attraversa <b>{fmt_n(len(gruppi))}</b>, '
        f'che tengono insieme <b>{fmt_n(fermate)} fermate</b>. Sono solo quelli toccati da queste linee: '
        f'i nodi delle altre zone della rete aziendale non compaiono.'))
    out.append(rc.cluster_map(gruppi, "Dove stanno i nodi",
                              subtitle="Ogni cerchio è un nodo; fra parentesi quante fermate tiene insieme."))
    out.append(para(
        "Nella mappa d'insieme un nodo è un cerchio piccolo, e i nomi delle sue fermate non ci "
        "starebbero. Qui sotto ciascuno da vicino, con le banchine fra cui il conducente passa a piedi."))
    out.append('<div class="griglia-mappe">')
    for i_, c in enumerate(gruppi):
        out.append(rc.nodo_map(c, rc.SERIES[i_ % len(rc.SERIES)]))
    out.append("</div>")
    return "".join(out)


def render_percorsi(net: dict) -> str:
    """2.4 — I PERCORSI, uno per uno.

    Il disegno della rete tiene una variante per linea per restare leggibile.
    Qui invece ogni percorso ha la sua mappa, andata e ritorno separate, con le
    fermate che serve."""
    perc = [p for p in (net.get("percorsi") or []) if isinstance(p, dict) and p.get("points")]
    if not perc:
        return ""
    out = ["<h3>2.4 I percorsi, linea per linea</h3>"]
    out.append(para(
        f'Il disegno della rete qui sopra tiene una variante per linea, o diventa illeggibile. '
        f'Questi sono i <b>{fmt_n(len(perc))} percorsi</b> del piano presi uno per uno: per ciascuno '
        f'il tracciato, la popolazione che ha a portata di piedi e i poli attrattori che serve.'))
    righe = []
    for p_ in perc:
        righe.append((p_.get("line") or "–", p_.get("variant") or "–",
                      "andata" if int(p_.get("direction") or 0) == 0 else "ritorno",
                      fmt_n(len(p_.get("stops") or [])), "sì" if p_.get("isDefault") else "no"))
    out.append(table(["Linea", "Variante", "Verso", "Fermate", "Predefinita"], righe, numeric_from=3))
    cop = net.get("coperturaPedonale") if isinstance(net.get("coperturaPedonale"), dict) else {}
    con_iso = sum(1 for p_ in perc if p_.get("isocrone"))
    if con_iso:
        testo = (f'Su ogni percorso è disegnata anche la <b>copertura pedonale</b> delle sue fermate: '
                 f'l\'area tratteggiata è quanto si raggiunge <b>a piedi in '
                 f'{fmt_n(cop.get("minuti") or 10)} minuti</b> da ciascuna, '
                 f'camminando sulle strade vere e non in linea d\'aria. '
                 f'Vale per tutte le mappe che seguono.')
        coperte, tetto = cop.get("fermateCoperte") or 0, cop.get("tetto") or 0
        parziali = [p_ for p_ in perc if _copertura_parziale(p_)]
        if parziali:
            testo += (f' <b>Su {fmt_n(len(parziali))} percorsi l\'area è calcolata solo per una parte delle '
                      f'fermate</b>: popolazione e poli di quei percorsi sono parziali, e la loro scheda lo dice. '
                      f'Ogni relazione calcola al massimo {fmt_n(tetto)} aree nuove; quelle già in archivio si '
                      f'riusano, quindi la prossima completa le mancanti.')
        elif tetto and coperte >= tetto and not any(p_.get("fermateConIsocrona") is not None for p_ in perc):
            testo += (f' Il calcolo si ferma a {fmt_n(tetto)} fermate nuove per relazione: le altre '
                      f'entreranno alla prossima generazione, quando queste saranno gi\u00e0 in archivio.')
        out.append(para(testo))
    elif cop and not cop.get("disponibile"):
        out.append(para('<span class="small">La copertura pedonale non è disegnata: manca il servizio '
                        'di calcolo delle isocrone.</span>'))
    for p_ in perc:
        verso = "andata" if int(p_.get("direction") or 0) == 0 else "ritorno"
        nome = f'{p_.get("line")} · {p_.get("variant") or verso} ({verso})'
        fermate = [{**f_, "n": k + 1} for k, f_ in enumerate(p_.get("stops") or [])]
        out.append(rc.network_map(
            [{"name": p_.get("line") or "", "color": p_.get("color"),
              "points": rc.alleggerisci(p_.get("points") or [])}],
            [{**s_, "node": False} for s_ in fermate],
            nome, subtitle=f'{fmt_n(len(fermate))} fermate servite',
            width=820, height=460,
            isocrone=[i for i in (p_.get("isocrone") or []) if isinstance(i, dict)],
            etichetta_fermate=len(fermate) <= 10))
        out.append(render_copertura(p_))
    return "".join(out)


def _copertura_parziale(perc: dict) -> bool:
    """La copertura di un percorso e' parziale quando non tutte le sue fermate
    hanno l'area a piedi (il tetto delle aree nuove per relazione): due
    percorsi con le stesse poche fermate calcolate darebbero numeri identici."""
    n = perc.get("fermateConIsocrona")
    return n is not None and int(n) < len(perc.get("stops") or [])


def render_copertura(perc: dict) -> str:
    """Che cosa serve davvero un percorso: gente e poli attrattori.

    L'elenco delle fermate sotto la mappa non dice niente che la mappa non
    mostri gia'. Quello che non si vede e' quanta gente quel percorso ha a
    portata di piedi e che cosa le porta vicino: e' questo il motivo per cui
    la linea esiste."""
    cop = perc.get("copertura") if isinstance(perc.get("copertura"), dict) else None
    if not cop:
        return ""
    cat = [c for c in (cop.get("categorie") or []) if isinstance(c, dict)]
    _parz = _copertura_parziale(perc)
    _nota = (f' · parziale: {fmt_n(perc.get("fermateConIsocrona"))} fermate su {fmt_n(len(perc.get("stops") or []))}'
             if _parz else "")
    out = [rc.kpi_row([
        ("Popolazione raggiunta" + (" (parziale)" if _parz else ""), fmt_n(cop.get("abitanti") or 0),
         f'in {fmt_n(cop.get("sezioni") or 0)} sezioni di censimento{_nota}'),
        ("Poli attrattori serviti" + (" (parziale)" if _parz else ""), fmt_n(cop.get("poi") or 0),
         f'{fmt_n(len(cat))} categorie diverse'),
    ])]
    if cat:
        # un elenco di numeri non fa vedere che una categoria pesa quanto tutte
        # le altre messe insieme: le barre lo fanno. La tabella resta sotto il
        # disegno, dentro il riquadro richiudibile della figura.
        out.append(rc.categorie_poi([(c.get("nome") or "", int(c.get("n") or 0)) for c in cat[:18]],
                                   "Poli attrattori serviti, per categoria",
                                   subtitle="Il simbolo dice di che cosa si tratta, la barra quanti sono."))
        if len(cat) > 18:
            out.append(para(f'<span class="small">... e altre {fmt_n(len(cat) - 18)} categorie '
                            f'con pochi poli ciascuna.</span>'))
    return "".join(out)


# Le azioni del registro attività come le legge chi non conosce il codice.
AZIONI = {
    "ps.project.create": "progetto creato", "ps.import.gtfs": "orario importato (GTFS)",
    "cluster.create": "nodo di interscambio creato", "cluster.set_stops": "fermate di un nodo",
    "ps.route.create": "linea creata", "ps.route.update": "linea modificata", "ps.route.delete": "linea eliminata",
    "ps.variant.create": "percorso creato", "ps.variant.update": "percorso modificato",
    "ps.variant.delete": "percorso eliminato", "ps.variant.sequence": "fermate di un percorso",
    "ps.shape.save": "tracciato salvato", "ps.trip.stop-times": "orari alle fermate",
    "trip.generate_headway": "corse generate a cadenza", "trip.shift": "corse spostate",
    "trip.retime_traffic": "percorrenze ricalcolate col traffico", "trip.bulk_delete": "corse cancellate",
    "trip.prototype_missing": "corsa modello mancante",
    "validity.bulk.trip-row": "validità delle corse", "validity.bulk.route-row": "validità di una linea",
    "validity.bulk.trip-categories": "categorie delle corse",
}


def nome_azione(codice) -> str:
    c = str(codice or "")
    return AZIONI.get(c, c)


def _nota_intera(testo) -> str:
    """Le note di progetto si salvano fino a 400 caratteri: una nota arrivata
    al limite finisce coi puntini, non con una parola mozzata."""
    t = str(testo or "").strip()
    if len(t) < 400:
        return t
    taglio = t[:400].rsplit(" ", 1)[0].rstrip(" ,.;:")
    return taglio + " …"


def render_planning(d: dict) -> str:
    pl = d.get("planning") or {}
    out = [section("pianificazione", "3. Pianificazione del servizio")]
    dec = pl.get("decisions") or []
    if dec:
        out.append("<h3>3.1 Decisioni e vincoli di impianto</h3>")
        out.append("<ul>" + "".join(f'<li><b>{esc((x.get("kind") or "nota").capitalize())}.</b> {esc(_nota_intera(x.get("content")))}</li>' for x in dec) + "</ul>")
    plans = pl.get("plans") or []
    if plans:
        out.append("<h3>3.2 Piani di lavoro eseguiti dall'agente</h3>")
        out.append(table(["#", "Data", "Obiettivo", "Esito", "Stato"],
                         [(p.get("id"), (p.get("at") or "")[:16], (p.get("goal") or "")[:180], (p.get("summary") or "")[:220], p.get("status")) for p in plans],
                         numeric_from=99))
    tl = pl.get("timeline") or []
    if tl:
        out.append("<h3>3.3 Cronologia delle modifiche al progetto</h3>")
        counts = pl.get("activityCounts") or Counter(x.get("action") for x in tl)
        out.append(para("Registro attività del progetto (con attribuzione operatore/agente): " +
                        ", ".join(f'{esc(nome_azione(k))} ×{v}' for k, v in sorted(dict(counts).items(), key=lambda kv: -kv[1])[:12]) + "."))
        items = []
        for x in tl[:60]:
            who = x.get("who") or ""
            via = f' <span class="small">via {esc(x["via"])}</span>' if x.get("via") else ""
            items.append(f'<li><span class="t">{esc((x.get("at") or "")[:16])}</span> · <b>{esc(nome_azione(x.get("action")))}</b>{via} {esc(x.get("detail") or "")} <span class="small">{esc(who)}</span></li>')
        out.append(f'<ul class="timeline">{"".join(items)}</ul>')
        if len(tl) > 60:
            out.append(para(f'<span class="small">… e altre {len(tl) - 60} registrazioni (l\'elenco completo è nel registro attività del progetto).</span>'))
    val = pl.get("validities") or []
    if val:
        out.append("<h3>3.4 Validità e giorni-tipo</h3>")
        out.append(table(["Unità di validità", "Corse", "Giorni-tipo"], [(v.get("name"), fmt_n(v.get("trips") or 0), ", ".join(v.get("dayTypes") or [])) for v in val], numeric_from=1))
    flex = pl.get("flex") or []
    if flex:
        out.append("<h3>3.5 Flessibilità dichiarata per la sonda di spostamento</h3>")
        out.append(para("Per ciascuna linea è dichiarato di quanti minuti una corsa può essere spostata dall'ottimizzatore senza riaprire la pianificazione: "
                        + ", ".join(f'{esc(f.get("line"))} ±{f.get("flexMin")}′' for f in flex) + "."))
    if not (dec or plans or tl or val or flex):
        out.append(para("<i>Nessuna traccia di pianificazione nel dossier.</i>"))
    return "".join(out)


def render_method(d: dict) -> str:
    p = g(d, "final", "params", default={}) or {}
    rules = p.get("shiftRules") or {}
    wf = p.get("weightFactors") or {}
    weights = p.get("weights") or {}
    vcsp = p.get("vcsp") or {}
    out = [section("metodo", "4. Metodo e modelli matematici")]
    out.append(para("Il piano è prodotto in tre livelli collegati: la <b>pianificazione</b> definisce rete, orari e validità; il "
                    "<b>turno macchina</b> (VSP) assegna le corse alle vetture; il <b>turno guida</b> (CSP) taglia i turni macchina in pezzi "
                    "e li ricompone in turni conformi alla normativa. Un ciclo di coordinamento (VCSP) fa dialogare i due livelli e una "
                    "<b>sonda di spostamento</b> verifica se piccoli ritocchi d'orario, entro la flessibilità dichiarata, migliorano il totale."))
    out.append("<h3>4.1 Turni macchina: problema di scheduling veicoli multi-deposito (MDVSP)</h3>")
    out.append(para("Le corse sono nodi di un grafo orientato nel tempo; un arco (i, j) esiste se la vettura che termina la corsa i può iniziare la corsa j "
                    "(arrivo + tempo di giro banchina + eventuale fuorilinea ≤ partenza) con un tipo di vettura compatibile. Ogni catena dal deposito al deposito è un turno macchina."))
    out.append(formula("min &nbsp; Σ<sub>v</sub> c<sub>fix</sub>·y<sub>v</sub> + Σ<sub>(i,j)</sub> (c<sub>km</sub>·km<sub>ij</sub> + c<sub>min</sub>·t<sub>ij</sub> + π<sub>ij</sub>)·x<sub>ij</sub>",
                       "y_v = 1 se la vettura v è usata; x_ij = 1 se la corsa j segue la corsa i sulla stessa vettura; c_fix costo fisso giornaliero per vettura; km_ij, t_ij chilometri e minuti di fuorilinea fra i e j; π_ij penalità d'arco ricevute dal livello guida (VCSP)."))
    out.append(formula("s.t. &nbsp; Σ<sub>i</sub> x<sub>ij</sub> = 1 ∀ corsa j &nbsp;·&nbsp; Σ<sub>j</sub> x<sub>ij</sub> = Σ<sub>k</sub> x<sub>ki</sub> ∀ i &nbsp;·&nbsp; Σ<sub>v</sub> y<sub>v</sub> ≤ F<sub>tipo</sub> &nbsp;·&nbsp; x<sub>ij</sub> = 0 se tipo(i) ≁ tipo(j)",
                       "ogni corsa è coperta esattamente una volta; conservazione del flusso su ogni corsa; tetto di flotta per tipo di vettura; compatibilità dei tipi (downsize ammesso solo se dichiarato)."))
    out.append(para("Il modello è risolto con CP-SAT (OR-Tools) in più scenari (strategie di costo diverse), scegliendo la soluzione a costo minimo; "
                    "i fuorilinea sono ammessi solo fra coppie di capolinea dichiarate e con la percorrenza stimata dalla matrice di fuorilinea del progetto."))
    out.append("<h3>4.2 Turni guida: tagli, pezzi e accoppiamento (CSP v4)</h3>")
    out.append(para("Ogni turno macchina viene tagliato nei punti di cambio ammessi (nodi con relief point, fra due corse o dentro una corsa a una fermata di cambio). "
                    "La <b>segmentazione</b> sceglie i tagli con una programmazione dinamica che mira a pezzi accoppiabili (lunghezza obiettivo dipendente dalle regole di struttura), "
                    "in gara fra più varianti (storica e pair-aware a diversi bersagli): vince la variante con il punteggio migliore. "
                    "I pezzi sono poi ricomposti in turni con un modello di partizione:"))
    out.append(formula("min &nbsp; Σ<sub>s∈S</sub> c<sub>s</sub>·z<sub>s</sub> + Σ<sub>(a,b)∈P</sub> c<sub>ab</sub>·w<sub>ab</sub> + λ<sub>sat</sub>·Σ<sub>s</sub> u<sub>s</sub> &nbsp;&nbsp; s.t. &nbsp; z<sub>s</sub> + Σ<sub>b</sub> w<sub>sb</sub> + Σ<sub>a</sub> w<sub>as</sub> = 1 ∀ pezzo s",
                       "z_s = 1 se il pezzo s è un turno da solo (intero); w_ab = 1 se i pezzi a e b formano un turno a due riprese (intero composto, semiunico o spezzato); ogni pezzo sta in esattamente un turno; u_s marca i pezzi corti lasciati soli (saturazione), penalizzati con λ_sat invece di essere vietati."))
    out.append(para("Il costo di un turno c = costo economico (paga per il lavoro, trasferimenti, indennità) × fattori di forma. I fattori derivano dalle manopole dell'operatore "
                    "(numero turni, bilanciamento, supplementi, spezzati, trasferimenti, qualità) normalizzate ai valori di default e limitate all'intervallo [0,15; 3]. "
                    "Il fattore «spezzati» è quadratico e i turni interi ricevono l'inverso, così la preferenza per gli interi è una leva reale e non un ritocco cosmetico."))
    if wf:
        out.append(table(["Fattore", "Valore"], [(k, fmt_n(v, 3)) for k, v in wf.items()], numeric_from=1))
    if weights:
        _da = {"turni guida": " (quelle con cui sono stati calcolati i turni guida del documento)",
               "scenario": " (quelle con cui girò lo scenario)"}.get(str(g(p, "provenance", "crewConfig", default="") or ""), "")
        out.append(para(f"Manopole impostate{_da}: " + ", ".join(f'{esc(k)} = {esc(v)}' for k, v in weights.items()) + "."))
    out.append("<h3>4.3 Regole di struttura del turno</h3>")
    out.append(para("Le regole applicate a ogni turno; vincoli inviolabili per il modello, con l'eccezione delle pause pasto trattate come avvisi quando la severità è impostata così."))
    if rules:
        rows = []
        for k in DUTY_TYPE_ORDER:
            r = rules.get(k)
            if not r:
                continue
            rows.append((DUTY_TYPE_LABEL[k], hm(r.get("maxNastro")), hm(r.get("maxLavoro")),
                         hm(r.get("intMin")) if r.get("intMin") else "–", hm(r.get("intMax")) if r.get("intMax") and r.get("intMax") < 999 else "–",
                         f'{r.get("maxPct")}%' if r.get("maxPct") is not None else "–",
                         f'{r.get("sostaMinCapolinea")}′' if r.get("sostaMinCapolinea") else "–"))
        out.append(table(["Tipo", "Nastro max", "Lavoro max", "Interruzione min", "Interruzione max", "Quota max", "Sosta min capolinea"], rows, numeric_from=1))
    else:
        out.append(para("<i>Regole non presenti nel dossier: valgono i default del motore (intero 7:15; semiunico 9:15 con interruzione 1:15–2:59; spezzato 10:30 con interruzione ≥ 3:00).</i>"))
    out.append(para("Un turno a due riprese con stacco inferiore all'interruzione minima del semiunico è un <b>intero composto</b> (cambio vettura in linea senza interruzione): "
                    "nastro = lavoro ≤ limite dell'intero, sosta minima al capolinea garantita dentro un pezzo o allo stacco, cambio a piedi se allo stesso nodo o con lo stesso bus, "
                    "altrimenti stacco ≥ 30′ per il trasferimento. Il picco di auto aziendali fuori contemporaneamente è verificato dopo la soluzione e riportato come vincolo."))
    out.append("<h3>4.4 Coordinamento fra i livelli (VCSP) e selezione</h3>")
    out.append(para("I due modelli sono risolti a turno: dopo ogni soluzione guida, gli archi del turno macchina che hanno prodotto turni costosi o violazioni ricevono una penalità π<sub>ij</sub> "
                    "(costo-ombra) e il turno macchina viene ricalcolato. Ogni round è valutato con un punteggio unico, e resta il round migliore:"))
    out.append(formula(f"Punteggio = C<sub>vetture</sub> + C<sub>guida</sub> + n<sub>turni</sub>·{fmt_n(vcsp.get('dutyShadowEur', 200))} € + n<sub>violazioni</sub>·{fmt_n(vcsp.get('violationShadowEur', 100))} €",
                       "le ombre traducono in euro il valore gestionale di un turno in meno e di una violazione in meno, oltre al costo contabile."))
    out.append("<h3>4.5 Sonda di spostamento</h3>")
    out.append(para("A convergenza, la sonda cerca spostamenti di singole corse entro la flessibilità dichiarata in pianificazione: candidati guidati dai mezzi (fusione di due turni macchina) "
                    "e candidati guidati dai turni (ritocco della corsa al confine dello stacco di una bi-ripresa, per farne un intero composto). Ogni candidato è verificato con un ricalcolo completo e accettato solo se abbassa il punteggio, "
                    "comprensivo di un <b>costo del disturbo</b> all'orario pubblicato:"))
    out.append(formula(f"Accetta se &nbsp; Punteggio′ + δ·Σ|Δt<sub>corsa</sub>| &lt; Punteggio &nbsp;&nbsp; (δ = {fmt_n(vcsp.get('shiftPenaltyEur', 1), 2)} € per corsa·minuto)",
                       "un candidato che muove molte corse deve guadagnare molto; le proposte accettate restano da approvare dall'operatore prima di essere applicate al piano."))
    out.append("<h3>4.6 Modello dei costi</h3>")
    out.append(formula("C<sub>guida</sub> = Σ<sub>turni</sub> [ r<sub>h</sub>·lavoro/60 + r<sub>h</sub>·(trasf<sub>andata</sub> + trasf<sub>ritorno</sub>)/60 + indennità(tipo) ] &nbsp;·&nbsp; C<sub>vetture</sub> = Σ<sub>v</sub> c<sub>fix</sub> + c<sub>km</sub>·km<sub>vuoto</sub> + c<sub>min</sub>·min<sub>vuoto</sub>",
                       "r_h tariffa oraria conducente; i trasferimenti deposito↔punto di cambio sono pagati; l'indennità dipende dal tipo di turno (spezzato). I valori unitari in uso sono nel capitolo 9."))
    return "".join(out)


def _tile_km_linea(d: dict, vm: dict) -> tuple:
    """I km di linea: quelli veri dei percorsi quando il dossier porta
    l'incasso (gli stessi della sintesi e del capitolo 9), altrimenti la stima
    del motore, dichiarata come tale."""
    eco = economia(d)
    if eco and eco["kmLinea"] > 0:
        return ("km di linea", fmt_n(eco["kmLinea"], 1), "dai percorsi delle corse")
    return ("km di linea", fmt_n(vm.get("totalServiceKm") or 0, 1), "stima: durata × velocità media")


def render_vehicles(d: dict) -> str:
    vs = g(d, "final", "vsp", "vehicleShifts", default=[]) or []
    vm = g(d, "final", "vsp", "metrics", default={}) or {}
    out = [section("macchina", "5. Turni macchina")]
    if not vs:
        out.append(para("<i>Turni macchina non presenti nel dossier.</i>"))
        return "".join(out)
    by_type = Counter(v.get("vehicleType") or "?" for v in vs)
    tiles = [("Vetture", fmt_n(len(vs)), " · ".join(f"{n} {t}" for t, n in by_type.most_common())),
             ("Ore di servizio", fmt_n((vm.get("totalServiceMin") or 0) / 60, 1), "corse di linea"),
             _tile_km_linea(d, vm),
             ("km fuorilinea", fmt_n(programma_vetture(d)["kmVuoto"], 1), f'{fmt_n(programma_vetture(d)["minVuoto"])} min'),
             ("Efficienza", f'{fmt_n(100 * (vm.get("totalServiceMin") or 0) / max(1, sum(int(v.get("shiftDuration") or (int(v.get("endMin") or 0) - int(v.get("startMin") or 0))) for v in vs)), 1)} %', "servizio / nastro vetture")]
    out.append(rc.kpi_row(tiles))
    labels, counts = vehicles_by_hour(vs)
    if labels:
        out.append(rc.lines(labels, [("vetture fuori deposito", counts)], "Vetture in servizio per ora", unit="vetture",
                            subtitle="Numero di vetture fuori deposito a metà di ogni ora."))
    rows = []
    for v in sorted(vs, key=lambda x: int(x.get("startMin") or 0)):
        rows.append((v.get("vehicleId"), v.get("vehicleType") or "–", hm(v.get("startMin")), hm(v.get("endMin")),
                     hm(v.get("shiftDuration") or (int(v.get("endMin") or 0) - int(v.get("startMin") or 0))),
                     fmt_n(v.get("tripCount") or 0), hm(v.get("totalServiceMin")), fmt_n(v.get("totalDeadheadKm") or 0, 1),
                     fmt_n(v.get("depotReturns") or 0), v.get("residenzaName") or "–"))
    out.append("<h3>5.1 Quadro dei turni macchina</h3>")
    out.append(table(["Vettura", "Tipo", "Uscita", "Rientro", "Nastro", "Corse", "Servizio", "km vuoto", "Rientri", "Deposito"], rows, numeric_from=2))
    out.append(rc.gantt(vehicle_gantt_rows(vs), "Diagramma tempo-vettura", subtitle="Ogni riga è una vettura; le corse portano l'etichetta della linea.",
                        width=940, row_h=14))
    dh_rows, agg = deadhead_table(vs)
    out.append("<h3>5.2 Fuorilinea e movimenti a vuoto</h3>")
    arch = vm.get("deadheadArchive") if isinstance(vm.get("deadheadArchive"), dict) else None
    if arch:
        via = vm.get("viaDepotArcs") if isinstance(vm.get("viaDepotArcs"), dict) else {}
        txt = (f'I fuorilinea ammessi e i loro tempi vengono dall\'archivio «Archi fuorilinea» ({esc(str(arch.get("scope") or ""))}, {fmt_n(arch.get("arcs"))} archi): '
               f'{fmt_n(arch.get("ttAllowed"))} coppie capolinea ammesse, {fmt_n(arch.get("ttForbidden"))} vietate'
               + (f' ({fmt_n(via.get("count"))} riposizionamenti instradati via deposito)' if via and via.get("count") else "")
               + f'; tempi di percorrenza presi dall\'archivio su {fmt_n(arch.get("timesApplied", 0))} coppie'
               + (f', di cui {fmt_n(arch.get("customTimes"))} archi con tempo curato a mano dall\'operatore' if arch.get("customTimes") else "")
               + '.')
        missing = arch.get("depotLegsMissing") or []
        if arch.get("depotLegsOutsideArchive"):
            txt += (f' {fmt_n(arch.get("depotLegsOutsideArchive"))} tratte deposito↔capolinea non hanno un arco in archivio e sono stimate '
                    f'(km stradali ÷ velocità media + 5′)' + (f': {esc("; ".join(str(m) for m in missing[:8]))}' if missing else "") + ".")
        if arch.get("mirroredPairs"):
            txt += f' I fuorilinea valgono lo stesso tempo in andata e ritorno: {fmt_n(arch.get("mirroredPairs"))} versi senza arco proprio prendono tempo e km dal verso opposto.'
        out.append(para(txt))
    turn = vm.get("turnarounds") if isinstance(vm.get("turnarounds"), dict) else None
    if turn and (turn.get("natural") or turn.get("peripheralArrivals")):
        txt = (f'Regola del giro sulle linee radiali: {fmt_n(turn.get("natural"))} arrivi a un capolinea periferico hanno la corsa di ritorno '
               f'della stessa linea in partenza entro pochi minuti; la vettura la fa in {fmt_n(turn.get("chained"))} casi'
               + (f' e la salta in {fmt_n(turn.get("missed"))}' if turn.get("missed") else "") + ".")
        ml = turn.get("missedList") or []
        if ml:
            txt += " Giri saltati: " + "; ".join(
                f'{esc(str(x.get("routeName")))} a {esc(str(x.get("atStop")))} alle {esc(str(x.get("arriveTime")))} (ritorno {esc(str(x.get("returnDepartTime")))}, invece {esc(str(x.get("insteadOf")))})'
                for x in ml[:8]) + "."
        out.append(para(txt))
    props = vm.get("serviceReturnProposals") if isinstance(vm.get("serviceReturnProposals"), list) else []
    if props:
        out.append("<h4>Rientri a vuoto che potrebbero diventare corse di linea</h4>")
        out.append(para("Le corse in linea sono pagate dal contratto di servizio, i chilometri a vuoto no: dopo queste corse la vettura rientra a vuoto "
                        "mentre la linea ha una corsa nella direzione opposta che parte dallo stesso capolinea. Sono proposte da valutare in Planning Studio "
                        "(la corsa va creata dall'operatore), con i km a vuoto risparmiati e i km di servizio aggiunti."))
        rows = []
        for x in props[:25]:
            rows.append((x.get("vehicleId") or "–", f'{x.get("routeName") or ""} {x.get("variantCode") or ""}'.strip(),
                         f'{x.get("fromStop") or "–"} → {x.get("toStop") or "–"}',
                         x.get("departTime") or hm(x.get("departMin")), x.get("arriveTime") or hm(x.get("arriveMin")),
                         x.get("cadenceDepartTime") or "–", fmt_n(x.get("serviceKm"), 1), fmt_n(x.get("deadheadKmSaved"), 1),
                         "fine turno" if x.get("kind") == "final" else "a metà turno"))
        out.append(table(["Vettura", "Linea", "Corsa proposta", "Partenza", "Arrivo", "Per cadenza", "km in linea", "km a vuoto in meno", "Dove"], rows, numeric_from=6))
    if dh_rows:
        out.append(para(f'{len(dh_rows)} movimenti a vuoto per {fmt_n(sum(r[6] for r in dh_rows), 1)} km: ' +
                        ", ".join(f'{esc(k)} {fmt_n(v, 1)} km' for k, v in agg.most_common()) + "."))
        out.append(table(["Vettura", "Ora", "Da", "A", "Tratta", "min", "km"], dh_rows[:80], numeric_from=5))
        if len(dh_rows) > 80:
            out.append(para(f'<span class="small">… e altri {len(dh_rows) - 80} movimenti (elenco completo nell\'allegato).</span>'))
    else:
        out.append(para("Nessun fuorilinea fra corse: le vetture rientrano solo a fine servizio."))
    out.append(render_sagoma(d))
    return "".join(out)


def render_sagoma(d: dict) -> str:
    """5.x — LA REGOLA DELLA SAGOMA: che mezzo ha preso ogni blocco.

    Il tipo dichiarato su una linea non e' una preferenza, e' un tetto fisico:
    sopra quella taglia la strada non passa. Si puo' scendere di un gradino,
    mai di due, e il declassamento e' l'ultima spiaggia — una corsa isolata
    fuori punta non fa danno, venti si'. Senza questo capitolo la relazione
    dice quante vetture servono ma non se sono le vetture giuste."""
    sg = g(d, "final", "vsp", "metrics", "sagoma", default=None)
    if not isinstance(sg, dict) or not sg:
        return ""
    out = ["<h3>5.9 Regola della sagoma: il mezzo giusto su ogni corsa</h3>"]
    tiles = [("Corse declassate", fmt_n(sg.get("corseDeclassate") or 0),
              f'{fmt_n(sg.get("pctDeclassate") or 0, 1)} % del servizio'),
             ("In punta", fmt_n(sg.get("declassateInPunta") or 0),
              "fasce " + ", ".join(f'{a}-{b}' for a, b in (sg.get("fascePunta") or [])) if sg.get("fascePunta") else "fasce non dichiarate"),
             ("Fuori sagoma", fmt_n(sg.get("fuoriSagoma") or 0), "mezzo piu' GRANDE del dichiarato: mai ammesso"),
             ("Doppi declassamenti", fmt_n(sg.get("doppiDeclassamenti") or 0), "due gradini sotto: mai ammesso")]
    out.append(rc.kpi_row(tiles))
    blocchi = sg.get("blocchiPerTipo") or {}
    if blocchi:
        out.append(table(["Tipo di mezzo", "Blocchi"],
                         [(k, fmt_n(v)) for k, v in sorted(blocchi.items(), key=lambda kv: -kv[1])], numeric_from=1))
    per_linea = sg.get("lineeDeclassate") or {}
    if per_linea:
        items = [(str(k), float(v)) for k, v in sorted(per_linea.items(), key=lambda kv: -kv[1])]
        out.append(rc.bar_h(items, "Corse declassate per linea", unit="corse",
                            subtitle="Corse servite da un mezzo di una taglia sotto quello dichiarato dalla linea."))
    sup = sg.get("superamenti") or []
    if sup:
        out.append(para('<span class="small">Superamenti dei tetti di riferimento (10% delle corse della linea, 5% in punta):</span>'))
        out.append("<ul>" + "".join(f"<li>{esc(x)}</li>" for x in sup) + "</ul>")
    else:
        out.append(para("Nessun superamento dei tetti di declassamento."))
    if sg.get("catenSpezzate"):
        out.append(para(f'{fmt_n(sg.get("catenSpezzate"))} catene sono state spezzate per rispettare la sagoma: '
                        "quando allungare un blocco avrebbe richiesto un mezzo non ammesso, il blocco e' stato chiuso."))
    return "".join(out)


def _pct_caps_value(pc: dict | None) -> str:
    if not isinstance(pc, dict) or not pc.get("byType"):
        return "–"
    return "rispettati" if all(v.get("ok", True) for v in pc["byType"].values()) else "sforati"


def _pct_caps_text(pc: dict | None) -> str:
    """Tetti percentuali dei tipi di turno: tetto, massimo ammesso con la
    tolleranza di frazione di turno, conteggio; se il solver ha dovuto
    ripiegare sui tetti flessibili lo si dice."""
    if not isinstance(pc, dict) or not pc.get("byType"):
        return "nessun tetto percentuale configurato"
    parts = []
    for k, v in pc["byType"].items():
        parts.append(f'{k} {fmt_n(v.get("count"))}/{fmt_n(v.get("total"))} ({v.get("pct")}%) su tetto {v.get("maxPct")}% = max {fmt_n(v.get("allowed"))}'
                     + ("" if v.get("ok", True) else " · SFORATO"))
    tail = f' · tolleranza {pc.get("toleranceShifts", 0.9)} turno' + (" · tetti rigidi non soddisfacibili: ripiego sui tetti flessibili" if pc.get("relaxed") else "")
    return " · ".join(parts) + tail


def _handover_modes_text(hm_: dict | None) -> str:
    """Come si fanno i cambi in linea (auto aziendale / a piedi) e quanto resta
    ferma una vettura senza conducente."""
    if not isinstance(hm_, dict) or not hm_:
        return "passaggi di vettura fra conducenti"
    parts = []
    if hm_.get("incomingWalk") or hm_.get("outgoingWalk"):
        parts.append(f'{fmt_n(hm_.get("incomingWalk", 0))} montate e {fmt_n(hm_.get("outgoingWalk", 0))} smontate a piedi')
    if hm_.get("incomingCar") or hm_.get("outgoingCar"):
        parts.append(f'{fmt_n(hm_.get("incomingCar", 0))} montate e {fmt_n(hm_.get("outgoingCar", 0))} smontate con auto aziendale')
    if hm_.get("withUnattended"):
        parts.append(f'vettura ferma senza conducente in {fmt_n(hm_.get("withUnattended"))} cambi, al massimo {fmt_n(hm_.get("unattendedMaxMin"))}′ (limite {fmt_n(hm_.get("unattendedLimitMin", 15))}′)')
    return " · ".join(parts) if parts else "passaggi di vettura fra conducenti"


def _tile_cambi(d: dict, st: dict, cs: dict) -> tuple:
    """Il riquadro dei cambi in linea. Ogni cambio sta in due turni (chi lascia
    e chi prende): la somma dei cambi dei turni li conta due volte. Si contano
    i cambi della vettura (handovers_del_piano), come nello schema 6.3; senza,
    il conto del riepilogo del calcolo, o la metà della somma."""
    if handovers_del_piano(d) is not None:
        cambi = cambi_del_piano(d)
        linea = sum(1 for c in cambi if not c["deposito"])
        dep = len(cambi) - linea
        sotto = _handover_modes_text(cs.get("handoverModes"))
        if dep:
            sotto = (f"{dep} in deposito · " + sotto) if sotto else f"{dep} in deposito"
        return ("Cambi in linea", fmt_n(linea), sotto)
    if cs.get("totalCambi") is not None:
        return ("Cambi in linea", fmt_n(cs.get("totalCambi")), _handover_modes_text(cs.get("handoverModes")))
    return ("Cambi in linea", fmt_n((st["cambi"] + 1) // 2), _handover_modes_text(cs.get("handoverModes")))


def render_crew(d: dict) -> str:
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    cs = g(d, "final", "crew", "summary", default={}) or {}
    p = g(d, "final", "params", default={}) or {}
    out = [section("guida", "6. Turni guida")]
    if not ds:
        out.append(para("<i>Turni guida non presenti nel dossier.</i>"))
        return "".join(out)
    st = crew_stats(ds)
    rules = p.get("shiftRules") or {}
    int_max = int(g(rules, "intero", "maxNastro", default=435) or 435)
    tiles = [("Turni", fmt_n(len(ds)), " · ".join(f'{st["byType"].get(k, 0)} {DUTY_TYPE_LABEL[k].lower()}' for k in DUTY_TYPE_ORDER if st["byType"].get(k))),
             ("Lavoro medio", hm(sum(st["work"]) / len(st["work"])), f'min {hm(min(st["work"]))} · max {hm(max(st["work"]))}'),
             ("Nastro medio", hm(sum(st["nastro"]) / len(st["nastro"])), f'min {hm(min(st["nastro"]))} · max {hm(max(st["nastro"]))}'),
             _tile_cambi(d, st, cs),
             ("Tetti per tipo", _pct_caps_value(cs.get("pctCaps")), _pct_caps_text(cs.get("pctCaps"))),
             ("Violazioni", fmt_n(st["violations"]), f'{st["warnings"]} avvisi')]
    if cs.get("companyCarsMaxSimultaneous") is not None:
        _conf = cs.get("companyCarsConflicts") or 0
        tiles.append(("Auto aziendali (picco)", fmt_n(cs.get("companyCarsMaxSimultaneous")),
                      (f'tetto {p.get("companyCars")}' if p.get("companyCars") is not None else "") + (f" · {_conf} viaggi senza auto" if _conf else "")))
    out.append(rc.kpi_row(tiles))
    out.append("<h3>6.1 Struttura</h3>")
    ncat = [DUTY_TYPE_LABEL[k] for k in DUTY_TYPE_ORDER if st["byType"].get(k)]
    out.append(rc.columns(ncat, [("turni", [st["byType"].get(k, 0) for k in DUTY_TYPE_ORDER if st["byType"].get(k)])], "Turni per tipo", unit="turni", height=220))
    out.append(rc.histogram(st["nastro"], "Distribuzione del nastro", 240, 30, 14, subtitle="Turni per fascia di nastro (classi di 30 minuti).",
                            label=lambda lo, hi: hm(lo), marker=int_max, marker_label="nastro max intero"))
    out.append(rc.histogram(st["work"], "Distribuzione del lavoro", 240, 30, 14, subtitle="Turni per fascia di lavoro pagato (classi di 30 minuti).",
                            label=lambda lo, hi: hm(lo), marker=int(g(rules, "intero", "maxLavoro", default=435) or 435), marker_label="lavoro max intero"))
    if st["interruptions"]:
        out.append(rc.histogram(st["interruptions"], "Interruzioni dei turni a due riprese", 60, 30, 10, subtitle="Stacco fra i due pezzi (semiunici e spezzati).", label=lambda lo, hi: hm(lo)))
    out.append("<h3>6.2 Diagramma dei turni guida</h3>")
    rows = duty_gantt_rows(sorted(ds, key=lambda x: (DUTY_TYPE_ORDER.index(x.get("type")) if x.get("type") in DUTY_TYPE_ORDER else 9, int(x.get("nastroStartMin") or 0))))
    out.append(rc.gantt(rows, "Diagramma tempo-turno", subtitle="Ogni riga è un turno guida; le corse portano la linea, la linea sottile grigia è l'interruzione, il viola l'uso dell'auto aziendale.",
                        width=940, row_h=13))
    labels, counts = cars_timeline(ds)
    if labels and any(counts):
        out.append(rc.lines(labels, [("viaggi in corso", counts)], "Viaggi dell'auto aziendale per ora", unit="viaggi",
                            subtitle="Consegne e ritiri di conducenti in viaggio contemporaneamente (picco entro l'ora); il picco di AUTO impegnate è il valore riportato in testa al capitolo."))
    out.append(render_cambi(d))
    out.append("<h3>6.4 Verifiche normative</h3>")
    if st["violations"]:
        out.append(table(["Violazione", "n."], [(k, v) for k, v in st["violationMsgs"].most_common()], numeric_from=1))
    else:
        out.append(para('<span class="ok">Nessuna violazione delle regole di struttura.</span>'))
    if st["warnings"]:
        out.append(table(["Avviso (non bloccante)", "n."], [(k, v) for k, v in st["warningMsgs"].most_common()], numeric_from=1))
    out.append("<h3>6.5 Elenco dei turni</h3>")
    rows = []
    for x in sorted(ds, key=lambda x: (DUTY_TYPE_ORDER.index(x.get("type")) if x.get("type") in DUTY_TYPE_ORDER else 9, x.get("driverId") or "")):
        pieces = x.get("riprese") or []
        # orari di SERVIZIO del pezzo (presa in carico → rilascio del bus); i
        # confini di nastro comprendono pre-turno e trasferimenti in auto
        desc = " | ".join(f'{(pc.get("vehicleIds") or ["?"])[0]} {hm(piece_service_bounds(pc)[0])}–{hm(piece_service_bounds(pc)[1])} '
                          f'{",".join(dict.fromkeys(t.get("routeName") or "" for t in (pc.get("trips") or [])))}' for pc in pieces)
        viol = len((x.get("bdsValidation") or {}).get("violations") or [])
        rows.append((x.get("driverId"), x.get("type"), hm(x.get("nastroMin")), hm(x.get("workMin")),
                     f'{x.get("interruptionMin")}′' if x.get("interruptionMin") else "–", fmt_n(x.get("cambiCount") or 0),
                     fmt_eur(x.get("costEuro"), 0), ("✗ " + str(viol)) if viol else "✓", desc))
    out.append(table(["Turno", "Tipo", "Nastro", "Lavoro", "Interr.", "Cambi", "Costo", "Norma", "Pezzi (vettura, orario, linee)"], rows, numeric_from=2))
    out.append(tabella_carico(d))
    return "".join(out)


_ARRIVO = {"car": "auto aziendale", "walk": "a piedi"}


def handovers_del_piano(d: dict) -> list | None:
    """I cambi di vettura fra due turni guida, nella forma del calcolo
    (final.crew.handovers). Il server consegnava il risultato dei turni guida
    senza quell'elenco, e i turni salvati cosi' lo hanno perso: ogni turno pero'
    porta i suoi cambi (driverShifts[].handovers, con ruolo e collega), e da li'
    si ricostruiscono, uno per coppia di turni. None: il dossier non dice
    niente dei cambi (meglio dirlo che scrivere «nessun cambio»)."""
    crew = g(d, "final", "crew", default=None)
    if not isinstance(crew, dict):
        return None
    elenco = crew.get("handovers")
    if isinstance(elenco, list) and elenco:
        return elenco
    ds = [x for x in (crew.get("driverShifts") or []) if isinstance(x, dict)]
    if any(isinstance(x.get("handovers"), list) for x in ds):
        cambi: dict[tuple, dict] = {}
        for duty in ds:
            io = duty.get("driverId")
            for h in duty.get("handovers") or []:
                if not isinstance(h, dict) or h.get("atMin") is None or h.get("role") not in ("outgoing", "incoming"):
                    continue
                esce = h["role"] == "outgoing"
                lascia, prende = (io, h.get("otherDriver")) if esce else (h.get("otherDriver"), io)
                k = (str(h.get("vehicleId")), int(h["atMin"]), str(lascia), str(prende))
                c = cambi.setdefault(k, {
                    "vehicleId": h.get("vehicleId"), "atMin": int(h["atMin"]), "takenMin": h.get("takenMin"),
                    "atStop": h.get("atStop"), "cluster": h.get("cluster"), "clusterName": h.get("clusterName"),
                    "outgoingDriver": lascia, "incomingDriver": prende, "kind": h.get("kind") or "inline",
                    "unattendedMin": h.get("unattendedMin") or 0})
                c["outgoingMode" if esce else "incomingMode"] = h.get("mode")
        return list(cambi.values())
    if isinstance(elenco, list):
        # elenco vuoto e turni senza i loro cambi: vale solo se il riepilogo non ne conta
        return [] if not int(g(crew, "summary", "totalCambi", default=0) or 0) else None
    return None


def cambi_del_piano(d: dict) -> list[dict]:
    """I cambi della vettura fra due turni guida (handovers_del_piano), in
    ordine di ora e numerati: il numero e' quello dello schema."""
    out = []
    for h in handovers_del_piano(d) or []:
        if not isinstance(h, dict) or h.get("atMin") is None:
            continue
        at = int(h.get("atMin") or 0)
        presa = int(h["takenMin"]) if h.get("takenMin") is not None else at
        out.append({"vettura": str(h.get("vehicleId") or "?"), "at": at, "presa": max(at, presa),
                    "luogo": h.get("clusterName") or h.get("atStop") or "–",
                    "lascia": h.get("outgoingDriver") or "–", "prende": h.get("incomingDriver") or "–",
                    "deposito": h.get("kind") == "depot",
                    "arriva": _ARRIVO.get(h.get("incomingMode") or "", "–"),
                    "riparte": _ARRIVO.get(h.get("outgoingMode") or "", "–"),
                    "ferma": int(h.get("unattendedMin") or 0)})
    out.sort(key=lambda c: (c["at"], c["vettura"]))
    for i, c in enumerate(out, 1):
        c["n"] = i
    return out


def righe_schema_cambi(d: dict) -> list[dict]:
    """Una riga per vettura: il turno macchina sullo sfondo e, sopra, i tratti
    di ogni turno guida che la porta (dalle riprese: corse consecutive sulla
    stessa vettura fanno un tratto solo)."""
    vs = g(d, "final", "vsp", "vehicleShifts", default=[]) or []
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    tratti: dict[str, list[dict]] = defaultdict(list)
    for duty in ds:
        codice = duty.get("driverId") or "?"
        for pc in duty.get("riprese") or []:
            base = (pc.get("vehicleIds") or [None])[0]
            corrente = None
            for t in pc.get("trips") or []:
                if t.get("departureMin") is None or t.get("arrivalMin") is None:
                    continue
                v = str(t.get("vehicleId") or base or "?")
                a, b = int(t["departureMin"]), int(t["arrivalMin"])
                if corrente and corrente["vettura"] == v:
                    corrente["end"] = max(corrente["end"], b)
                else:
                    corrente = {"vettura": v, "start": a, "end": b, "duty": codice}
                    tratti[v].append(corrente)
    for v, lista in tratti.items():
        for sg in lista:
            sg["text"] = f'{sg["duty"]} sulla vettura {v}: {hm(sg["start"])}–{hm(sg["end"])}'
    ordine = [str(v.get("vehicleId")) for v in vs if v.get("vehicleId") is not None]
    ordine += sorted(k for k in tratti if k not in ordine)
    turno = {str(v.get("vehicleId")): v for v in vs}
    righe = []
    for v in ordine:
        sh = turno.get(v) or {}
        span = ((int(sh["startMin"]), int(sh["endMin"]))
                if sh.get("startMin") is not None and sh.get("endMin") is not None else None)
        righe.append({"label": v, "span": span, "segments": tratti.get(v, [])})
    return righe


def render_cambi(d: dict) -> str:
    """6.3 Cambi in linea: dove e quando una vettura passa da un conducente
    all'altro, come arriva chi prende e come riparte chi lascia, e quanto la
    vettura resta ferma senza nessuno. Lo schema li mette sulla giornata di
    ogni vettura; la tabella li elenca col numero dello schema."""
    out = ["<h3>6.3 Cambi in linea</h3>"]
    if handovers_del_piano(d) is None:
        out.append(para("<i>Il dossier non porta i cambi in linea: lo schema non si può disegnare.</i>"))
        return "".join(out)
    cambi = cambi_del_piano(d)
    if not cambi:
        out.append(para("Nessun cambio: ogni vettura resta allo stesso conducente per tutta la ripresa."))
        return "".join(out)
    in_linea = [c for c in cambi if not c["deposito"]]
    in_dep = [c for c in cambi if c["deposito"]]
    fermi = [c for c in cambi if c["ferma"] > 0]
    piedi = sum(1 for c in in_linea if c["arriva"] == "a piedi")
    testo = (f'Il piano ha <b>{len(cambi)} cambi</b>: {len(in_linea)} in linea e {len(in_dep)} in deposito. '
             f'Nei cambi in linea chi prende la vettura arriva a piedi {piedi} volte e con l\'auto aziendale {len(in_linea) - piedi}.')
    if fermi:
        testo += (f' In {len(fermi)} cambi la vettura resta ferma senza conducente, al massimo '
                  f'{max(c["ferma"] for c in fermi)}′.')
    else:
        testo += " In nessun cambio la vettura resta senza conducente: chi prende arriva prima che l\'altro scenda."
    out.append(para(testo))
    per_luogo: dict[str, Counter] = defaultdict(Counter)
    for c in cambi:
        k = per_luogo[c["luogo"]]
        k["deposito" if c["deposito"] else "linea"] += 1
        if not c["deposito"]:
            k["piedi" if c["arriva"] == "a piedi" else "auto"] += 1
        k["ferma"] = max(k["ferma"], c["ferma"])
    righe_luogo = sorted(per_luogo.items(), key=lambda kv: (-(kv[1]["linea"] + kv[1]["deposito"]), kv[0]))
    out.append(table(["Luogo", "In linea", "In deposito", "Arriva a piedi", "Arriva in auto", "Vettura ferma (max)"],
                     [(lg, k["linea"], k["deposito"], k["piedi"], k["auto"], f'{k["ferma"]}′' if k["ferma"] else "–")
                      for lg, k in righe_luogo], numeric_from=1))
    markers = [{"row": c["vettura"], "at": c["at"], "until": c["presa"] if c["ferma"] > 0 else None, "n": c["n"],
                "depot": c["deposito"],
                "text": f'{c["n"]}. {hm(c["at"])} {c["luogo"]}: {c["lascia"]} → {c["prende"]}'} for c in cambi]
    out.append(rc.schema_cambi(righe_schema_cambi(d), markers, "Schema dei cambi in linea",
                               subtitle="Ogni riga è una vettura nella giornata: i tratti colorati sono i turni guida che la portano, "
                                        "col loro codice; i segni numerati i cambi, che la tabella sotto racconta uno per uno."))
    out.append(table(["N.", "Ora", "Vettura", "Luogo", "Lascia", "Prende", "Chi prende arriva", "Chi lascia riparte", "Vettura ferma"],
                     [(c["n"], hm(c["at"]), c["vettura"],
                       str(c["luogo"]) if (not c["deposito"] or "deposito" in str(c["luogo"]).lower())
                       else f'deposito · {c["luogo"]}',
                       c["lascia"], c["prende"], "in deposito" if c["deposito"] else c["arriva"],
                       "in deposito" if c["deposito"] else c["riparte"],
                       f'{c["ferma"]}′ ({hm(c["at"])}–{hm(c["presa"])})' if c["ferma"] else "–") for c in cambi],
                     numeric_from=9))
    if in_dep:
        # I fogli turno non li scrivono: in deposito le vetture le assegna la
        # centrale operativa, che li trova qui in ordine di ora.
        out.append("<h4>Passaggi di vettura in deposito, per la centrale operativa</h4>")
        quanti = "il passaggio in deposito" if len(in_dep) == 1 else f"i {len(in_dep)} passaggi in deposito"
        out.append(para(f'I fogli turno dei conducenti non riportano {quanti}: lì '
                        'l\'assegnazione delle vetture spetta alla centrale operativa. Per ogni vettura: chi la '
                        'riporta e a che ora, chi la riprende e quando.'))
        out.append(table(["Vettura", "Rientra alle", "Riportata da", "Ripresa alle", "Ripresa da", "In deposito"],
                         [(c["vettura"], hm(c["at"]), c["lascia"], hm(c["presa"]), c["prende"],
                           _durata_riserva(c["presa"] - c["at"]) if c["presa"] > c["at"] else "–")
                          for c in sorted(in_dep, key=lambda c: (c["at"], c["vettura"]))], numeric_from=5))
    return "".join(out)


def unit_cost_table(params: dict) -> list[dict]:
    """Valori unitari in uso: default del motore (cost_model / optimizer_common)
    sovrascritti da ciò che lo scenario ha registrato. Ogni riga dichiara la fonte."""
    rows: list[dict] = []
    prov = params.get("provenance") or {}
    # ── conducenti ──
    try:
        from cost_model import CostRates
        cr_cfg = {"costRates": params.get("costRates")} if params.get("costRates") else {}
        rates = CostRates.from_config(cr_cfg)
        src_c = "scenario" if params.get("costRates") else prov.get("crewConfig") or "default del motore"
        for label, val, unit in (("Tariffa oraria conducente", rates.hourly_rate, "€/h"),
                                 ("Moltiplicatore straordinario", rates.overtime_multiplier, "×"),
                                 ("Supplemento (costo fisso)", rates.supplemento_fixed, "€"),
                                 ("Costo giornaliero conducente aggiuntivo", rates.extra_driver_daily, "€/giorno"),
                                 ("Costo giornaliero supplemento", rates.supplemento_daily, "€/giorno"),
                                 ("Quota pagata dell'attesa al capolinea", rates.idle_rate_fraction, "× tariffa"),
                                 ("Quota pagata dell'interruzione", rates.interruption_rate_fraction, "× tariffa"),
                                 ("Quota pagata del pre-turno", rates.pre_turno_rate_fraction, "× tariffa"),
                                 ("Quota pagata del trasferimento", rates.transfer_rate_fraction, "× tariffa"),
                                 ("Auto aziendale per utilizzo", rates.company_car_per_use, "€"),
                                 ("Taxi: base / km / minuto di attesa", f"{rates.taxi_base} / {rates.taxi_per_km} / {rates.taxi_per_min_wait}", "€"),
                                 ("Costo gestionale per cambio in linea", rates.cambio_overhead, "€"),
                                 ("Lavoro obiettivo per turno", f"{rates.target_work_min}–{rates.target_work_max}", "min")):
            rows.append({"label": label, "value": val, "unit": unit, "source": src_c})
    except Exception:  # noqa: BLE001 — la relazione non deve cadere per il modulo costi
        pass
    # ── vetture ──
    try:
        from optimizer_common import VehicleCostRates
        vc = params.get("vehicleCosts") or {}
        vr = VehicleCostRates.from_config({"vehicleCosts": vc}) if vc and hasattr(VehicleCostRates, "from_config") else VehicleCostRates()
        src_v = "scenario" if vc else prov.get("vehicleCosts") or "default del motore"
        fixed = getattr(vr, "fixed_daily", {}) or {}
        skm = getattr(vr, "per_service_km", {}) or {}
        dkm = getattr(vr, "per_deadhead_km", {}) or {}
        for vt in sorted(set(fixed) | set(skm) | set(dkm)):
            rows.append({"label": f"Vettura {vt}: fisso giornaliero / km di linea / km a vuoto",
                         "value": f"{fixed.get(vt, '–')} / {skm.get(vt, '–')} / {dkm.get(vt, '–')}", "unit": "€/giorno · €/km · €/km", "source": src_v})
        for label, attr, unit in (("Attesa vettura al capolinea", "idle_per_min", "€/min"), ("Attesa lunga (oltre soglia)", "long_idle_per_min", "€/min"),
                                  ("Rientro intermedio in deposito", "per_depot_return", "€"), ("Nastro vettura obiettivo", "target_shift_duration", "min")):
            if hasattr(vr, attr):
                rows.append({"label": label, "value": getattr(vr, attr), "unit": unit, "source": src_v})
    except Exception:  # noqa: BLE001
        pass
    vcsp = params.get("vcsp") or {}
    rows.append({"label": "Ombra per turno guida (selezione VCSP)", "value": vcsp.get("dutyShadowEur", 200), "unit": "€/turno", "source": "parametro VCSP"})
    rows.append({"label": "Ombra per violazione normativa (selezione VCSP)", "value": vcsp.get("violationShadowEur", 100), "unit": "€/violazione", "source": "parametro VCSP"})
    rows.append({"label": "Disturbo all'orario (sonda)", "value": vcsp.get("shiftPenaltyEur", 1), "unit": "€ per corsa·minuto", "source": "parametro VCSP"})
    return rows


def segno_min(v) -> str:
    """Uno spostamento d'orario col segno davanti: «+7′», «−14′», «0′»."""
    try:
        n = int(round(float(v)))
    except (TypeError, ValueError):
        return "–"
    return f"{'+' if n > 0 else ('−' if n < 0 else '')}{abs(n)}′"


MOTIVO_RIFIUTO = {
    "vsp": "i mezzi non migliorano",
    "crew": "il guadagno sui mezzi lo mangia il lato guida",
    "violazioni": "porterebbe violazioni in più: non si compra a nessun prezzo",
    "coincidenza:flessibilitaInsufficiente": "romperebbe una coincidenza e le corse vicine non hanno flessibilità per seguirlo",
    "coincidenza:catenaTroppoLunga": "romperebbe una coincidenza e la catena da trascinare è troppo lunga",
    "coincidenza:deltaInConflitto": "romperebbe una coincidenza e i due spostamenti si contraddicono",
    "coincidenza:corsaSconosciuta": "romperebbe una coincidenza su una corsa non riconosciuta",
    "macchina": "il ritorno partirebbe prima dell'arrivo dell'andata",
}


def _fb_termometro(f: dict) -> dict:
    """Legge una riga del termometro del ciclo da QUALUNQUE delle due forme.

    Il dossier della relazione porta il feedback grezzo come esce dal motore
    (`afterRound`, `ancora` come oggetto, `distanzaDalPrecedenteEur`); la
    rotta del cruscotto lo appiattisce prima di mostrarlo (`dopoRound`,
    `ancora` come numero, `spostamentoEur`). Qui si accettano entrambe: la
    relazione non deve rompersi a seconda di chi gliel'ha passata."""
    anc = f.get("ancora")
    anc_dict = anc if isinstance(anc, dict) else {}
    giunti = f.get("giunti") if isinstance(f.get("giunti"), dict) else {}
    return {
        "dopoRound": f.get("dopoRound") if f.get("dopoRound") is not None else f.get("afterRound"),
        "ancoraRound": anc_dict.get("round") if anc_dict else (anc if not isinstance(anc, dict) else None),
        "modo": f.get("modo") or anc_dict.get("modo") or "",
        "cambiInRegola": anc_dict.get("cambiInRegola"),
        "blocchi": (f.get("blocchiPenalizzati") if f.get("blocchiPenalizzati") is not None
                    else f.get("blocksPenalized")),
        "archiInVigore": f.get("archiInVigore"),
        "massaEur": f.get("massaPenalitaEur"),
        "spostamentoEur": (f.get("spostamentoEur") if f.get("spostamentoEur") is not None
                           else f.get("distanzaDalPrecedenteEur")),
        "escalation": (f.get("escalationGiunti") if f.get("escalationGiunti") is not None
                       else giunti.get("escalation")),
    }


def render_ciclo(d: dict) -> str:
    """7 — IL CICLO INTEGRATO: come turni macchina e turni guida sono stati
    decisi INSIEME, e non uno dopo l'altro.

    È il capitolo che spiega perché questo piano è quello che è: quanti giri
    ha fatto il ciclo, come il dolore del lato guida è tornato indietro ai
    mezzi, che cosa la sonda ha provato a spostare e che cosa ha imparato."""
    v = g(d, "final", "vcsp", default=None)
    out = [section("ciclo", "7. Il ciclo integrato")]
    if not isinstance(v, dict) or not v:
        out.append(para("<i>Piano prodotto senza il ciclo integrato: turni macchina e turni guida "
                        "sono stati risolti in sequenza, senza retroazione.</i>"))
        return "".join(out)

    rounds = [r for r in (v.get("rounds") or []) if isinstance(r, dict)]
    best = v.get("selectedRound") or v.get("bestRound")
    if turni_ricalcolati(d):
        doc = turni_del_documento(d)
        out.append(f'<div class="callout">Questo capitolo racconta il giro che ha deciso i <b>turni macchina</b>. '
                   f'I turni guida del documento non sono quelli del giro: sono stati ricalcolati dopo, sugli stessi '
                   f'turni macchina ({fmt_n(doc["duties"])} turni: {_composizione(doc["byType"])}). '
                   f'I turni guida che compaiono qui sotto, giro per giro, sono quelli che il ciclo aveva trovato.</div>')
    out.append(para(
        "Il ciclo risolve i turni macchina, taglia i turni guida su quei blocchi, misura dove il lato "
        "guida ha sofferto e rimanda quel dolore indietro ai mezzi come un prezzo sui singoli "
        "collegamenti fra corsa e corsa. Il giro dopo il solver evita di ricomporre gli accostamenti "
        "che il lato guida non sa tagliare. Si ferma quando smette di migliorare."))

    cic = v.get("ciclo") if isinstance(v.get("ciclo"), dict) else None
    if cic:
        _anc = {"best": "sul giro migliore fin qui", "last": "sul giro appena fatto"}.get(
            str(cic.get("ancora") or ""), f'su {cic.get("ancora") or "un giro non dichiarato"}')
        voci = [f'il prezzo nuovo entra in vigore per <b>{fmt_n((cic.get("passo") or 0) * 100)} %</b>, '
                f'il resto resta quello del giro prima']
        voci.append(f'il dolore si misura <b>{_anc}</b>')
        voci.append("i mezzi ripartono dalle catene del piano migliore"
                    if cic.get("seme") else "ogni giro riparte da zero")
        if cic.get("pazienza"):
            voci.append(f'ci si ferma dopo <b>{fmt_n(cic.get("pazienza"))}</b> giri senza progresso')
        voci.append("ogni proposta della sonda è verificata con un calcolo di controllo"
                    if cic.get("controllo") else "le proposte della sonda non sono state ricontrollate")
        out.append(para("<b>Le regole d'ingaggio di questo ciclo:</b> " + "; ".join(voci) + "."))

    if rounds:
        out.append("<h3>7.1 I giri del ciclo</h3>")
        righe = []
        for r in rounds:
            marca = " ← scelto" if r.get("round") == best else (" · sonda" if r.get("probe") else "")
            righe.append((f'{fmt_n(r.get("round"))}{marca}', fmt_n(r.get("vehicles")), fmt_n(r.get("duties")),
                          fmt_n(r.get("supplementi") or 0), fmt_n(r.get("bdsViolations") or 0),
                          fmt_eur(r.get("totalCostEur")), fmt_eur(r.get("shadowPenaltyEur") or 0),
                          fmt_eur(r.get("selectionScoreEur"))))
        out.append(table(["Giro", "Vetture", "Turni", "Suppl.", "Violazioni", "Costo", "di cui ombra", "Punteggio"],
                         righe, numeric_from=1))
        out.append(para('<span class="small">Il piano scelto non è il più economico: è il primo fra quelli che '
                        'non rompono nessuna regola. Le violazioni vengono prima del punteggio, sempre — un piano '
                        'che rompe una regola non è un piano peggiore, non è un piano. La colonna «di cui ombra» '
                        'dice quanto del costo erano penalità inventate dal motore, già tolte dal costo.</span>'))
        if len(rounds) > 1:
            etichette = [str(r.get("round")) for r in rounds]
            out.append(rc.lines(etichette,
                                [("vetture", [float(r.get("vehicles") or 0) for r in rounds]),
                                 ("turni guida", [float(r.get("duties") or 0) for r in rounds])],
                                "Vetture e turni guida, giro per giro",
                                subtitle="Lo stesso orario risolto più volte: ogni giro riceve il segnale del precedente."))

    fb = [f for f in (v.get("feedback") or []) if isinstance(f, dict)]
    if fb:
        out.append("<h3>7.2 Come il segnale si è mosso</h3>")
        out.append(para(
            "Il termometro del ciclo. La «massa» è quanto pesano in tutto le penalità in vigore; lo "
            "«spostamento» è di quanto sono cambiate rispetto al giro prima. Se lo spostamento non cala, "
            "il solver dei mezzi sta inseguendo un bersaglio che salta, e nessun giro può migliorare il "
            "precedente."))
        righe = []
        for f in fb:
            t = _fb_termometro(f)
            righe.append((fmt_n(t["dopoRound"]), fmt_n(t["ancoraRound"]), t["modo"],
                          fmt_n(t["blocchi"]), fmt_n(t["archiInVigore"]),
                          fmt_eur(t["massaEur"]), fmt_eur(t["spostamentoEur"]),
                          f'×{fmt_n(t["escalation"] or 1, 2)}'))
        out.append(table(["Dopo il giro", "Calcolato sul giro", "Ancora", "Blocchi", "Archi in vigore",
                          "Massa", "Spostamento", "Pressione sui cambi"], righe, numeric_from=1))

    out.append(render_sonda(v))
    return "".join(out)


def render_sonda(v: dict) -> str:
    """7.3 — LA SONDA: gli spostamenti di orario provati, e che cosa ha imparato."""
    pr = v.get("probe") if isinstance(v.get("probe"), dict) else None
    if not pr:
        return ""
    out = ["<h3>7.3 La sonda: spostare corse per salvare un turno</h3>"]
    out.append(para(
        "L'ultimo passo. Quando i mezzi e i turni non si incastrano, invece di rassegnarsi la sonda "
        "prova a spostare qualche corsa di pochi minuti — solo dentro la flessibilità che l'azienda "
        "ha dichiarato su quella linea — e verifica ogni proposta con un ricalcolo vero. Non propone "
        "nulla che rompa una coincidenza riconosciuta."))
    acc = [a for a in (pr.get("accepted") or []) if isinstance(a, dict)]
    tiles = [("Corse spostate", fmt_n(pr.get("shiftedTrips") or 0), f'{fmt_n(pr.get("shiftedTripMin") or 0)} minuti in tutto'),
             ("Proposte accettate", fmt_n(len(acc)), f'su {fmt_n(pr.get("probesRun") or 0)} verificate'),
             ("Disturbo all'orario", fmt_eur(pr.get("disruptionEur") or 0),
              f'{fmt_eur(pr.get("shiftPenaltyEurPerTripMin") or 1, 2)} per corsa·minuto')]
    ctrl = pr.get("controllo") if isinstance(pr.get("controllo"), dict) else None
    if ctrl and ctrl.get("vetture"):
        vv = ctrl.get("vetture") or {}
        tiles.append(("Controllo", f'{fmt_n(vv.get("controllo"))} contro {fmt_n(vv.get("round"))}',
                      "stesso calcolo senza spostare niente"))
    out.append(rc.kpi_row(tiles))
    if ctrl:
        out.append(para(
            "<b>Il controllo.</b> Prima di misurare qualunque proposta la sonda rifà il calcolo <i>senza</i> "
            "spostare niente, con le stesse impostazioni. Serve a non attribuire a una corsa spostata un "
            "guadagno che era solo del solver: " +
            ("il calcolo di riferimento resta quello del giro." if ctrl.get("riferimento") == "round"
             else "il calcolo di controllo ha fatto meglio del giro, ed è diventato il riferimento.")))
    if acc:
        righe = []
        for a in acc:
            dove = ", ".join(f'{x.get("routeName")} {segno_min(x.get("deltaMin"))} ({fmt_n(x.get("trips"))} corse)'
                             for x in (a.get("shiftsByRoute") or [])[:6])
            pr_b, pr_a = a.get("before") or {}, a.get("after") or {}
            righe.append((a.get("kind") or "", dove or "–",
                          f'{fmt_n(pr_b.get("vehicles"))} → {fmt_n(pr_a.get("vehicles"))}',
                          f'{fmt_n(pr_b.get("duties"))} → {fmt_n(pr_a.get("duties"))}',
                          f'{fmt_n(pr_b.get("bdsViolations"))} → {fmt_n(pr_a.get("bdsViolations"))}',
                          fmt_eur(a.get("disruptionEur") or 0)))
        out.append(para("<b>Spostamenti accettati.</b> Ognuno è stato verificato con un ricalcolo completo:"))
        out.append(table(["Tipo", "Corse spostate", "Vetture", "Turni", "Violazioni", "Disturbo"], righe, numeric_from=2))
    else:
        out.append(para("Nessuno spostamento è stato accettato: il piano regge senza toccare l'orario."))

    lez = [l for l in (pr.get("lezioni") or []) if isinstance(l, dict)]
    scartate = [l for l in lez if l.get("esito") == "scartato"]
    if scartate:
        from collections import Counter as _C
        per_motivo = _C(l.get("motivo") or "?" for l in scartate)
        out.append(para("<b>Perché le altre proposte non sono passate.</b>"))
        out.append(table(["Motivo", "Proposte"],
                         [(MOTIVO_RIFIUTO.get(k, k), fmt_n(n)) for k, n in per_motivo.most_common()],
                         numeric_from=1))
        linee = [l for l in scartate if l.get("route")]
        if linee:
            righe = [(str(l.get("route")), segno_min(l.get("deltaMin")),
                      MOTIVO_RIFIUTO.get(l.get("motivo") or "", l.get("motivo") or ""),
                      fmt_n(l.get("tentativi") or 1)) for l in linee[:14]]
            out.append(para('<span class="small">Le traslazioni di linea intera che il servizio suggeriva, e perché sono state scartate:</span>'))
            out.append(table(["Linea", "Spostamento", "Motivo", "Tentativi"], righe, numeric_from=1))

    mem = pr.get("memoria") if isinstance(pr.get("memoria"), dict) else None
    if mem and (mem.get("lezioniLette") or mem.get("giriLetti")):
        out.append(para(
            f'<b>La memoria.</b> Questo calcolo ha riletto {fmt_n(mem.get("lezioniLette"))} lezioni da '
            f'{fmt_n(mem.get("giriLetti"))} calcoli precedenti sullo stesso progetto e sulla stessa data: '
            f'{fmt_n(mem.get("ripresi"))} proposte che avevano funzionato sono state riprovate per prime, '
            f'{fmt_n(mem.get("rimandatiInCoda"))} che erano state bocciate sono finite in fondo alla coda. '
            "Mai per vietare: il piano cambia, e una proposta bocciata ieri può passare oggi."))
    elif mem:
        out.append(para('<span class="small">Nessuna lezione da calcoli precedenti: è il primo calcolo '
                        'su questo progetto e questa data.</span>'))
    return "".join(out)


def _attesa(x: dict) -> dict:
    """L'attesa di una relazione, comunque sia scritta.

    L'analisi delle coincidenze la porta come oggetto (`attesaMin`: min, max,
    mediana); qualche consumatore la vuole piatta. Si accettano entrambe, e
    quando manca si restituisce un oggetto vuoto invece di far esplodere il
    formattatore su una chiave assente."""
    a = x.get("attesaMin")
    if isinstance(a, dict):
        return a
    piatta = {"min": x.get("attesaMinMin", x.get("minWaitMin")),
              "max": x.get("attesaMaxMin", x.get("maxWaitMin")),
              "mediana": x.get("attesaMedianaMin", x.get("medianWaitMin"))}
    if isinstance(a, (int, float)) and piatta["min"] is None:
        piatta["min"] = a
    return piatta


def _minuti_da_ora(x) -> int | None:
    """I minuti dalla mezzanotte, comunque sia scritta l'ora.

    Il campo `passaggi` li porta gia' come numero; il vecchio `sample` aveva
    solo la stringa "08:12", e leggerla era l'unico modo perche' una relazione
    prodotta prima di questo cambiamento avesse comunque il suo diagramma."""
    if isinstance(x, (int, float)):
        return int(x)
    if isinstance(x, str) and ":" in x:
        try:
            pezzi = [int(v) for v in x.split(":")[:2]]
            return pezzi[0] * 60 + pezzi[1]
        except ValueError:
            return None
    return None


def render_nodi_coincidenza(esistenti: list, larghezza: int | None = None) -> str:
    """8.1 — CHI SI INCONTRA, E DOVE.

    Un elenco di relazioni riga per riga non fa vedere la struttura. Chi
    conosce la rete la descrive per NODO — «la 1/4 e la 44 in piazza e al
    capolinea nord», «la 2/6 con la 21/33 all'ospedale» — perche' il nodo e' il
    posto dove uno cambia e le linee sono quello che ci trova. Questo quadro
    e' organizzato cosi'."""
    per_nodo: dict = {}
    for c in esistenti:
        nodo = str(c.get("node") or "").strip()
        a, b = str(c.get("fromRoute") or ""), str(c.get("toRoute") or "")
        if not nodo or not a or not b:
            continue
        v = per_nodo.setdefault(nodo, {"linee": set(), "relazioni": [], "incontri": 0})
        v["linee"].update((a, b))
        v["incontri"] += int(c.get("occurrences") or 0)
        v["relazioni"].append((a, b, int(c.get("occurrences") or 0), _attesa(c).get("mediana")))
    if not per_nodo:
        return ""
    out = ["<h3>8.1 Dove si cambia, e fra quali linee</h3>"]
    out.append(para(
        "Il nodo è il posto dove si cambia; le linee sono quello che ci si trova. Questo quadro "
        "tiene insieme le due cose: per ogni nodo, quali linee vi si incontrano e quante volte "
        "al giorno. È il modo in cui la rete si legge davvero — «la 1/4 e la 44 a Piazza Cavour», "
        "non «relazione numero sette»."))
    righe = []
    for nodo, v in sorted(per_nodo.items(), key=lambda kv: -kv[1]["incontri"]):
        linee = sorted(v["linee"], key=ordine_di_linea)
        rel = sorted(v["relazioni"], key=lambda r: -r[2])
        dett = ", ".join(f'{a}→{b} ({fmt_n(n)}×, attesa {fmt_n(m)}′)' for a, b, n, m in rel[:5])
        if len(rel) > 5:
            dett += f' … e altre {fmt_n(len(rel) - 5)}'
        righe.append((nodo, ", ".join(linee), fmt_n(len(linee)), fmt_n(v["incontri"]), dett))
    out.append(table(["Nodo", "Linee che si incontrano", "Quante", "Incontri al giorno", "Relazioni"],
                     righe, numeric_from=2))
    if len(per_nodo) > 1:
        out.append(rc.bar_h([(n, v["incontri"]) for n, v in
                             sorted(per_nodo.items(), key=lambda kv: -kv[1]["incontri"])[:14]],
                            "Incontri al giorno, nodo per nodo", unit="incontri", **({"width": larghezza} if larghezza else {})))
    return "".join(out)


GRIGLIA_RIGHE_MAX = 20
RITMI_MAX = 12


def ordine_di_linea(nome) -> tuple:
    """Come si ordinano i nomi delle linee.

    In ordine alfabetico «24» viene prima di «3» e «1/4» prima di tutto: per
    chi legge un quadro orario e' sbagliato. Si ordina per il primo numero che
    compare nel nome, e a parita' per il nome intero."""
    import re as _re
    t = str(nome or "")
    m = _re.search(r"\d+", t)
    return (int(m.group(0)) if m else 10 ** 6, t)


def linee_scelte(d: dict) -> list:
    """Le linee che l'operatore ha chiesto di vedere, se le ha chieste."""
    v = g(d, "analisi", "coincidenze", "lineeScelte", default=None)
    if not isinstance(v, list):
        return []
    return [str(x).strip() for x in v if str(x or "").strip()]


def filtra_per_linee(voci: list, scelte: list) -> list:
    """SOLO le coincidenze fra le linee scelte: tutti e due i capi dentro.

    Dettato dall'operatore: «devo vedere coincidenze SOLO tra linee che
    seleziono». Chi spunta 3, 2/6 e 21/33 vuole vedere come si parlano quelle
    tre, non la 2/6 con la 11 e la 3 con la 31.

    Con UNA linea sola la regola darebbe sempre il vuoto — una relazione ha due
    capi — quindi in quel caso si tengono tutte le sue. Il capitolo lo dice."""
    if not scelte:
        return list(voci)
    s = {x for x in scelte}
    if len(s) == 1:
        return [v for v in voci
                if str(v.get("fromRoute") or "") in s or str(v.get("toRoute") or "") in s]
    return [v for v in voci
            if str(v.get("fromRoute") or "") in s and str(v.get("toRoute") or "") in s]


def escluse_per_un_capo(voci: list, scelte: list) -> dict:
    """Le relazioni lasciate fuori perche' UN capo e' su una linea non scelta,
    contate per quella linea.

    Serve a chiudere il cerchio che ha gia' fatto perdere un giro: l'operatore
    spunta tre linee, vede una relazione sola e non sa se il quadro non ne fa
    altre o se il filtro le ha tolte. Scrivere «altre cinque restano fuori: 7,
    11, 31» trasforma un dubbio in una decisione — le aggiunge o no."""
    if len(set(scelte)) < 2:
        return {}
    s = set(scelte)
    fuori: dict = {}
    for v in voci:
        a, b = str(v.get("fromRoute") or ""), str(v.get("toRoute") or "")
        dentro = [x for x in (a, b) if x in s]
        if len(dentro) != 1:
            continue                      # nessun capo dentro, o tutti e due
        altra = b if a in s else a
        if altra:
            fuori[altra] = fuori.get(altra, 0) + 1
    return fuori


def esito_per_linea(voci: list, scelte: list) -> list:
    """Che fine ha fatto OGNI linea scelta, una riga per una.

    Nasce da un giro perso: l'operatore spunta tre linee, nel capitolo ne vede
    due e il documento non dice niente della terza. Il filtro funzionava —
    quella linea non incontra nessuna delle altre due — ma «funziona» e «si
    capisce» sono due cose diverse, e la seconda e' quella che serve.

    Per ogni linea scelta: quante relazioni entrano nel capitolo, quante
    restano fuori e SU QUALI LINEE stanno i capi che le tengono fuori."""
    s = set(scelte)
    tenute = filtra_per_linee(voci, scelte)
    id_tenute = {id(v) for v in tenute}
    fuori = []
    for linea in dict.fromkeys(scelte):
        dentro, escluse, con = 0, 0, []
        for v in voci:
            a, b = str(v.get("fromRoute") or ""), str(v.get("toRoute") or "")
            if linea not in (a, b):
                continue
            if id(v) in id_tenute:
                dentro += 1
            else:
                escluse += 1
                altra = b if a == linea else a
                if altra and altra not in s and altra not in con:
                    con.append(altra)
        fuori.append({"linea": linea, "mostrate": dentro, "escluse": escluse,
                      "con": sorted(con, key=ordine_di_linea)})
    return fuori


def linee_senza_relazioni(voci: list, scelte: list) -> list:
    """Le linee spuntate che non compaiono in nessuna relazione.

    Vanno dette: una linea scelta che sparisce dal capitolo puo' voler dire due
    cose molto diverse — non fa coincidenze, oppure il suo nome nel quadro non
    e' quello che il riconoscitore ha visto — e senza scriverlo l'operatore non
    puo' distinguerle."""
    presenti = set()
    for v in voci:
        presenti.add(str(v.get("fromRoute") or ""))
        presenti.add(str(v.get("toRoute") or ""))
    return [x for x in dict.fromkeys(scelte) if x not in presenti]


def passaggi_di(c: dict) -> tuple:
    """I passaggi di una relazione, e da dove sono stati presi.

    Due produttori, due forme. `near_misses` emette `passaggi`: tutti gli
    incontri della giornata, col minuto in chiaro. `detect_coincidences` emette
    `sample`: tre campioni con l'ora come stringa. Il primo fa un disegno, il
    secondo fa tre punti — ma tre punti disegnati sono meglio di una figura che
    sparisce, e il documento deve dire quale dei due sta guardando.

    I passaggi escono normalizzati — `arrivoMin` e `attesaMin` sempre numerici —
    perche' chi disegna non deve sapere da quale dei due produttori arrivano:
    e' esattamente il malinteso che ha lasciato il capitolo senza figure.

    Ritorna (passaggi, completo): `completo` e' False quando sono campioni.
    """
    def _norm(p: dict) -> dict | None:
        m = _minuti_da_ora(p.get("arrivoMin"))
        if m is None:
            m = _minuti_da_ora(p.get("arrivo"))
        if m is None:
            return None
        att = _numero(p.get("attesaMin"))
        if att is None:
            part = _minuti_da_ora(p.get("partenzaMin"))
            if part is None:
                part = _minuti_da_ora(p.get("partenza"))
            att = (part - m) if part is not None else None
        return dict(p, arrivoMin=m, **({"attesaMin": att} if att is not None else {}))

    for chiave, completo in (("passaggi", True), ("sample", False)):
        voci = [_norm(p) for p in (c.get(chiave) or []) if isinstance(p, dict)]
        voci = [v for v in voci if v]
        if voci:
            return voci, completo
    return [], True


def _ore_dei_passaggi(c: dict) -> dict:
    """Quante coincidenze, ora per ora, in questa relazione."""
    ore: dict = {}
    for p in passaggi_di(c)[0]:
        m = _minuti_da_ora(p.get("arrivoMin"))
        if m is None:
            m = _minuti_da_ora(p.get("arrivo"))
        if m is None:
            continue
        ora = int(m) // 60
        ore[ora] = ore.get(ora, 0) + 1
    return ore


def _niente_disegno(titolo: str, quante: int, motivo: str) -> str:
    """Una figura che non si puo' fare lo dice, e dice perche'.

    E' gia' costato una volta: un capitolo senza disegni e nessun modo di
    sapere se mancava il dato, la chiave o il codice. Il silenzio e' il difetto,
    non la figura mancante."""
    return (f"<h3>{titolo}</h3>"
            + para(f'<i>Il disegno non è stato fatto: {esc(motivo)} '
                   f'({fmt_n(quante)} relazioni esaminate). Le relazioni restano '
                   f'nel quadro qui sotto, con i numeri e gli orari di campione.</i>'))


def tinte_dei_nodi(esistenti: list) -> dict:
    """Una tinta per nodo, decisa una volta sola per tutto il capitolo.

    Se la griglia di 8.2 e i disegni di 8.3 colorassero a modo loro, la stessa
    relazione avrebbe due colori diversi nella stessa pagina e la legenda non
    servirebbe a niente. I nodi con piu' incontri prendono le tinte per prime,
    cosi' le piu' distinguibili vanno dove si guarda di piu'."""
    peso: dict = {}
    for c in esistenti:
        nodo = str(c.get("node") or "").strip()
        if nodo:
            peso[nodo] = peso.get(nodo, 0) + int(c.get("occurrences") or 0)
    ordinati = sorted(peso, key=lambda n: (-peso[n], n))
    return {n: rc.SERIES[i % len(rc.SERIES)] for i, n in enumerate(ordinati)}


def _etichetta_relazione(c: dict) -> str:
    return f'{c.get("node") or "?"} · {c.get("fromRoute")} → {c.get("toRoute")}'


def render_coincidenze_quando(esistenti: list, larghezza: int | None = None) -> str:
    """8.2 — QUANDO si può cambiare, e quando no.

    La domanda di un capo movimento non e' «dove si incontrano le linee» ma «a
    che ora». Una riga per relazione, una colonna per ora, la casella piena
    quanto sono le coincidenze di quell'ora: il buco a meta' pomeriggio si vede
    a occhio, e nessun elenco lo fa vedere."""
    tinte = tinte_dei_nodi(esistenti)
    righe = []
    for c in esistenti:
        ore = _ore_dei_passaggi(c)
        if not ore:
            continue
        # il totale e' quello dichiarato dalla relazione: coi soli campioni la
        # somma delle caselle direbbe «tre» dove gli incontri sono dodici
        totale = int(c.get("occurrences") or 0) or sum(ore.values())
        nodo = str(c.get("node") or "").strip()
        righe.append({"label": _etichetta_relazione(c), "ore": ore, "totale": totale,
                      "nodo": nodo, "colore": tinte.get(nodo, rc.SERIES[0])})
    if not righe:
        return _niente_disegno("8.2 Quando si può cambiare", len(esistenti),
                               "nessuna relazione porta l'ora dell'incontro")
    righe.sort(key=lambda r: -r["totale"])
    tagliate = len(righe) - GRIGLIA_RIGHE_MAX
    su_campioni = sum(1 for c in esistenti if not passaggi_di(c)[1])
    avviso = ("" if su_campioni == 0 else
              f'Di {fmt_n(su_campioni)} relazioni il quadro porta solo il campione di tre '
              f'passaggi: la loro riga è parziale, il totale vero è nella colonna a destra. ')
    dis = rc.griglia_coincidenze(
        righe[:GRIGLIA_RIGHE_MAX], "Quando si può cambiare, ora per ora",
        subtitle="Una riga per relazione, una colonna per ora del giorno; la casella è tanto più "
                 "scura quante sono le coincidenze. Le caselle vuote sono le ore senza cambio.",
        note=avviso + (f'Le {fmt_n(GRIGLIA_RIGHE_MAX)} relazioni con più coincidenze; '
                       f'altre {fmt_n(tagliate)} restano nel libretto orario.' if tagliate > 0 else ""),
        **({"width": larghezza, "label_w": min(250, larghezza // 3)} if larghezza else {}))
    if not dis:
        return _niente_disegno("8.2 Quando si può cambiare", len(esistenti),
                               "la griglia non ha prodotto nessuna casella")
    return ("<h3>8.2 Quando si può cambiare</h3>"
            + para("Il quadro precedente dice <i>dove</i> si cambia. Questo dice <i>quando</i>: "
                   "una relazione con trenta coincidenze distribuite su tutto il giorno vale un'altra cosa "
                   "rispetto a una che le ha tutte in due ore del mattino, e il totale da solo non "
                   "distingue le due.")
            + dis)


def render_coincidenze_ritmo(d: dict, esistenti: list) -> str:
    """8.3 — QUANTO è buono ogni cambio.

    In orizzontale l'ora, in verticale i minuti di attesa, la fascia chiara e'
    la finestra utile. Un disegno per relazione, affiancati: si confrontano a
    colpo d'occhio senza rileggere i numeri."""
    co = g(d, "analisi", "coincidenze", default={}) or {}
    lo = _numero(co.get("attesaMinimaMin"))
    hi = _numero(co.get("sogliaAttesaMin"))
    finestra = (lo if lo is not None else 2, hi if hi is not None else 5)
    tinte = tinte_dei_nodi(esistenti)
    con_orari = [c for c in esistenti if passaggi_di(c)[0]]
    con_orari.sort(key=lambda c: -int(c.get("occurrences") or 0))
    pezzi, su_campioni = [], 0
    for c in con_orari[:RITMI_MAX]:
        a = _attesa(c)
        pg, completo = passaggi_di(c)
        dis = rc.ritmo_relazione(
            pg, _etichetta_relazione(c),
            subtitle=f'{fmt_n(c.get("occurrences"))} volte al giorno · attesa mediana '
                     f'{fmt_n(a.get("mediana"))}′'
                     + ("" if completo else f' · disegnati {fmt_n(len(pg))} passaggi di campione'),
            finestra=finestra,
            colore=tinte.get(str(c.get("node") or "").strip(), rc.SERIES[0]),
            # la legenda una volta sola: ripeterla dodici volte occuperebbe
            # piu' spazio dei disegni
            legenda=(len(pezzi) == 0))
        if dis:
            pezzi.append(dis)
            su_campioni += 0 if completo else 1
    if not pezzi:
        return _niente_disegno("8.3 Quanto è buono ogni cambio", len(esistenti),
                               "i passaggi non portano né l'ora dell'incontro né l'attesa")
    return ("<h3>8.3 Quanto è buono ogni cambio</h3>"
            + para(f'Per ogni relazione, un passaggio è un punto: in orizzontale l\'ora in cui si arriva, '
                   f'in verticale i minuti che si aspettano. La fascia chiara è la finestra utile '
                   f'({fmt_n(finestra[0])}–{fmt_n(finestra[1])} minuti). I punti sopra la fascia sono attese '
                   f'lunghe, quelli sotto sono cambi da prendere di corsa. Sono le '
                   f'<b>{fmt_n(len(pezzi))} relazioni</b> con più coincidenze.'
                   + ("" if su_campioni == 0 else
                      f' Di {fmt_n(su_campioni)} il quadro porta solo il campione di tre '
                      f'passaggi: il disegno mostra quelli, non la giornata intera.'))
            + f'<div class="griglia-mappe">{"".join(pezzi)}</div>')


def render_libretto(esistenti: list) -> str:
    """Il libretto orario delle linee in coincidenza.

    Per ogni relazione, i passaggi uno per uno: chi arriva, chi riparte, quanto
    si aspetta. E' il documento che un capo movimento legge davvero."""
    con_orari = [c for c in esistenti if passaggi_di(c)[0]]
    if not con_orari:
        return _niente_disegno("8.7 Il libretto orario delle coincidenze", len(esistenti),
                               "le relazioni non portano gli orari dei passaggi")
    out = ["<h3>8.7 Il libretto orario delle coincidenze</h3>"]
    out.append(para(
        "Per ogni relazione riconosciuta, i passaggi uno per uno: la corsa che arriva, quella che "
        "riparte, e i minuti di attesa fra le due. \u00c8 quello che serve al banco per verificare "
        "una coincidenza senza rifare i conti."))
    for c in con_orari:
        pg, completo = passaggi_di(c)
        a = _attesa(c)
        out.append(f'<h4>{esc(c.get("node") or "")} \u00b7 {esc(str(c.get("fromRoute")))} '
                   f'\u2192 {esc(str(c.get("toRoute")))}</h4>')
        # Il numero vero e' `occurrences`: quando il libretto e' troncato dal
        # cap, o e' il campione di tre, scrivere len(pg) farebbe dire «60» a
        # 8.7 e «84» a 8.4 per la stessa relazione, nella stessa pagina.
        n_veri = int(c.get("occurrences") or 0)
        quanti = (f'{fmt_n(len(pg))} passaggi al giorno'
                  if completo and n_veri <= len(pg) else
                  f'{fmt_n(n_veri or len(pg))} passaggi al giorno, di cui '
                  f'{fmt_n(len(pg))} qui sotto')
        out.append(para(f'<span class="small">{quanti}, attesa da '
                        f'{fmt_n(a.get("min"))} a {fmt_n(a.get("max"))} minuti '
                        f'(mediana {fmt_n(a.get("mediana"))}).</span>'))
        out.append(table(["Arrivo", "Riparte", "Attesa"],
                         [(x.get("arrivo") or "", x.get("partenza") or "",
                           f'{fmt_n(x.get("attesaMin"))}\u2032') for x in pg],
                         numeric_from=2))
    return "".join(out)


def render_coincidenze(d: dict) -> str:
    """8 — LE COINCIDENZE: che servizio produce questo orario.

    Un piano si giudica anche da quante relazioni fra linee l'orario realizza:
    due linee che si incontrano a un nodo con un'attesa abbastanza corta da
    cambiare mezzo, e abbastanza lunga da fare in tempo a scendere e salire."""
    co = g(d, "analisi", "coincidenze", default=None)
    out = [section("coincidenze", "8. Coincidenze fra linee")]
    if not isinstance(co, dict) or co.get("errore"):
        out.append(para(f'<i>Mappa delle coincidenze non disponibile: {esc((co or {}).get("errore") or "dato assente nel dossier")}.</i>'))
        return "".join(out)
    if "corse" in co and not int(co.get("corse") or 0) and not co.get("esistenti"):
        # zero corse esaminate non è «zero coincidenze»: la mappa non è stata calcolata
        _perche = co.get("nota") or "nessuna corsa del feed per la data del piano"
        out.append(para(f'<i>Mappa delle coincidenze non calcolata: {esc(str(_perche).rstrip("."))}. '
                        "Senza corse da esaminare il capitolo non può dire quali relazioni l'orario realizza; "
                        "non vuol dire che non ce ne siano.</i>"))
        return "".join(out)
    out.append(para(
        "Una coincidenza è due linee che si incontrano a un nodo con un'attesa dentro una finestra utile: "
        f'fra {fmt_n(co.get("attesaMinimaMin") or 2)} e {fmt_n(co.get("sogliaAttesaMin") or 5)} minuti — '
        "abbastanza per scendere e salire, non tanta da rendere inutile il cambio. Non sono dichiarate a mano: "
        "il sistema le riconosce dall'orario, e conta come relazione solo ciò che si ripete almeno "
        f'{fmt_n(co.get("minOccorrenze") or 3)} volte al giorno. Il conto include anche i passaggi in transito: '
        "una linea che passa a un capolinea altrui senza fermarsi fa coincidenza come una che ci parte."))
    if co.get("feedInVigore"):
        out.append(f'<div class="callout">Il feed con cui il giro ha lavorato non è più disponibile: la mappa è '
                   f'calcolata sull\'orario <b>in vigore oggi</b> nel progetto, per la stessa data. Se l\'orario è '
                   f'cambiato dopo il giro, le coincidenze sono quelle dell\'orario di oggi.</div>')
    esistenti = [x for x in (co.get("esistenti") or []) if isinstance(x, dict)]
    mancate = [x for x in (co.get("mancatePerPoco") or []) if isinstance(x, dict)]
    opp = [x for x in (co.get("opportunita") or []) if isinstance(x, dict)]
    # Le linee scelte in fase di esportazione: la rete intera in un capitolo solo
    # non si legge, e chi chiede la relazione sa quali relazioni gli interessano.
    scelte = linee_scelte(d)
    if scelte:
        tutte_e, tutte_m = len(esistenti), len(mancate)
        esito = esito_per_linea(esistenti, scelte)
        esistenti = filtra_per_linee(esistenti, scelte)
        mancate = filtra_per_linee(mancate, scelte)
        una_sola = len(set(scelte)) == 1
        regola = ("tutte le relazioni che la toccano, perché una relazione ha due capi e con una "
                  "linea sola il quadro resterebbe vuoto" if una_sola else
                  "<b>solo le relazioni fra queste linee</b>: tutti e due i capi dentro la scelta")
        compaiono = sum(1 for e in esito if e["mostrate"] > 0)
        out.append(para(
            f'<b>Questo capitolo è limitato alle linee scelte in fase di esportazione.</b> '
            f'Si tengono {regola}. Restano {fmt_n(len(esistenti))} relazioni realizzate su '
            f'{fmt_n(tutte_e)} e {fmt_n(len(mancate))} mancate per poco su {fmt_n(tutte_m)}; '
            f'delle {fmt_n(len(esito))} linee scelte ne compaiono <b>{fmt_n(compaiono)}</b>. '
            f'Il quadro qui sotto dice riga per riga il perché — una linea sparisce quando le sue '
            f'coincidenze sono tutte con linee che non hai spuntato.'))
        righe_esito = []
        for e in esito:
            if e["mostrate"] > 0:
                perche = "—"
            elif e["escluse"] > 0:
                perche = (f'le sue coincidenze sono solo con '
                          f'{esc(", ".join(e["con"]))}: spunta anche quella e riesporta')
            else:
                perche = "l'orario non le fa fare nessuna coincidenza"
            righe_esito.append((e["linea"], fmt_n(e["mostrate"]), fmt_n(e["escluse"]), perche))
        out.append(table(["Linea scelta", "Relazioni nel capitolo", "Lasciate fuori",
                          "Perché non compare"], righe_esito, numeric_from=1))
        out.append(para('<span class="small">Il dossier conserva comunque tutta la rete: '
                        'il taglio è del documento, non del dato.</span>'))
    out.append(rc.kpi_row([
        ("Relazioni realizzate", fmt_n(len(esistenti)), "l'orario le produce davvero"),
        ("Mancate per poco", fmt_n(len(mancate)), "attesa appena fuori finestra"),
        ("Occasioni di traslazione", fmt_n(len(opp)), "saldo positivo fra create e rotte"),
        ("Corse esaminate", fmt_n(co.get("corse") or 0), f'{fmt_n(co.get("corseConPassaggi") or 0)} con i passaggi intermedi'),
    ]))
    if esistenti:
        out.append(render_nodi_coincidenza(esistenti))
        out.append(render_coincidenze_quando(esistenti))
        out.append(render_coincidenze_ritmo(d, esistenti))
        out.append("<h3>8.4 Le relazioni che l'orario realizza</h3>")
        righe = []
        for x in esistenti:
            a = _attesa(x)
            righe.append((x.get("node") or "", f'{x.get("fromRoute")} → {x.get("toRoute")}',
                          fmt_n(x.get("occurrences")),
                          f'{fmt_n(a.get("min"))}–{fmt_n(a.get("max"))}′',
                          ", ".join(f'{s_.get("arrivo")}→{s_.get("partenza")}'
                                    for s_ in (x.get("sample") or [])[:3])))
        out.append(table(["Nodo", "Da → a", "Volte al giorno", "Attesa", "Esempi di orario"], righe, numeric_from=2))
        out.append(para('<span class="small">Nessuno spostamento proposto dal sistema ha il diritto di rompere '
                        'queste relazioni: sono un vincolo del ciclo, non una preferenza.</span>'))
    if mancate:
        out.append("<h3>8.5 Le occasioni mancate per poco</h3>")
        out.append(para("Due linee che si sfiorano a un nodo con un'attesa appena fuori dalla finestra utile. "
                        "Sono il valore che la rete produrrebbe quasi gratis, e che nessuno contava."))
        righe = []
        for x in mancate[:20]:
            a = _attesa(x)
            righe.append((x.get("node") or "", f'{x.get("fromRoute")} → {x.get("toRoute")}',
                          fmt_n(x.get("occorrenze") or x.get("occurrences")),
                          f'{fmt_n(a.get("min"))}–{fmt_n(a.get("max"))}′',
                          fmt_n(a.get("mediana")),
                          "sì" if x.get("giaInCoincidenza") else "no"))
        out.append(table(["Nodo", "Da → a", "Incontri", "Attesa", "Mediana", "Già in coincidenza"], righe, numeric_from=2))
        if len(mancate) > 20:
            out.append(para(f'<span class="small">… e altre {len(mancate) - 20} relazioni mancate per poco.</span>'))
    if opp:
        out.append("<h3>8.6 Che cosa si guadagnerebbe spostando una linea</h3>")
        out.append(para("Per ogni linea, la traslazione dell'intera giornata che guadagna più relazioni di quante "
                        "ne rompe: la cadenza resta identica e lo spostamento è difendibile davanti all'utenza. "
                        "Il conto delle relazioni rotte è sempre esposto, perché un guadagno che costa altrove "
                        "non è un guadagno. L'ultima colonna dice se le corse reggono quello spostamento secondo "
                        "la flessibilità dichiarata in pianificazione."))
        righe = []
        for x in opp[:16]:
            b = x.get("migliore") or {}
            righe.append((str(x.get("route")), fmt_n(x.get("corse")), segno_min(b.get("deltaMin")),
                          fmt_n(b.get("create")), fmt_n(b.get("rotte")),
                          fmt_n(x.get("flexDichiarataMin") or 0) + "′",
                          "sì" if b.get("dentroLaFlessibilita") else "no"))
        out.append(table(["Linea", "Corse", "Spostamento", "Relazioni create", "Rotte", "Flessibilità", "Dentro la flessibilità"],
                         righe, numeric_from=1))
    if esistenti:
        out.append(render_libretto(esistenti))
    return "".join(out)


def valore_it(v) -> str:
    """Un valore unitario scritto all'italiana: 27, 1,3, «6 / 1,5 / 0,4»; i
    decimali a zero spariscono. I testi senza numeri restano come sono."""
    def uno(m):
        intero, dec = m.group(1), m.group(2).rstrip("0")
        return f"{intero},{dec}" if dec else intero
    if isinstance(v, bool) or v is None:
        return "" if v is None else str(v)
    if isinstance(v, (int, float)):
        v = repr(float(v)) if isinstance(v, float) else str(v)
    return re.sub(r"(\d+)\.(\d+)", uno, str(v))


def render_costs(d: dict) -> str:
    vm = g(d, "final", "vsp", "metrics", default={}) or {}
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    cs = g(d, "final", "crew", "summary", default={}) or {}
    costs = d.get("costs") or {}
    out = [section("costi", "9. Costi, incasso e margine")]
    unit = costs.get("unit") or unit_cost_table(g(d, "final", "params", default={}) or {})
    if unit:
        out.append("<h3>9.1 Valori unitari in uso</h3>")
        out.append(table(["Voce", "Valore", "Unità", "Fonte"], [(u.get("label"), valore_it(u.get("value")), u.get("unit") or "", u.get("source") or "") for u in unit], numeric_from=1))
    for n in costs.get("notes") or []:
        out.append(f'<div class="callout">{esc(n)}</div>')
    vcost = vehicle_cost_net(d)
    ccost = float(cs.get("totalDailyCost") or sum(float(x.get("costEuro") or 0) for x in ds) or 0)
    total = vcost + ccost
    out.append("<h3>9.2 Ripartizione del costo giornaliero</h3>")
    out.append(rc.kpi_row([("Totale giornaliero", fmt_eur(total), "vetture + guida"), ("Vetture", fmt_eur(vcost), f'{fmt_n(100 * vcost / total, 1) if total else 0} %'),
                           ("Guida", fmt_eur(ccost), f'{fmt_n(100 * ccost / total, 1) if total else 0} %'),
                           ("Per corsa", fmt_eur(total / max(1, vm.get("totalTrips") or 1), 2), "costo medio"),
                           ("Per ora di servizio", fmt_eur(total / max(1e-9, (vm.get("totalServiceMin") or 1) / 60), 2), "costo medio")]))
    comp = Counter()
    for x in ds:
        cb = x.get("costBreakdown") or {}
        for k, v in cb.items():
            if isinstance(v, (int, float)) and k != "total":
                comp[k] += float(v)
    if comp:
        items = [(COST_COMPONENT_LABEL.get(k, k), v) for k, v in sorted(comp.items(), key=lambda kv: -kv[1]) if abs(v) > 0.005]
        if items:
            out.append(rc.bar_h(items, "Costo guida per componente", unit="€", fmt=lambda v: fmt_eur(v),
                                subtitle="Somma sui turni delle voci del modello dei costi (le voci a zero sono omesse)."))
    by_type = defaultdict(float)
    cnt = Counter()
    for x in ds:
        by_type[x.get("type")] += float(x.get("costEuro") or 0)
        cnt[x.get("type")] += 1
    if by_type:
        rows = [(DUTY_TYPE_LABEL.get(k, k), cnt[k], fmt_eur(by_type[k]), fmt_eur(by_type[k] / cnt[k], 2)) for k in DUTY_TYPE_ORDER if cnt.get(k)]
        out.append("<h3>9.3 Costo guida per tipo di turno</h3>")
        out.append(table(["Tipo", "Turni", "Costo", "Costo medio"], rows, numeric_from=1, total=("Totale", sum(cnt.values()), fmt_eur(sum(by_type.values())), fmt_eur(sum(by_type.values()) / max(1, sum(cnt.values())), 2))))
    if vm:
        out.append("<h3>9.4 Costo vetture</h3>")
        _eco = economia(d)
        pv = programma_vetture(d)
        rows = [("Vetture impiegate", fmt_n(pv["vetture"]))]
        if _eco and _eco["kmLinea"] > 0:
            rows.append(("km di linea (dai percorsi)", fmt_n(_eco["kmLinea"], 1)))
        rows += [("km di linea stimati dal motore (durata × velocità media)", fmt_n(vm.get("totalServiceKm") or 0, 1)),
                 ("km fuorilinea", fmt_n(pv["kmVuoto"], 1)),
                ("Minuti fuorilinea", fmt_n(pv["minVuoto"])), ("Costo vetture", fmt_eur(vcost, 2))]
        if pv["modificato"] and pv["costoTariffe"] is not None:
            rows.append(("Come è calcolato", "le vetture sono state ritoccate dopo il calcolo: costo con le tariffe uniche "
                                             "(fisso del mezzo, km in linea e a vuoto, rientri), come nel Confronto Scenari"))
        _ombra = shadow_eur(d)
        if _ombra > 0.005:
            rows.append(("di cui penalità d'arco tolte dal conto",
                         f'{fmt_eur(_ombra, 2)} — non sono spesa: le inventa il motore per orientare la ricerca'))
        if vm.get("greedyCostEur"):
            rows.append(("Costo della soluzione di partenza (greedy)", fmt_eur(vm.get("greedyCostEur"), 2)))
            _sav = float(vm.get("savingsEur") or 0)
            if _sav >= 0:
                rows.append(("Risparmio dell'ottimizzazione", f'{fmt_eur(_sav, 2)} ({fmt_n(vm.get("savingsPct"), 1)} %)'))
            else:
                rows.append(("Costo in più rispetto alla soluzione di partenza",
                             f'{fmt_eur(-_sav, 2)} ({fmt_n(abs(float(vm.get("savingsPct") or 0)), 1)} %)'))
        out.append(table(["Voce", "Valore"], rows, numeric_from=1))
        if vm.get("greedyCostEur") and float(vm.get("savingsEur") or 0) < 0:
            out.append(para('<span class="small">I turni macchina costano più della soluzione di partenza perché non sono '
                            'stati ottimizzati da soli: il ciclo integrato accetta vetture un po\' più care quando fanno '
                            'risparmiare sulla guida (meno turni, meno cambi, turni interi). Il conto che decide è il totale '
                            'vetture + guida del paragrafo 9.2.</span>'))
    out.append(render_incasso(d))
    out.append(para('<span class="small">Il costo annuo si ottiene moltiplicando il costo giornaliero per il numero di giorni del giorno-tipo nel calendario di esercizio; '
                    'la relazione non lo calcola finché i valori unitari non sono confermati.</span>'))
    return "".join(out)


def render_incasso(d: dict) -> str:
    """9.5 Incasso e margine: il corrispettivo chilometrico rete per rete,
    contro il costo del piano. Senza incasso nel dossier lo dice, non tace."""
    out = ["<h3>9.5 Incasso e margine</h3>"]
    inc = d.get("incasso")
    eco = economia(d)
    if eco is None:
        motivo = inc.get("errore") if isinstance(inc, dict) and inc.get("errore") else "il dossier non porta l'incasso"
        out.append(para(f"<i>Incasso non calcolato: {esc(motivo)}.</i>"))
        return "".join(out)
    out.append(para("L'incasso è il <b>corrispettivo chilometrico</b> che l'ente paga per il servizio: ogni rete ha il suo valore in "
                    "€/km (Azienda → Reti e linee) e dice se lo paga anche sui km a vuoto. I km in linea sono quelli del percorso di "
                    "ogni corsa; i km a vuoto quelli dei turni macchina: un vuoto verso una corsa prende il corrispettivo della rete "
                    "di quella corsa, il rientro in deposito quello dell'ultima corsa fatta. È la stessa regola con cui il calcolo dei "
                    "turni macchina sconta i km a vuoto."))
    out.append(formula("Incasso = Σ<sub>reti</sub> c<sub>rete</sub> · (km<sub>linea</sub> + km<sub>vuoto pagati</sub>) "
                       "&nbsp;&nbsp; Margine = Incasso − (C<sub>vetture</sub> + C<sub>guida</sub>)",
                       "c = corrispettivo €/km della rete, al netto dell'IVA"))
    rows = []
    for r in eco["reti"]:
        c = r.get("corrispettivoKm")
        rows.append((r.get("nome") or r.get("rete"), "–" if c is None else fmt_eur(c, 2),
                     "sì" if r.get("suVuoti") else "no", fmt_n(r.get("corse") or 0), fmt_n(r.get("kmLinea") or 0, 1),
                     fmt_n(r.get("kmVuoto") or 0, 1), fmt_n(r.get("kmVuotoPagati") or 0, 1),
                     fmt_eur(r.get("euroLinea") or 0, 2), fmt_eur(r.get("euroVuoti") or 0, 2), fmt_eur(r.get("euro") or 0, 2)))
    if rows:
        out.append(table(["Rete", "€/km", "Paga i vuoti", "Corse", "km in linea", "km a vuoto", "di cui pagati",
                          "Incasso linea", "Incasso vuoti", "Incasso"], rows, numeric_from=1,
                         total=("Totale", "", "", fmt_n(eco["corse"]), fmt_n(eco["kmLinea"], 1), fmt_n(eco["kmVuoto"], 1),
                                fmt_n(eco["kmVuotoPagati"], 1), fmt_eur(eco["euroLinea"], 2), fmt_eur(eco["euroVuoti"], 2),
                                fmt_eur(eco["incasso"], 2))))
    cop = f'{fmt_n(eco["copertura"], 1)} %' if eco["copertura"] is not None else "–"
    out.append(rc.kpi_row([("Incasso giornaliero", fmt_eur(eco["incasso"], 2), "corrispettivo chilometrico"),
                           ("Costo giornaliero", fmt_eur(eco["costo"], 2), f'vetture {fmt_eur(eco["costoVetture"])} · guida {fmt_eur(eco["costoGuida"])}'),
                           ("Margine giornaliero", fmt_eur(eco["margine"], 2), "incasso − costo"),
                           ("Copertura del costo", cop, "incasso / costo"),
                           ("Incasso per km in linea", fmt_eur(eco["incasso"] / eco["kmLinea"], 2) if eco["kmLinea"] > 0 else "–", "vuoti pagati compresi")]))
    if eco["corseSenzaKm"]:
        out.append(f'<div class="callout">{eco["corseSenzaKm"]} corse senza un percorso misurabile sono fuori dal conto: '
                   f'l\'incasso è più basso del vero. Il percorso si disegna in Planning Studio.</div>')
    if eco["retiSenzaCorrispettivo"]:
        out.append(f'<div class="callout">Senza corrispettivo indicato, quindi con incasso zero: '
                   f'{esc(", ".join(eco["retiSenzaCorrispettivo"]))}. Il valore si imposta in Azienda → Reti e linee.</div>')
    out.append(para('<span class="small">Il costo è quello di questo capitolo: vetture al netto delle penalità d\'arco, più la guida. '
                    'Il margine non comprende ricavi da titoli di viaggio né costi di struttura.</span>'))
    return "".join(out)


def render_runs(d: dict) -> str:
    runs = d.get("runs") or []
    out = [section("scenari", "10. Scenari confrontati")]
    if not runs:
        out.append(para("<i>Nessuna campagna di scenari nel dossier.</i>"))
        return "".join(out)
    out.append(para(f"Campagna di {len(runs)} giri di ottimizzazione sullo stesso servizio, con manopole e correzioni del motore via via diverse. Lo scenario selezionato è evidenziato."))
    rows = []
    for r in runs:
        k = r.get("kpi") or {}
        bt = k.get("byType") or {}
        rows.append((("★ " if r.get("selected") else "") + (r.get("name") or "?"), (r.get("at") or "")[:16], fmt_n(k.get("vehicles")), fmt_n(k.get("duties")),
                     f'{bt.get("intero", "–")}/{bt.get("semiunico", "–")}/{bt.get("spezzato", "–")}', fmt_n(k.get("violations")),
                     fmt_eur(k.get("vehicleCostEur")), fmt_eur(k.get("crewCostEur")), fmt_eur(k.get("totalCostEur")), fmt_eur(k.get("selectionScoreEur"))))
    if turni_ricalcolati(d):
        doc = turni_del_documento(d)
        bt = doc["byType"]
        i = next((n for n, r in enumerate(runs) if r.get("selected")), len(runs) - 1)
        _nome = g(d, "meta", "dssName", default=None) or "turni guida salvati"
        rows.insert(i + 1, (f'  ↳ turni guida di questo documento: {_nome}', "", fmt_n((runs[i].get("kpi") or {}).get("vehicles")),
                            fmt_n(doc["duties"]), f'{bt["intero"]}/{bt["semiunico"]}/{bt["spezzato"]}', fmt_n(doc["violations"]),
                            fmt_eur(doc["vehicleCostEur"]), fmt_eur(doc["crewCostEur"]), fmt_eur(doc["totalCostEur"]), "–"))
    out.append(table(["Scenario", "Data", "Vetture", "Turni", "Int/Semi/Spez", "Viol.", "C. vetture", "C. guida", "Totale", "Punteggio"], rows, numeric_from=2))
    if turni_ricalcolati(d):
        out.append(para('<span class="small">Le righe dei giri riportano i turni guida che ogni giro aveva calcolato. '
                        'I turni guida di questo documento sono stati ricalcolati e salvati dopo il giro selezionato, '
                        'sugli stessi turni macchina: la riga «↳» dice i loro numeri, che sono quelli di tutto il documento. '
                        'Il punteggio di selezione è un dato del giro e per loro non c\'è.</span>'))
    cats = [r.get("name") or "?" for r in runs]
    if any((r.get("kpi") or {}).get("byType") for r in runs):
        series = [(DUTY_TYPE_LABEL[k], [((r.get("kpi") or {}).get("byType") or {}).get(k, 0) for r in runs]) for k in ("intero", "semiunico", "spezzato")]
        out.append(rc.columns(cats, series, "Turni per tipo nei giri della campagna", unit="turni", stacked=True, height=300))
    tot = [float((r.get("kpi") or {}).get("totalCostEur") or 0) for r in runs]
    if any(tot):
        out.append(rc.lines(cats, [("costo totale", tot)], "Costo totale per giro", unit="€", fmt=lambda v: fmt_eur(v), height=240))
    return "".join(out)


# Lo stacco fra due riprese: «interruzione» solo nei semiunici e negli spezzati;
# in un turno intero (o supplemento) è una «sosta» se corta, una «riserva» se
# dura più di 30 minuti (il conducente resta a disposizione, pagato). Sul foglio
# turno la riserva è una banda verde come una corsa, anche per le attese lunghe
# al capolinea fra due corse. Come la web (artifacts/transitintel/src/lib/
# stacco-turno.ts) e Argos (argos/api/turni_guida.py).
SOGLIA_RISERVA_MIN = 30


def genere_stacco(tipo: object, minuti: int) -> str:
    t = str(tipo or "").strip().lower()
    if t in ("semiunico", "spezzato"):
        return "interruzione"
    return "riserva" if int(minuti or 0) > SOGLIA_RISERVA_MIN else "sosta"


TIPO_TURNO = {"intero": "Intero", "semiunico": "Semiunico", "spezzato": "Spezzato",
              "supplemento": "Supplemento", "invalido": "Invalido"}
MEZZO_BREVE = {"autosnodato": "Snodato", "filobus": "Filobus", "12m": "12 m",
               "10m": "10 m", "pollicino": "Pollicino"}
SOSTA_FOGLIO_MIN = 15


def _hhmm(m) -> str:
    """L'ora a due cifre. Sul foglio del conducente 7:58 e 07:58 non sono la
    stessa cosa: le colonne devono incolonnarsi."""
    if m is None:
        return "–"
    m = int(round(m))
    return f"{m // 60:02d}:{m % 60:02d}"


def _orario(testo, minuti) -> str:
    """L'orario scritto dal motore, altrimenti quello ricavato dai minuti."""
    t = str(testo or "").strip()
    return t[:5] if t else _hhmm(minuti)


def _data_it(iso) -> str:
    s = str(iso or "")
    return f"{s[8:10]}/{s[5:7]}/{s[0:4]}" if len(s) >= 10 and s[4] == "-" and s[7] == "-" else s


def _mezzo(vt) -> str:
    return MEZZO_BREVE.get(str(vt or ""), str(vt or ""))


# Il numero della linea sul foglio sta in un bollino del suo colore: quello con
# cui la linea è salvata in Planning Studio (lo stesso delle mappe), altrimenti
# una tinta fissa scelta dal nome. Stessa regola e stessi casi di
# artifacts/transitintel/src/lib/colore-linea.ts
# (scripts/tests/fixtures/colori_linea_casi.json).
TAVOLOZZA_LINEE = ("#1d4ed8", "#b91c1c", "#047857", "#7c3aed", "#c2410c", "#0e7490",
                   "#be185d", "#4d7c0f", "#a16207", "#4338ca", "#0f766e", "#92400e")
_TESTO_SCURO, _TESTO_CHIARO = "#0f172a", "#ffffff"


def colore_normalizzato(c) -> str | None:
    """«E2001A», «#e2001a» → «#e2001a»; vuoto, malformato o bianco → None."""
    t = str(c or "").strip().lstrip("#")
    if len(t) != 6 or any(ch not in "0123456789abcdefABCDEF" for ch in t) or t.lower() == "ffffff":
        return None
    return "#" + t.lower()


def _impronta(nome: str) -> int:
    """FNV-1a a 32 bit sui caratteri del nome: un numero fisso per ogni nome."""
    h = 0x811C9DC5
    for ch in nome:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def _luminanza(hexa: str) -> float:
    c = [int(hexa[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    c = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def colore_linea(colore, nome) -> tuple[str, str]:
    """(sfondo, testo) del bollino di una linea."""
    sfondo = colore_normalizzato(colore) or TAVOLOZZA_LINEE[_impronta(str(nome or "").strip()) % len(TAVOLOZZA_LINEE)]
    lum = _luminanza(sfondo)
    su_bianco = 1.05 / (lum + 0.05)
    su_scuro = (lum + 0.05) / (_luminanza(_TESTO_SCURO) + 0.05)
    return sfondo, (_TESTO_CHIARO if su_bianco >= su_scuro else _TESTO_SCURO)


def cambio_in_deposito(h: dict) -> bool:
    """Il passaggio di vettura avviene in deposito? Lì le vetture le assegna la
    centrale operativa: il foglio del conducente non lo scrive (la relazione
    li elenca al 6.3)."""
    if h.get("kind"):
        return h.get("kind") == "depot"
    if "deposito" in f'{h.get("atStop") or ""} {h.get("clusterName") or ""}'.lower():
        return True
    testo = str(h.get("description") or h.get("label") or "").strip()
    if testo[:6].count(":") == 1 and "·" in testo[:10]:
        testo = testo.split("·", 1)[1].strip()
    return testo.lower().startswith("in deposito")


def _luogo_dopo(pc: dict, deposito: str) -> str:
    """Dove sta il conducente dopo un pezzo: in deposito se ci è tornato."""
    if int(pc.get("transferBackMin") or 0) > 0:
        return f"Deposito di {deposito}"
    vuoti = sorted((pc.get("deadheads") or []), key=lambda d: int(d.get("arrivalMin") or 0))
    corse = sorted((pc.get("trips") or []), key=lambda t: int(t.get("arrivalMin") or 0))
    ultima = int(corse[-1].get("arrivalMin") or 0) if corse else -1
    if vuoti and int(vuoti[-1].get("arrivalMin") or 0) >= ultima and vuoti[-1].get("kind") in ("pullin", "depot_in"):
        return str(vuoti[-1].get("toStop") or f"Deposito di {deposito}")
    return str(pc.get("lastStop") or (corse[-1].get("lastStopName") if corse else "") or "")


def _confini_foglio(pc: dict) -> tuple[int, int]:
    """I confini di servizio di un pezzo sul foglio: quelli del motore allargati
    ai fuorilinea, come ripresaServiceBounds della Fucina. Così lo stacco fra
    due riprese comincia quando la vettura è rientrata, non all'ultima corsa."""
    s, e = piece_service_bounds(pc)
    for d in pc.get("deadheads") or []:
        if d.get("departureMin") is not None:
            s = min(s, int(d["departureMin"]))
        if d.get("arrivalMin") is not None:
            e = max(e, int(d["arrivalMin"]))
    return s, e


def _attese_fra(prima: dict, dopo: dict, vuoti: list) -> list:
    """I tratti fermi fra due corse dello stesso pezzo: dall'arrivo dell'una
    alla partenza dell'altra, tolti i fuorilinea guidati in mezzo. Ogni tratto
    sta dove si è fermi: prima del fuorilinea al capolinea d'arrivo della
    corsa, dopo dove porta il fuorilinea. (da, a, dove) in ordine."""
    da, fine = int(prima.get("arrivalMin") or 0), int(dopo.get("departureMin") or 0)
    dove = str(prima.get("lastStopName") or "")
    out = []
    for d in sorted(vuoti, key=lambda x: int(x.get("departureMin") or 0)):
        dep, arr = int(d.get("departureMin") or 0), int(d.get("arrivalMin") or 0)
        if arr <= da or dep >= fine:
            continue
        if dep > da:
            out.append((da, dep, dove))
        da, dove = max(da, arr), str(d.get("toStop") or dove)
    if fine > da:
        out.append((da, fine, dove))
    return out


def _cambi_del_pezzo(pc: dict, tutti: list, usati: set) -> list:
    """I cambi di vettura che toccano questo pezzo: chi lo prende all'inizio,
    chi lo lascia alla fine, i passaggi a metà. Uno stesso cambio non può
    finire su due pezzi, per questo gli usati si segnano."""
    s, e = _confini_foglio(pc)
    vids = set(pc.get("vehicleIds") or [])
    presi = []
    for i, h in enumerate(tutti):
        if i in usati or (vids and h.get("vehicleId") not in vids):
            continue
        preso = int(h.get("takenMin") if h.get("takenMin") is not None else (h.get("atMin") or 0))
        a = int(h.get("atMin") or 0)
        if ((h.get("role") == "incoming" and abs(preso - s) <= 1)
                or (h.get("role") == "outgoing" and abs(a - e) <= 1)
                or (s <= a <= e)):
            usati.add(i)
            presi.append((h, a if h.get("role") == "outgoing" else preso))
    return presi


def righe_del_foglio(turno: dict, deposito: str, note: list,
                     sosta_min: int = SOSTA_FOGLIO_MIN) -> list:
    """Le righe di un foglio turno, in ordine di orologio: pre-turno,
    trasferimenti, fuorilinea, corse, soste e riserve, cambi di vettura,
    interruzioni.

    È la stessa scaletta del foglio che esce da «Fucina → turni guida →
    esporta → Fogli turno»: chi guida deve trovare in relazione lo stesso
    documento che si porta in servizio, non una seconda versione. Le regole
    (le stesse di DriverShiftSheetExport.ts):
      - negli interi chi rimonta è già al lavoro e pagato: niente pre-turno
        alla seconda ripresa, lo stacco arriva fino al fuorilinea;
      - una sosta pagata oltre SOGLIA_RISERVA_MIN, fra due riprese o fra due
        corse, è una riserva (banda verde come una corsa);
      - i passaggi di vettura in deposito non si scrivono: li decide la
        centrale operativa."""
    righe: list[dict] = []
    usati: set[int] = set()
    tutti_h = list(turno.get("handovers") or [])
    pezzi = list(turno.get("riprese") or [])
    pagato = genere_stacco(turno.get("type"), 0) != "interruzione"

    def richiamo(testo: str) -> str:
        r = chr(65 + (len(note) % 26))
        note.append((r, testo))
        return r

    for i, pc in enumerate(pezzi):
        s, e = _confini_foglio(pc)
        # negli interi chi rimonta è già al lavoro, pagato: niente pre-turno
        pt = 0 if (i > 0 and pagato) else int(pc.get("preTurnoMin") or 0)
        tr = int(pc.get("transferMin") or 0)
        tb = int(pc.get("transferBackMin") or 0)
        if i > 0:
            prec = pezzi[i - 1]
            fine_prec = _confini_foglio(prec)[1] + int(prec.get("transferBackMin") or 0)
            inizio = s - tr - pt
            if inizio > fine_prec and pagato and inizio - fine_prec > SOGLIA_RISERVA_MIN:
                righe.append({"t": "riserva", "da": fine_prec, "a": inizio, "ord": fine_prec, "p": 1,
                              "dove": _luogo_dopo(prec, deposito), "fra": True})
            elif inizio > fine_prec:
                righe.append({"t": "interruzione", "da": fine_prec, "a": inizio, "ord": fine_prec, "p": 1,
                              "nome": genere_stacco(turno.get("type"), inizio - fine_prec), "fra": True})
        vuoti = sorted((pc.get("deadheads") or []), key=lambda d: int(d.get("departureMin") or 0))
        uscita = next((d for d in vuoti if d.get("kind") in ("pullout", "depot_out")), None)
        in_auto = tr > 0
        if pt > 0:
            dove = (f"Deposito di {deposito}" if in_auto or not uscita
                    else (uscita.get("fromStop") or f"Deposito di {deposito}"))
            righe.append({"t": "riga", "lbl": "Pre-turno", "da": s - tr - pt, "a": s - tr,
                          "dove": dove, "min": pt, "ord": s - tr - pt, "p": 1})
        if in_auto:
            righe.append({"t": "riga", "lbl": "Trasferimento", "da": s - tr, "a": s,
                          "dove": f"Deposito di {deposito}",
                          "verso": pc.get("transferToStop") or pc.get("transferToCluster") or "nodo",
                          "min": tr, "ord": s - tr, "p": 1})
        for d in vuoti:
            dep, arr = int(d.get("departureMin") or 0), int(d.get("arrivalMin") or 0)
            righe.append({"t": "riga", "lbl": d.get("label") or "Fuorilinea", "da": dep, "a": arr,
                          "dove": d.get("fromStop") or "–", "verso": d.get("toStop") or "–",
                          "min": int(d.get("minutes") or max(0, arr - dep)), "ord": dep, "p": 1})
        for h, quando in _cambi_del_pezzo(pc, tutti_h, usati):
            if cambio_in_deposito(h):
                continue
            testo = str(h.get("description") or h.get("label") or "")
            if testo[:6].count(":") == 1 and "·" in testo[:10]:
                testo = testo.split("·", 1)[1].strip()
            dett = f" {h.get('detail')}" if h.get("detail") else ""
            # chi lascia la vettura la lascia prima di fermarsi; chi la prende,
            # prima di partire
            righe.append({"t": "cambio", "quando": quando, "testo": testo,
                          "rich": richiamo(f"{_hhmm(quando)} · {testo}{dett}"),
                          "ord": quando, "p": 0 if "lascia" in testo.lower() else 0.5})
        corse = sorted((pc.get("trips") or []), key=lambda t: int(t.get("departureMin") or 0))
        for k, t in enumerate(corse):
            if k > 0:
                # dentro un pezzo la sosta è sempre pagata: oltre la soglia è
                # riserva. Un fuorilinea in mezzo divide l'attesa: si sta fermi
                # prima al capolinea d'arrivo, poi a quello dove porta.
                for da, a, dove in _attese_fra(corse[k - 1], t, vuoti):
                    if a - da > SOGLIA_RISERVA_MIN:
                        righe.append({"t": "riserva", "da": da, "a": a, "ord": da, "p": 1, "dove": dove})
                    elif a - da >= sosta_min:
                        righe.append({"t": "sosta", "min": a - da, "da": da, "a": a, "ord": da, "p": 1})
            righe.append({"t": "corsa", "corsa": t, "ord": int(t.get("departureMin") or 0), "p": 2})
        if tb > 0:
            righe.append({"t": "riga", "lbl": "Rientro", "da": e, "a": e + tb,
                          "dove": pc.get("lastStop") or "nodo", "verso": f"Deposito di {deposito}",
                          "min": tb, "ord": e, "p": 1})
    righe.sort(key=lambda r: (r["ord"], r["p"]))
    return righe


def _scheda_corsa(t: dict, passaggi: list, rich: str | None = None, colori: dict | None = None) -> str:
    """Una corsa come la vede chi guida: la linea nel bollino del suo colore,
    gli orari grandi ai due capi e, nel mezzo, i punti orari come descrizione
    del percorso."""
    dep, arr = int(t.get("departureMin") or 0), int(t.get("arrivalMin") or 0)
    colori = colori or {}
    sfondo, testo = colore_linea(colori.get(str(t.get("routeId") or "")) or colori.get(str(t.get("routeName") or "")),
                                 t.get("routeName"))
    passi = "".join(
        f'<span>{esc(p.get("fermata") or "")} <b>{esc(str(p.get("ora") or "")[:5])}</b></span>'
        for p in (passaggi or []) if p.get("ora"))
    mezzo = f' · {esc(_mezzo(t.get("vehicleType")))}' if t.get("vehicleType") else ""
    coda = ""
    if t.get("variantCode"):
        coda += f'<span class="chip">{esc(t.get("variantCode"))}</span>'
    if rich:
        coda += f'<span class="richiamo">{esc(rich)}</span>'
    return (
        '<div class="corsa"><div class="corsa-testa">'
        f'<div><span class="bollino" style="background:{sfondo};color:{testo};border-color:{sfondo}">'
        f'{esc(t.get("routeName") or "–")}</span>'
        f'<div class="tm">TM {esc(t.get("vehicleId") or "–")}{mezzo}</div></div>'
        f'<div class="part"><div class="big">{esc(_orario(t.get("departureTime"), dep))}</div>'
        f'<div class="dove">{esc(t.get("firstStopName") or "–")}</div></div>'
        f'<div class="percorso">{passi}</div>'
        f'<div class="arrivo"><div class="big">{esc(_orario(t.get("arrivalTime"), arr))}</div>'
        f'<div class="dove">{esc(t.get("lastStopName") or "–")}</div></div>'
        f'<div class="coda">{coda}</div></div>'
        "</div>")


def _durata_riserva(m: int) -> str:
    """«44′», o «1h04» da un'ora in su."""
    return f"{m}′" if m < 60 else f"{m // 60}h{m % 60:02d}"


def _riga_foglio(r: dict, passaggi_per_corsa: dict, colori: dict | None = None) -> str:
    if r["t"] == "corsa":
        t = r["corsa"]
        return _scheda_corsa(t, (passaggi_per_corsa or {}).get(str(t.get("tripId") or "")), colori=colori)
    if r["t"] == "riserva":
        dove = f' · {esc(r["dove"])}' if r.get("dove") else ""
        return ('<div class="riserva">'
                f'<div class="big">{_hhmm(r["da"])}</div>'
                f'<div class="centro"><b>RISERVA</b><span>{_durata_riserva(r["a"] - r["da"])}{dove}</span></div>'
                f'<div class="big">{_hhmm(r["a"])}</div></div>')
    if r["t"] == "sosta":
        quando = f' · {_hhmm(r["da"])} – {_hhmm(r["a"])}' if r.get("da") is not None and r.get("a") is not None else ""
        return f'<div class="stacco sosta"><span>SOSTA {r["min"]}′{quando}</span></div>'
    if r["t"] == "interruzione":
        nome = str(r.get("nome") or "interruzione")
        if nome != "interruzione":
            # fra due riprese di un intero: una sosta pagata, come al capolinea
            return (f'<div class="stacco sosta"><span>SOSTA {r["a"] - r["da"]}′ · {_hhmm(r["da"])} – '
                    f'{_hhmm(r["a"])}</span></div>')
        # l'interruzione dei semiunici e degli spezzati: tempo fermo in deposito,
        # non è lavoro. Una banda ambra, che non si confonde con la riserva verde
        return ('<div class="interruzione">'
                f'<div class="big">{_hhmm(r["da"])}</div>'
                f'<div class="centro"><b>INTERRUZIONE</b><span>{_durata_riserva(r["a"] - r["da"])} · non è lavoro</span></div>'
                f'<div class="big">{_hhmm(r["a"])}</div></div>')
    if r["t"] == "cambio":
        rich = f'<span class="richiamo">{esc(r["rich"])}</span>' if r.get("rich") else ""
        return ('<div class="riga cambio"><span class="lbl">Cambio</span>'
                f'<span class="t">{_hhmm(r["quando"])}</span>'
                f'<span class="txt">{esc(r["testo"])}</span>{rich}</div>')
    verso = f' <span class="freccia">→</span> {esc(r["verso"])}' if r.get("verso") else ""
    return ('<div class="riga"><span class="lbl">' + esc(r["lbl"]) + "</span>"
            f'<span class="t">{_hhmm(r["da"])}</span>'
            f'<span class="txt">{esc(r["dove"])}{verso}</span>'
            f'<span class="chip">{r["min"]}′</span>'
            f'<span class="t fine">{_hhmm(r["a"])}</span></div>')


def foglio_turno_guida(turno: dict, m: dict, passaggi_per_corsa: dict,
                       deposito_di_scorta: str = "", colori: dict | None = None) -> str:
    """Un turno guida su un foglio solo, nel formato della Fucina. `colori`:
    il colore delle linee per id o per nome (network.lines del dossier)."""
    deposito = (str(turno.get("residenzaName") or deposito_di_scorta or "").strip() or "–")
    note: list = []
    righe = righe_del_foglio(turno, deposito, note)
    n_corse = sum(len(p.get("trips") or []) for p in (turno.get("riprese") or []))
    for v in (g(turno, "bdsValidation", "violations", default=[]) or []):
        note.append(("!", str(v.get("message") or v) if isinstance(v, dict) else str(v)))
    # i cambi con la loro lettera li ha già messi righe_del_foglio: le etichette
    # brevi servono solo ai turni salvati senza l'elenco dei cambi
    if not turno.get("handovers"):
        for h in (turno.get("vehicleHandoverLabels") or []):
            if not cambio_in_deposito({"description": str(h)}):
                note.append(("·", str(h)))
    giorno = str(m.get("dayType") or "").split("(")[0].strip().upper()
    tipo = TIPO_TURNO.get(str(turno.get("type") or ""), str(turno.get("type") or "")).upper()
    programma = str(m.get("scenarioName") or "")
    vigore = _data_it(m.get("serviceDate"))
    # lo stacco fra le riprese come lo scrivono le righe (auto e rientri sono
    # lavoro): negli interi lo stacco salvato va da corsa a corsa
    fra = [r for r in righe if r.get("fra")]
    interruzione = sum(max(0, r["a"] - r["da"]) for r in fra) if fra else int(turno.get("interruptionMin") or 0)
    corpo = "".join(_riga_foglio(r, passaggi_per_corsa, colori) for r in righe)
    note_html = ("".join(f'<div class="nota"><span class="richiamo">{esc(r)}</span>{esc(t)}</div>'
                         for r, t in note)
                 if note else '<div class="nota assenti">–</div>')
    return (
        '<section class="foglio">'
        '<div class="testa"><div><div class="matricola">' + esc(turno.get("driverId") or "–") + "</div>"
        f'<div class="sub"><span class="deposito">{esc(deposito.upper())}</span>'
        f'<span class="chip vuota">{esc(tipo)}</span>'
        + (f'<span class="chip verde">{esc(giorno)}</span>' if giorno else "")
        + "</div></div>"
        '<div class="destra">'
        f'<div><span class="k">Nastro</span><b>{esc(turno.get("nastroStart") or _hhmm(turno.get("nastroStartMin")))} '
        f'– {esc(turno.get("nastroEnd") or _hhmm(turno.get("nastroEndMin")))}</b></div>'
        f'<div><span class="k">Presentazione</span><b>{esc(turno.get("nastroStart") or _hhmm(turno.get("nastroStartMin")))}</b></div>'
        f'<div><span class="k">Corse</span><b>{n_corse}</b></div>'
        "</div></div>"
        f'<div class="programma"><span>{esc(programma)}</span>'
        + (f"<span>in vigore dal <b>{esc(vigore)}</b></span>" if vigore else "")
        + "</div>"
        f'<div class="corpo">{corpo}</div>'
        '<div class="piede"><div class="conti">'
        f'<span class="k">Competenze</span><span class="k">Nastro</span><b>{_hhmm(turno.get("nastroMin"))}</b>'
        f'<span class="k">Lavoro</span><b>{_hhmm(turno.get("workMin"))}</b>'
        + (f'<span class="k">{genere_stacco(turno.get("type"), interruzione).capitalize()}</span><b>{_hhmm(interruzione)}</b>'
           if interruzione else "")
        + "</div>"
        f'<div class="note"><span class="k">Note</span>{note_html}</div>'
        "</div></section>")


def foglio_turno_macchina(v: dict, m: dict) -> str:
    """Un turno macchina su un foglio solo: la stessa intestazione del foglio
    guida, poi il programma della vettura riga per riga."""
    corse = sorted((v.get("trips") or []), key=lambda t: int(t.get("departureMin") or 0))
    righe = []
    for t in corse:
        tipo = str(t.get("type") or "trip")
        leg = str(t.get("depotLeg") or "")
        etichetta = ({"out": "Uscita deposito", "in": "Rientro deposito"}.get(leg, "Fuorilinea")
                     if tipo != "trip" else (t.get("routeName") or "–"))
        righe.append((etichetta,
                      _orario(t.get("departureTime"), t.get("departureMin")),
                      t.get("firstStopName") or t.get("fromStop") or "–",
                      t.get("lastStopName") or t.get("toStop") or "–",
                      _orario(t.get("arrivalTime"), t.get("arrivalMin")),
                      fmt_n(t.get("deadheadKm"), 1) if t.get("deadheadKm") else ""))
    giorno = str(m.get("dayType") or "").split("(")[0].strip().upper()
    nastro = int(v.get("shiftDuration") or (int(v.get("endMin") or 0) - int(v.get("startMin") or 0)))
    deposito = str(v.get("residenzaName") or "").strip()
    return (
        '<section class="foglio">'
        '<div class="testa"><div><div class="matricola">' + esc(v.get("vehicleId") or "–") + "</div>"
        '<div class="sub">'
        + (f'<span class="deposito">{esc(deposito.upper())}</span>' if deposito else "")
        + f'<span class="chip vuota">{esc(_mezzo(v.get("vehicleType")) or "–")}</span>'
        + (f'<span class="chip verde">{esc(giorno)}</span>' if giorno else "")
        + "</div></div>"
        '<div class="destra">'
        f'<div><span class="k">Nastro</span><b>{_hhmm(v.get("startMin"))} – {_hhmm(v.get("endMin"))}</b></div>'
        f'<div><span class="k">Durata</span><b>{_hhmm(nastro)}</b></div>'
        f'<div><span class="k">Corse</span><b>{len([t for t in corse if str(t.get("type") or "trip") == "trip"])}</b></div>'
        "</div></div>"
        f'<div class="programma"><span>{esc(str(m.get("scenarioName") or ""))}</span>'
        f'<span>in vigore dal <b>{esc(_data_it(m.get("serviceDate")))}</b></span></div>'
        + table(["Linea / attività", "Partenza", "Da", "A", "Arrivo", "km vuoto"], righe, numeric_from=5)
        + '<div class="piede"><div class="conti">'
        f'<span class="k">Servizio</span><b>{_hhmm(v.get("totalServiceMin"))}</b>'
        f'<span class="k">km a vuoto</span><b>{fmt_n(v.get("totalDeadheadKm") or 0, 1)}</b>'
        f'<span class="k">Rientri in deposito</span><b>{fmt_n(v.get("depotReturns") or 0)}</b>'
        "</div></div></section>")


def render_appendix(d: dict) -> str:
    vs = g(d, "final", "vsp", "vehicleShifts", default=[]) or []
    ds = g(d, "final", "crew", "driverShifts", default=[]) or []
    passaggi = g(d, "final", "crew", "passaggi", default={}) or {}
    m = d.get("meta") or {}
    deposito = ""
    for x in ds:
        if x.get("residenzaName"):
            deposito = str(x.get("residenzaName"))
            break
    colori = {}
    for ln in (g(d, "network", "lines", default=[]) or []):
        if isinstance(ln, dict) and ln.get("color"):
            for k in (ln.get("routeId"), ln.get("name")):
                if k:
                    colori[str(k)] = ln.get("color")
    out = [section("allegati", "11. Allegati")]
    if vs or ds:
        out.append(para(
            "Gli allegati sono i fogli turno veri e propri, nello stesso formato che esce "
            "da <b>Fucina → turni guida → esporta → Fogli turno</b>: un turno per "
            "pagina, con la linea nel bollino, gli orari ai due capi della corsa e le "
            "competenze in fondo. Si staccano e si consegnano così come sono."))
    if ds:
        out.append("<h3>A. Fogli turno guida</h3>")
        for x in sorted(ds, key=lambda t: (int(t.get("nastroStartMin") or 0), str(t.get("driverId") or ""))):
            out.append(foglio_turno_guida(x, m, passaggi, deposito, colori))
    if vs:
        out.append("<h3>B. Fogli turno macchina</h3>")
        for v in sorted(vs, key=lambda x: (int(x.get("startMin") or 0), str(x.get("vehicleId") or ""))):
            out.append(foglio_turno_macchina(v, m))
    return "".join(out)


def _capitolo(render, dossier: dict, nome: str) -> str:
    """Un capitolo che si rompe non deve portarsi via la relazione.

    Il dossier arriva dal campo dove la forma dei dati cambia nel tempo: e'
    gia' successo che un campo diventasse un oggetto e che il formattatore si
    fermasse a meta' documento, lasciando l'operatore senza niente. Meglio un
    capitolo mancante, dichiarato in chiaro nel documento e registrato nei
    log, che nessun documento."""
    try:
        return render(dossier)
    except Exception as e:                                    # noqa: BLE001
        print(f"[report] capitolo «{nome}» non prodotto: {type(e).__name__}: {e}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
        return para(f'<i>Il capitolo «{esc(nome)}» non e\u0027 stato prodotto: '
                    f'{esc(type(e).__name__)}. Il resto della relazione e\u0027 completo.</i>')


def build(dossier: dict) -> str:
    """La relazione: quella ufficiale e compatta (report_ufficiale.py), o il
    confronto fra programmi. Il documento lungo di prima resta come
    build_esteso, per chi ne ha bisogno (cronologia, metodo, ciclo, allegati)."""
    if isinstance(dossier.get("confronto"), dict):
        import report_confronto
        return report_confronto.build(dossier)
    import report_ufficiale
    return report_ufficiale.build(dossier)


def build_esteso(dossier: dict) -> str:
    m = dossier.get("meta") or {}
    title = m.get("title") or "Relazione del piano di esercizio"
    capitoli = [(render_cover, "copertina"), (render_summary, "sintesi"), (render_network, "rete"),
                (render_planning, "pianificazione"), (render_method, "metodo"), (render_vehicles, "turni macchina"),
                (render_crew, "turni guida"), (render_ciclo, "ciclo integrato"), (render_coincidenze, "coincidenze"),
                (render_costs, "costi"), (render_runs, "scenari"), (render_appendix, "allegati")]
    body = "".join(_capitolo(r, dossier, nome) for r, nome in capitoli)
    return (f'<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{esc(title)}</title><style>{rc.CSS}</style></head><body><div class="page">{body}'
            f'<p class="meta">Relazione generata automaticamente da Cerbero · {esc(m.get("generatedAt") or "")}</p></div></body></html>')


def summary_of(dossier: dict) -> dict:
    """Sintesi numerica della relazione (per la chat e per l'elenco relazioni)."""
    if isinstance(dossier.get("confronto"), dict):
        import report_confronto
        return report_confronto.summary_of(dossier)
    vm = g(dossier, "final", "vsp", "metrics", default={}) or {}
    ds = g(dossier, "final", "crew", "driverShifts", default=[]) or []
    cs = g(dossier, "final", "crew", "summary", default={}) or {}
    st = crew_stats(ds)
    vcost = vehicle_cost_net(dossier)
    ccost = float(cs.get("totalDailyCost") or st["cost"] or 0)
    return {
        "trips": vm.get("totalTrips"), "vehicles": programma_vetture(dossier)["vetture"], "duties": cs.get("totalDriverShifts") or len(ds),
        "byType": dict(st["byType"]), "violations": st["violations"], "warnings": st["warnings"],
        "vehicleCostEur": round(vcost, 2), "crewCostEur": round(ccost, 2), "totalCostEur": round(vcost + ccost, 2),
        "deadheadKm": round(programma_vetture(dossier)["kmVuoto"], 1), "serviceKm": vm.get("totalServiceKm"),
        **({"serviceKmPercorsi": round(_eco["kmLinea"], 1), "incassoEur": round(_eco["incasso"], 2),
            "margineEur": round(_eco["margine"], 2)} if (_eco := economia(dossier)) else {}),
        **({"carico": {"indiceMedio": round(_c["indiceMedio"], 1), "indiceMax": _c["indiceMax"],
                       "turnoPiuPesante": _c["turnoPiuPesante"], "pesanti": _c["pesanti"], "medi": _c["medi"],
                       "leggeri": _c["leggeri"], "oltre2hSenzaScendere": _c["oltre2hSenzaScendere"]}}
           if (_c := ct.carico_del_piano(ds))["n"] else {}),
        "companyCarsPeak": cs.get("companyCarsMaxSimultaneous"), "runs": len(dossier.get("runs") or []),
        "lines": len(g(dossier, "network", "lines", default=[]) or []),
        "planningEvents": len(g(dossier, "planning", "timeline", default=[]) or []),
        "isTest": bool(g(dossier, "meta", "isTest", default=False)),
        "sections": [t for _, t in __import__("report_ufficiale").TOC],
        # il titolo con cui Cerbero salva la relazione: lo stesso della testatina
        # stampata (progetto e giorno di servizio), deciso in un posto solo
        "title": __import__("report_ufficiale").titolo_completo(dossier),
    }


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    as_json = "--json" in sys.argv
    raw = open(args[0], encoding="utf-8").read() if args and args[0] != "-" else sys.stdin.read()
    dossier = json.loads(raw)
    html_out = build(dossier)
    if as_json:
        sys.stdout.write(json.dumps({"html": html_out, "summary": summary_of(dossier)}, ensure_ascii=False))
    else:
        sys.stdout.write(html_out)


if __name__ == "__main__":
    main()
