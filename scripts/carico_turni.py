#!/usr/bin/env python3
"""IL CARICO DI LAVORO dei turni guida: quanto pesa un turno a chi lo guida.

Numero dei turni, ore pagate e costo dicono quanto costa il piano. A chi guida
interessa altro: quanta parte del lavoro passa al volante, quanto a lungo si va
avanti senza scendere dal bus, quando arriva una pausa vera, se il turno
comincia all'alba o finisce di notte. L'INDICE DI CARICO mette queste cose in
un numero da 0 a 100, sempre con la stessa regola. La stessa regola, con gli
stessi casi di prova, sta in artifacts/api-server/src/lib/carico-turni.ts per il
Confronto Scenari: la relazione e il confronto dello stesso piano non dicono
mai due numeri diversi (tests/fixtures/carico_turni_casi.json).

L'indice si legge dagli orari del turno salvato (le corse delle riprese, in
minuti interi come il motore), non dal reale. Dove la percorrenza programmata
contiene già un margine (un'andata lunga, per esempio) l'autista nella realtà
si ferma un po' di più di quanto dice l'orario.

Le cinque parti dell'indice (in punti):
  lavoro     30 × lavoro ÷ 7h15, al massimo 30;
  guida      25 × (quota di guida − 50%) ÷ 40%: 0 fino al 50% del lavoro al
             volante, pieno dal 90%;
  staffetta  25 × (guida senza scendere − 1h) ÷ 2h: corse una dietro l'altra
             con soste sotto i 5′; 0 fino a 1h, pieno da 3h;
  pause      10 × (tempo senza una pausa di 15′ − 3h) ÷ 2h: 0 fino a 3h,
             pieno da 5h;
  orario     5 se il turno comincia prima delle 6:00, 5 se finisce dopo le 22:00.
Classi: leggero sotto 40, medio da 40 a 59, pesante da 60.
"""
from __future__ import annotations

import math
from typing import Any

# soglie e pesi: le stesse di lib/carico-turni.ts
TETTO_LAVORO = 435          # 7h15, il lavoro massimo dell'intero
SOSTA_SCENDE = 5            # sotto questa sosta l'autista non scende dal bus
PAUSA_VERA = 15             # la sosta minima al capolinea dell'intero
PRESTO = 6 * 60             # comincia prima delle 6:00
TARDI = 22 * 60             # finisce dopo le 22:00
PESANTE = 60
MEDIO = 40
PESI = {"lavoro": 30, "guida": 25, "staffetta": 25, "pause": 10, "orario": 10}

CLASSI = ("pesante", "medio", "leggero")


def _num(v: Any) -> float | None:
    """Un numero, o una stringa che lo è; né i booleani né le stringhe vuote (come in lib/carico-turni.ts)."""
    if v is None or isinstance(v, bool) or (isinstance(v, str) and not v.strip()):
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _clamp(x: float) -> float:
    return 0.0 if x < 0 else 1.0 if x > 1 else x


def arrotonda(x: float) -> int:
    """Come Math.round di JavaScript (mezzo in su), non come round() di Python."""
    return int(math.floor(x + 0.5))


def classe(indice: int) -> str:
    return "pesante" if indice >= PESANTE else "medio" if indice >= MEDIO else "leggero"


def _corse_delle_riprese(d: dict) -> list[list[tuple[float, float]]]:
    out = []
    for r in d.get("riprese") or []:
        cs = []
        for t in (r or {}).get("trips") or []:
            a, b = _num((t or {}).get("departureMin")), _num((t or {}).get("arrivalMin"))
            if a is not None and b is not None and b >= a:
                cs.append((a, b))
        cs.sort()
        if cs:
            out.append(cs)
    return out


def _tratto_piu_lungo(cs: list[tuple[float, float]], soglia: float) -> float:
    """Il tratto più lungo di corse una dietro l'altra con soste sotto la soglia."""
    best, i = 0.0, 0
    while i < len(cs):
        j = i
        while j + 1 < len(cs) and cs[j + 1][0] - cs[j][1] < soglia:
            j += 1
        best = max(best, cs[j][1] - cs[i][0])
        i = j + 1
    return best


def _ora(m: float) -> str:
    m = int(m)
    return f"{(m // 60) % 24:02d}:{m % 60:02d}"


def _durata(m: float) -> str:
    m = int(round(m))
    return f"{m // 60}h{m % 60:02d}"


