#!/usr/bin/env python3
"""RELAZIONE DI CONFRONTO fra due piani di esercizio (turni macchina + turni
guida), anche dello stesso scenario di turni macchina.

Il dossier ha due dossier di piano (quelli della relazione normale, senza le
analisi pesanti: territorio, coincidenze, isocrone):

  {"meta": {title, generatedAt, author, company},
   "confronto": {"a": <dossier del piano A>, "b": <dossier del piano B>}}

Il documento mette A e B fianco a fianco con la differenza B − A, sempre con le
stesse funzioni della relazione normale (report_builder): due relazioni e un
confronto dello stesso piano non dicono mai due numeri diversi. Le differenze
si colorano secondo il verso buono di ogni voce (meno turni e meno costo e'
meglio, piu' incasso e piu' margine e' meglio); le voci senza un verso buono
restano neutre.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any, Callable

import carico_turni as ct
import report_builder as rb
import report_charts as rc
from report_charts import esc, hm, fmt_eur, fmt_n

TOC = [("sintesi", "1. Sintesi del confronto"), ("guida", "2. Turni guida"),
       ("macchina", "3. Turni macchina"), ("cambi", "4. Cambi in linea"),
       ("incasso", "5. Incasso per rete"), ("parametri", "6. Come sono stati calcolati")]


def nome_piano(x: dict) -> str:
    m = x.get("meta") or {}
    return " · ".join(str(v) for v in (m.get("scenarioName"), m.get("dssName")) if v) or "piano"


def indicatori(x: dict) -> dict[str, Any]:
    """I numeri di un piano, con le funzioni della relazione normale."""
    vm = rb.g(x, "final", "vsp", "metrics", default={}) or {}
    vs = rb.g(x, "final", "vsp", "vehicleShifts", default=[]) or []
    ds = rb.g(x, "final", "crew", "driverShifts", default=[]) or []
    cs = rb.g(x, "final", "crew", "summary", default={}) or {}
    st = rb.crew_stats(ds)
    eco = rb.economia(x)
    cambi = rb.cambi_del_piano(x)
    vcost = rb.vehicle_cost_net(x)
    ccost = float(cs.get("totalDailyCost") or st["cost"] or 0)
    dh_rows, _ = rb.deadhead_table(vs)
    media = lambda v: (sum(v) / len(v)) if v else None  # noqa: E731
    car = ct.carico_del_piano(ds)
    return {
        "caricoMedio": car["indiceMedio"] if car["n"] else None,
        "caricoMax": car["indiceMax"] if car["n"] else None,
        "pesanti": car["pesanti"] if car["n"] else None,
        "leggeri": car["leggeri"] if car["n"] else None,
        "quotaGuida": car["quotaGuida"] * 100 if car["n"] else None,
        "staffettaMax": car["staffettaMax"] if car["n"] else None,
        "oltre2h": car["oltre2hSenzaScendere"] if car["n"] else None,
        "senzaPausaMax": car["senzaPausaMax"] if car["n"] else None,
        "corse": vm.get("totalTrips"), "vetture": rb.programma_vetture(x)["vetture"] or None,
        "kmLinea": eco["kmLinea"] if eco and eco["kmLinea"] > 0 else None,
        "kmVuoto": round(sum(r[6] for r in dh_rows), 1) if dh_rows else vm.get("totalDeadheadKm"),
        "turni": cs.get("totalDriverShifts") or len(ds) or None,
        "intero": st["byType"].get("intero", 0), "semiunico": st["byType"].get("semiunico", 0),
        "spezzato": st["byType"].get("spezzato", 0), "supplemento": st["byType"].get("supplemento", 0),
        "violazioni": st["violations"], "avvisi": st["warnings"],
        "lavoro": media(st["work"]), "nastro": media(st["nastro"]),
        "cambiLinea": sum(1 for c in cambi if not c["deposito"]), "cambiDeposito": sum(1 for c in cambi if c["deposito"]),
        "fermaMax": max((c["ferma"] for c in cambi), default=0),
        "auto": cs.get("companyCarsMaxSimultaneous"),
        "costoVetture": vcost, "costoGuida": ccost, "costo": vcost + ccost,
        "incasso": eco["incasso"] if eco else None, "margine": eco["margine"] if eco else None,
        "copertura": eco["copertura"] if eco else None,
    }


# (chiave, etichetta, formato, verso buono: -1 meno e' meglio, +1 piu' e' meglio, 0 neutro)
_VOCI: list[tuple[str, str, Callable[[Any], str], int]] = [
    ("corse", "Corse", lambda v: fmt_n(v), 0),
    ("vetture", "Vetture", lambda v: fmt_n(v), -1),
    ("kmLinea", "km in linea (dai percorsi)", lambda v: fmt_n(v, 1), 0),
    ("kmVuoto", "km a vuoto", lambda v: fmt_n(v, 1), -1),
    ("turni", "Turni guida", lambda v: fmt_n(v), -1),
    ("intero", "di cui interi", lambda v: fmt_n(v), 0),
    ("semiunico", "di cui semiunici", lambda v: fmt_n(v), -1),
    ("spezzato", "di cui spezzati", lambda v: fmt_n(v), -1),
    ("supplemento", "di cui supplementi", lambda v: fmt_n(v), -1),
    ("violazioni", "Violazioni normative", lambda v: fmt_n(v), -1),
    ("avvisi", "Avvisi", lambda v: fmt_n(v), -1),
    ("lavoro", "Lavoro medio", lambda v: hm(v), 0),
    ("nastro", "Nastro medio", lambda v: hm(v), -1),
    ("caricoMedio", "Indice di carico medio (0–100)", lambda v: fmt_n(v, 1), -1),
    ("caricoMax", "Indice del turno più pesante", lambda v: fmt_n(v), -1),
    ("pesanti", "Turni pesanti (indice ≥ 60)", lambda v: fmt_n(v), -1),
    ("leggeri", "Turni leggeri (indice < 40)", lambda v: fmt_n(v), 1),
    ("quotaGuida", "Lavoro passato alla guida", lambda v: f"{fmt_n(v, 1)} %", -1),
    ("staffettaMax", "Guida senza scendere (max)", lambda v: hm(v), -1),
    ("oltre2h", "Turni oltre 2h senza scendere", lambda v: fmt_n(v), -1),
    ("senzaPausaMax", "Senza una pausa di 15′ (max)", lambda v: hm(v), -1),
    ("cambiLinea", "Cambi in linea", lambda v: fmt_n(v), -1),
    ("cambiDeposito", "Cambi in deposito", lambda v: fmt_n(v), 0),
    ("fermaMax", "Vettura ferma senza conducente (max)", lambda v: f"{fmt_n(v)}′", -1),
    ("auto", "Auto aziendali (picco)", lambda v: fmt_n(v), -1),
    ("costoVetture", "Costo vetture", lambda v: fmt_eur(v), -1),
    ("costoGuida", "Costo guida", lambda v: fmt_eur(v), -1),
    ("costo", "Costo giornaliero", lambda v: fmt_eur(v), -1),
    ("incasso", "Incasso giornaliero", lambda v: fmt_eur(v), 1),
    ("margine", "Margine giornaliero", lambda v: fmt_eur(v), 1),
    ("copertura", "Copertura del costo", lambda v: f"{fmt_n(v, 1)} %", 1),
]


def differenza(a: Any, b: Any, fmt: Callable[[Any], str], verso: int) -> tuple[str, str]:
    """(testo della differenza B − A, classe: meglio | peggio | uguale | '')."""
    if not isinstance(a, (int, float)) or not isinstance(b, (int, float)):
        return "–", ""
    d = b - a
    if abs(d) < 0.005:
        return "=", "uguale"
    testo = ("+" if d > 0 else "−") + fmt(abs(d))
    if verso == 0:
        return testo, ""
    return testo, "meglio" if (d > 0) == (verso > 0) else "peggio"


def _cella(testo: str, classe: str) -> str:
    colore = {"meglio": rc.STATUS["good"], "peggio": rc.STATUS["critical"]}.get(classe)
    stile = f' style="color:{colore};font-weight:600"' if colore else ""
    return f"<span{stile}>{esc(testo)}</span>"


def render_cover(d: dict) -> str:
    m = d.get("meta") or {}
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    ma, mb = a.get("meta") or {}, b.get("meta") or {}
    title = m.get("title") or "Confronto fra due piani di esercizio"
    out = ['<section class="copertina">',
           '<div class="marchio"><span class="bollo"></span>'
           f'<span class="chi">{esc(m.get("company") or "Piano di esercizio")}</span>'
           '<span class="prodotto">Cerbero</span></div>',
           f"<h1>{esc(title)}</h1>"]
    voci = [("Progetto", ma.get("projectName")), ("Unità di validità", ma.get("udpName")),
            ("Giorno di servizio", ma.get("serviceDate")), ("Piano A", nome_piano(a)), ("Piano B", nome_piano(b)),
            ("Redatta da", m.get("author")), ("Prodotta il", m.get("generatedAt"))]
    if mb.get("udpName") and mb.get("udpName") != ma.get("udpName"):
        voci.insert(2, ("Unità di validità di B", mb.get("udpName")))
    righe = "".join(f'<div class="voce"><dt>{esc(k)}</dt><dd>{esc(str(v))}</dd></div>' for k, v in voci if v)
    out.append(f'<dl class="frontespizio">{righe}</dl>')
    out.append('<nav class="toc"><div class="toc-t">Indice</div>'
               + "".join(f'<div><a href="#{i_}">{esc(t)}</a></div>' for i_, t in TOC) + "</nav>")
    out.append("</section>")
    return "".join(out)


def render_sintesi(d: dict) -> str:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    ka, kb = indicatori(a), indicatori(b)
    stessi_tm = (a.get("meta") or {}).get("scenarioId") == (b.get("meta") or {}).get("scenarioId")
    out = [rb.section("sintesi", "1. Sintesi del confronto", first=True)]
    if stessi_tm:
        out.append(rb.para("I due piani hanno <b>gli stessi turni macchina</b> "
                           f'(«{esc((a.get("meta") or {}).get("scenarioName") or "")}»): '
                           "vetture, km e incasso coincidono, le differenze stanno nei turni guida."))
    else:
        out.append(rb.para("I due piani hanno turni macchina diversi: cambiano anche vetture, km a vuoto e, "
                           "se cambiano le corse, km in linea e incasso."))
    righe = []
    for chiave, etichetta, fmt, verso in _VOCI:
        va, vb = ka.get(chiave), kb.get(chiave)
        if va is None and vb is None:
            continue
        diff, classe = differenza(va, vb, fmt, verso)
        righe.append((etichetta, "–" if va is None else fmt(va), "–" if vb is None else fmt(vb), _cella(diff, classe)))
    out.append(rb.table(["Voce", "A", "B", "B − A"], righe, numeric_from=1))
    out.append(rb.para('<span class="small">A = ' + esc(nome_piano(a)) + " · B = " + esc(nome_piano(b))
                       + ". In verde le differenze a favore di B, in rosso quelle a sfavore; le voci senza un verso "
                         "buono (corse, km in linea, lavoro medio) restano neutre.</span>"))
    frasi = []
    if isinstance(ka.get("turni"), int) and isinstance(kb.get("turni"), int) and ka["turni"] != kb["turni"]:
        dt = kb["turni"] - ka["turni"]
        frasi.append(f'B ha {abs(dt)} {"turno" if abs(dt) == 1 else "turni"} guida {"in meno" if dt < 0 else "in più"} di A')
    dc = kb["costo"] - ka["costo"]
    if abs(dc) >= 0.5:
        frasi.append(f'costa {fmt_eur(abs(dc))} al giorno {"in meno" if dc < 0 else "in più"}')
    if ka.get("margine") is not None and kb.get("margine") is not None:
        dm = kb["margine"] - ka["margine"]
        if abs(dm) >= 0.5:
            frasi.append(f'il margine {"migliora" if dm > 0 else "peggiora"} di {fmt_eur(abs(dm))}')
    if frasi:
        out.append(rb.para("In sintesi: " + ", ".join(frasi) + "."))
    return "".join(out)


def render_guida(d: dict) -> str:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    da = rb.g(a, "final", "crew", "driverShifts", default=[]) or []
    db = rb.g(b, "final", "crew", "driverShifts", default=[]) or []
    out = [rb.section("guida", "2. Turni guida")]
    if not da and not db:
        out.append(rb.para("<i>Nessuno dei due piani porta turni guida.</i>"))
        return "".join(out)
    sa, sb = rb.crew_stats(da), rb.crew_stats(db)
    tipi = [k for k in rb.DUTY_TYPE_ORDER if sa["byType"].get(k) or sb["byType"].get(k)]
    if tipi:
        out.append(rc.columns([rb.DUTY_TYPE_LABEL[k] for k in tipi],
                              [("A", [sa["byType"].get(k, 0) for k in tipi]), ("B", [sb["byType"].get(k, 0) for k in tipi])],
                              "Turni per tipo", unit="turni", height=220))
    fasce = list(range(240, 600, 30))
    conta = lambda vals: [sum(1 for v in vals if lo <= v < lo + 30) for lo in fasce]  # noqa: E731
    out.append(rc.columns([hm(lo) for lo in fasce], [("A", conta(sa["nastro"])), ("B", conta(sb["nastro"]))],
                          "Distribuzione del nastro", unit="turni", height=240,
                          subtitle="Turni per fascia di nastro (classi di 30 minuti, dalle 4h00 alle 10h00)."))
    out.append(rc.columns([hm(lo) for lo in fasce], [("A", conta(sa["work"])), ("B", conta(sb["work"]))],
                          "Distribuzione del lavoro", unit="turni", height=240,
                          subtitle="Turni per fascia di lavoro pagato (classi di 30 minuti)."))
    out.append(render_carico_confronto(da, db))
    return "".join(out)


def render_carico_confronto(da: list, db: list) -> str:
    """Il carico di lavoro di A e di B con la stessa regola (carico_turni.py)."""
    ca, cb = ct.carico_del_piano(da), ct.carico_del_piano(db)
    if not ca["n"] and not cb["n"]:
        return ""
    out = ["<h3>Carico di lavoro</h3>"]
    fasce = list(range(0, 100, 10))
    conta = lambda c: [sum(1 for k in c["turni"] if lo <= k["indice"] < lo + 10 or (lo == 90 and k["indice"] >= 100)) for lo in fasce]  # noqa: E731
    out.append(rc.columns([f"{lo}–{lo + 9}" for lo in fasce], [("A", conta(ca)), ("B", conta(cb))],
                          "Turni per indice di carico", unit="turni", height=240,
                          subtitle="Quanti turni per fascia di 10 punti: a sinistra i leggeri, da 60 in su i pesanti."))
    frasi = []
    for lettera, c in (("A", ca), ("B", cb)):
        if c["n"]:
            piu = c["turni"][0]
            frasi.append(f'in {lettera} {rb.classi_in_parole(c)}, indice medio '
                         f'{fmt_n(c["indiceMedio"], 0)}; il più pesante è il {esc(piu["turno"])} ({piu["indice"]}'
                         + (f': {esc("; ".join(piu["motivi"]))}' if piu["motivi"] else "") + ")")
    out.append(rb.para("Con la stessa regola per i due piani: " + "; ".join(frasi) + "."))
    out.append(rb.para(f'<span class="small">{esc(rb.NOTA_CARICO)}</span>'))
    return "".join(out)


def render_macchina(d: dict) -> str:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    va = rb.g(a, "final", "vsp", "vehicleShifts", default=[]) or []
    vb = rb.g(b, "final", "vsp", "vehicleShifts", default=[]) or []
    out = [rb.section("macchina", "3. Turni macchina")]
    if (a.get("meta") or {}).get("scenarioId") == (b.get("meta") or {}).get("scenarioId"):
        out.append(rb.para("Stessi turni macchina per A e B: nessuna differenza da mostrare qui."))
        return "".join(out)
    la, ca = rb.vehicles_by_hour(va)
    lb, cb = rb.vehicles_by_hour(vb)
    ore = sorted(set(la) | set(lb), key=lambda h: (int(h) - 3) % 24)
    if ore:
        pa, pb = dict(zip(la, ca)), dict(zip(lb, cb))
        out.append(rc.lines(ore, [("A", [pa.get(h, 0) for h in ore]), ("B", [pb.get(h, 0) for h in ore])],
                            "Vetture in servizio per ora", unit="vetture",
                            subtitle="Vetture fuori dal deposito, ora per ora: il picco è il fabbisogno di flotta."))
    tipi_a = Counter(v.get("vehicleType") or "?" for v in va)
    tipi_b = Counter(v.get("vehicleType") or "?" for v in vb)
    tipi = sorted(set(tipi_a) | set(tipi_b))
    if tipi:
        out.append(rb.table(["Tipo di vettura", "A", "B"], [(t, tipi_a.get(t, 0), tipi_b.get(t, 0)) for t in tipi], numeric_from=1))
    return "".join(out)


def render_cambi(d: dict) -> str:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    out = [rb.section("cambi", "4. Cambi in linea")]
    perl: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0, 0])
    for i, x in enumerate((a, b)):
        for c in rb.cambi_del_piano(x):
            perl[c["luogo"]][i * 2 + (1 if c["deposito"] else 0)] += 1
    if not perl:
        out.append(rb.para("Nessun cambio in nessuno dei due piani."))
        return "".join(out)
    righe = sorted(perl.items(), key=lambda kv: (-sum(kv[1]), kv[0]))
    out.append(rb.table(["Luogo", "A in linea", "B in linea", "A in deposito", "B in deposito"],
                        [(lg, v[0], v[2], v[1], v[3]) for lg, v in righe], numeric_from=1,
                        total=("Totale", sum(v[0] for _, v in righe), sum(v[2] for _, v in righe),
                               sum(v[1] for _, v in righe), sum(v[3] for _, v in righe))))
    out.append(rb.para('<span class="small">Lo schema dei cambi, vettura per vettura, è nella relazione di ciascun piano (sezione 6.3).</span>'))
    return "".join(out)


def render_incasso(d: dict) -> str:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    ea, eb = rb.economia(a), rb.economia(b)
    out = [rb.section("incasso", "5. Incasso per rete")]
    if ea is None and eb is None:
        out.append(rb.para("<i>Incasso non calcolato per nessuno dei due piani.</i>"))
        return "".join(out)
    per: dict[str, list] = {}
    for i, e in enumerate((ea, eb)):
        for r in (e or {}).get("reti") or []:
            v = per.setdefault(r.get("nome") or r.get("rete"), [None, None])
            v[i] = float(r.get("euro") or 0)
    righe = []
    for nome, (x, y) in per.items():
        diff, classe = differenza(x, y, lambda v: fmt_eur(v, 2), 1)
        righe.append((nome, "–" if x is None else fmt_eur(x, 2), "–" if y is None else fmt_eur(y, 2), _cella(diff, classe)))
    tot_a = ea["incasso"] if ea else None
    tot_b = eb["incasso"] if eb else None
    out.append(rb.table(["Rete", "A", "B", "B − A"], righe, numeric_from=1,
                        total=("Totale", "–" if tot_a is None else fmt_eur(tot_a, 2), "–" if tot_b is None else fmt_eur(tot_b, 2),
                               differenza(tot_a, tot_b, lambda v: fmt_eur(v, 2), 1)[0])))
    return "".join(out)


def _vincoli(x: dict) -> str:
    vg = rb.g(x, "final", "params", "crewConfig", "bds", "vincoliGlobali", default=[]) or []
    voci = [str(v.get("label") or v.get("tipo")) for v in vg if isinstance(v, dict)]
    return ", ".join(voci) if voci else "nessuno"


def render_parametri(d: dict) -> str:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    out = [rb.section("parametri", "6. Come sono stati calcolati")]
    pa = rb.g(a, "final", "params", default={}) or {}
    pb = rb.g(b, "final", "params", default={}) or {}
    pesi = lambda p: ", ".join(f"{k} {v}" for k, v in sorted((p.get("weights") or {}).items())) or "predefiniti"  # noqa: E731
    servizio = lambda p: rb.g(p, "crewConfig", "bds", "serviceType", default=None) or "–"  # noqa: E731
    righe = [("Turni macchina", (a.get("meta") or {}).get("scenarioName") or "–", (b.get("meta") or {}).get("scenarioName") or "–"),
             ("Turni guida", (a.get("meta") or {}).get("dssName") or "–", (b.get("meta") or {}).get("dssName") or "–"),
             ("Regole dei turni", servizio(pa), servizio(pb)),
             ("Vincoli globali", _vincoli(a), _vincoli(b)),
             ("Pesi del calcolo turni guida", pesi(pa), pesi(pb)),
             ("Auto aziendali (tetto)", fmt_n(pa.get("companyCars")) if pa.get("companyCars") is not None else "–",
              fmt_n(pb.get("companyCars")) if pb.get("companyCars") is not None else "–")]
    out.append(rb.table(["", "A", "B"], righe, numeric_from=3))
    diverse = [r[0] for r in righe[2:] if r[1] != r[2]]
    if diverse:
        out.append(rb.para("I due piani sono stati calcolati con impostazioni diverse ("
                           + esc(", ".join(diverse).lower())
                           + "): una parte della differenza viene da lì, non solo dalla soluzione trovata."))
    return "".join(out)


def build(d: dict) -> str:
    m = d.get("meta") or {}
    title = m.get("title") or "Confronto fra due piani di esercizio"
    capitoli = [(render_cover, "copertina"), (render_sintesi, "sintesi"), (render_guida, "turni guida"),
                (render_macchina, "turni macchina"), (render_cambi, "cambi"), (render_incasso, "incasso"),
                (render_parametri, "parametri")]
    body = "".join(rb._capitolo(r, d, nome) for r, nome in capitoli)
    return (f'<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{esc(title)}</title><style>{rc.CSS}</style></head><body><div class="page">{body}'
            f'<p class="meta">Confronto generato automaticamente da Cerbero · {esc(m.get("generatedAt") or "")}</p></div></body></html>')


def summary_of(d: dict) -> dict:
    a, b = d["confronto"]["a"], d["confronto"]["b"]
    ka, kb = indicatori(a), indicatori(b)
    campi = ("vetture", "turni", "intero", "semiunico", "spezzato", "supplemento", "violazioni", "costo", "incasso", "margine",
             "caricoMedio", "pesanti")
    tondo = lambda v: round(v, 2) if isinstance(v, float) else v  # noqa: E731
    return {"confronto": True, "a": {"nome": nome_piano(a), **{k: tondo(ka.get(k)) for k in campi}},
            "b": {"nome": nome_piano(b), **{k: tondo(kb.get(k)) for k in campi}},
            "sections": [t for _, t in TOC]}