def carico_del_turno(d: dict) -> dict:
    """Il carico di UN turno guida salvato (driverShifts[i])."""
    rip = _corse_delle_riprese(d)
    guida = sum(b - a for cs in rip for a, b in cs)
    soste = [cs[k + 1][0] - cs[k][1] for cs in rip for k in range(len(cs) - 1)]
    lavoro = _num(d.get("workMin")) or 0.0
    if lavoro <= 0:
        lavoro = guida
    staffetta = max((_tratto_piu_lungo(cs, SOSTA_SCENDE) for cs in rip), default=0.0)
    senza_pausa = max((_tratto_piu_lungo(cs, PAUSA_VERA) for cs in rip), default=0.0)
    pause = sum(1 for s in soste if s >= PAUSA_VERA) + max(0, len(rip) - 1)
    inizio = _num(d.get("nastroStartMin"))
    fine = _num(d.get("nastroEndMin"))
    if inizio is None and rip:
        inizio = min(cs[0][0] for cs in rip)
    if fine is None and rip:
        fine = max(cs[-1][1] for cs in rip)
    quota = guida / lavoro if lavoro > 0 else 0.0
    punti = {
        "lavoro": PESI["lavoro"] * min(1.0, lavoro / TETTO_LAVORO),
        "guida": PESI["guida"] * _clamp((quota - 0.5) / 0.4),
        "staffetta": PESI["staffetta"] * _clamp((staffetta - 60) / 120),
        "pause": PESI["pause"] * _clamp((senza_pausa - 180) / 120),
        "orario": (5.0 if inizio is not None and inizio < PRESTO else 0.0) + (5.0 if fine is not None and fine > TARDI else 0.0),
    }
    indice = arrotonda(sum(punti.values()))
    motivi = []
    if staffetta >= 120:
        motivi.append(f"{_durata(staffetta)} di guida senza scendere")
    if senza_pausa >= 240:
        motivi.append(f"{_durata(senza_pausa)} senza una pausa di 15′")
    if quota >= 0.8:
        motivi.append(f"{arrotonda(quota * 100)}% del lavoro alla guida")
    if lavoro >= 420:
        motivi.append(f"{_durata(lavoro)} di lavoro")
    if inizio is not None and inizio < PRESTO:
        motivi.append(f"comincia alle {_ora(inizio)}")
    if fine is not None and fine > TARDI:
        motivi.append(f"finisce alle {_ora(fine)}")
    return {
        "turno": d.get("driverId"), "tipo": d.get("type"),
        "lavoro": lavoro, "guida": guida, "quotaGuida": quota,
        "staffetta": staffetta, "senzaPausa": senza_pausa, "pause": pause,
        "sostaMedia": (sum(soste) / len(soste)) if soste else None,
        "inizio": inizio, "fine": fine,
        "punti": punti, "indice": indice, "classe": classe(indice), "motivi": motivi,
    }


def carico_del_piano(driver_shifts: list[dict]) -> dict:
    """Il carico di tutti i turni guida di un piano, dal più pesante."""
    turni = sorted((carico_del_turno(d) for d in driver_shifts or [] if isinstance(d, dict)),
                   key=lambda k: (-k["indice"], str(k["turno"] or "")))
    n = len(turni)
    if n == 0:
        return {"turni": [], "n": 0}
    lavoro = sum(k["lavoro"] for k in turni)
    guida = sum(k["guida"] for k in turni)
    peggio_staffetta = max(turni, key=lambda k: k["staffetta"])
    peggio_pausa = max(turni, key=lambda k: k["senzaPausa"])
    return {
        "turni": turni, "n": n,
        "indiceMedio": sum(k["indice"] for k in turni) / n,
        "indiceMax": turni[0]["indice"], "turnoPiuPesante": turni[0]["turno"],
        "pesanti": sum(1 for k in turni if k["classe"] == "pesante"),
        "medi": sum(1 for k in turni if k["classe"] == "medio"),
        "leggeri": sum(1 for k in turni if k["classe"] == "leggero"),
        "quotaGuida": guida / lavoro if lavoro > 0 else 0.0,
        "guidaMedia": guida / n,
        "staffettaMax": peggio_staffetta["staffetta"], "staffettaTurno": peggio_staffetta["turno"],
        "senzaPausaMax": peggio_pausa["senzaPausa"], "senzaPausaTurno": peggio_pausa["turno"],
        "oltre2hSenzaScendere": sum(1 for k in turni if k["staffetta"] >= 120),
        "oltre4hSenzaPausa": sum(1 for k in turni if k["senzaPausa"] >= 240),
        "comincianoPresto": sum(1 for k in turni if k["inizio"] is not None and k["inizio"] < PRESTO),
        "finisconoTardi": sum(1 for k in turni if k["fine"] is not None and k["fine"] > TARDI),
    }
