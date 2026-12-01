#!/usr/bin/env python3
"""Grafici SVG per la relazione (solo libreria standard).

Metodo: la forma la sceglie il compito del dato (grandezza → barre, andamento →
linea, identità → serie categoriche in ordine FISSO, distribuzione → istogramma,
tempo-spazio → Gantt); il colore arriva per ultimo e viene dalla tavolozza di
riferimento validata (8 tinte categoriche in ordine fisso, sequenziale blu,
stato riservato). Segni sottili: barre ≤ 24px con estremità dati arrotondata,
linee 2px, marcatori ≥ 8px con anello di superficie, griglia a filo 1px piena,
etichette in inchiostro testo (mai nel colore della serie), legenda sempre
presente da 2 serie in su, tabella gemella per ogni grafico.
"""
from __future__ import annotations

import base64
import html
import math
import os
import re
import sys
import urllib.parse
import urllib.request
from typing import Iterable, Sequence

# ── Tavolozza di riferimento (light: la relazione è un documento stampabile) ──
SERIES = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#4a3aa7", "#e34948"]
SEQ = {100: "#cde2fb", 200: "#9ec5f4", 300: "#6da7ec", 400: "#3987e5", 500: "#256abf", 600: "#184f95", 700: "#0d366b"}
STATUS = {"good": "#0ca30c", "warning": "#fab219", "serious": "#ec835a", "critical": "#d03b3b"}
SURFACE = "#fcfcfb"
INK = "#0b0b0b"
INK2 = "#52514e"
MUTED = "#898781"
GRID = "#e1e0d9"
AXIS = "#c3c2b7"
DEEMPH = "#c3c2b7"      # serie di contesto (enfasi su una sola)
# «Inter Relazione» e' Inter incorporato nella relazione ufficiale (assets/fonts):
# li' il testo dei grafici e' lo stesso su ogni macchina. Altrove (relazione
# lunga, fogli turno) il nome non c'e' e vale il font di sistema che segue.
FONT = '"Inter Relazione",system-ui,-apple-system,"Segoe UI",sans-serif'


def ora_asse(minuti) -> str:
    """L'ora su un asse dei tempi: «5:00»; dopo mezzanotte «1:00⁺¹», non «25:00»."""
    m = int(minuti)
    return f"{(m // 60) % 24}:{m % 60:02d}" + ("⁺¹" if m >= 1440 else "")


def _luminanza(hex_: str) -> float:
    """Luminanza relativa WCAG di un colore «#rrggbb»."""
    c = [int(hex_[k:k + 2], 16) / 255 for k in (1, 3, 5)]
    c = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def contrasto_su_bianco(hex_: str) -> float:
    return 1.05 / (_luminanza(hex_) + 0.05)


def colore_tratto(colore: str | None) -> str | None:
    """Il colore di una linea per tratti e punti sottili (mappe, pannelli,
    Gantt, barre impilate). Sul bianco un tratto si vede se ha un contrasto di
    almeno 3:1 (WCAG per gli elementi grafici): i colori ufficiali chiari, come
    il giallo o il celeste, non ci arrivano. Allora lo si scurisce tenendo la
    tinta: stessa tonalita' e saturazione, si abbassa solo la luminosita' (HLS)
    quanto basta. I colori gia' leggibili restano come sono; il bollino della
    linea tiene sempre il colore ufficiale."""
    import colorsys
    c = str(colore or "").strip()
    if not re.fullmatch(r"#?[0-9a-fA-F]{6}", c):
        return colore
    c = "#" + c.lstrip("#").lower()
    if contrasto_su_bianco(c) >= 3.0:
        return c
    r, g, b = (int(c[k:k + 2], 16) / 255 for k in (1, 3, 5))
    h, l, s_ = colorsys.rgb_to_hls(r, g, b)

    def da_hls(ll: float) -> str:
        rr, gg, bb = colorsys.hls_to_rgb(h, ll, s_)
        return "#" + "".join(f"{round(v * 255):02x}" for v in (rr, gg, bb))
    basso, alto = 0.0, l          # cerca la luminosita' piu' alta con contrasto >= 3
    for _ in range(30):
        m = (basso + alto) / 2
        if contrasto_su_bianco(da_hls(m)) >= 3.0:
            basso = m
        else:
            alto = m
    return da_hls(basso)


def esc(s) -> str:
    return html.escape(str(s if s is not None else ""), quote=True)


def hm(m: float | int | None) -> str:
    if m is None:
        return "–"
    m = int(round(m))
    return f"{m // 60}:{m % 60:02d}"


def _numero(v) -> float | None:
    """Il valore se e' un numero, altrimenti niente.

    I formattatori ricevono quello che c'e' nel dossier, e il dossier cambia
    forma nel tempo: un campo che ieri era un numero puo' diventare un oggetto
    (e' successo con l'ancora del ciclo e con l'attesa delle coincidenze). Una
    cella vuota e' un difetto da correggere; una relazione che non si genera
    e' un documento che non esiste. Qui si sceglie la cella vuota."""
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        try:
            return float(v.replace(",", "."))
        except ValueError:
            return None
    return None


def fmt_eur(v: float | None, dec: int = 0) -> str:
    n = _numero(v)
    if n is None:
        return "–"
    s = f"{abs(n):,.{dec}f}".replace(",", "X").replace(".", ",").replace("X", ".")
    # un importo negativo (un margine in perdita) col segno davanti: «−€ 602», non «€ -602»
    return f"−€ {s}" if n < 0 and s.strip("0,.") else f"€ {s}"


def fmt_n(v: float | None, dec: int = 0) -> str:
    n = _numero(v)
    if n is None:
        return "–"
    return f"{n:,.{dec}f}".replace(",", "X").replace(".", ",").replace("X", ".")


def _nice_step(span: float, target: int = 5) -> float:
    if span <= 0:
        return 1.0
    raw = span / target
    mag = 10 ** math.floor(math.log10(raw))
    for m in (1, 2, 2.5, 5, 10):
        if raw <= m * mag:
            return m * mag
    return 10 * mag


def _rounded_bar_h(x: float, y: float, w: float, h: float, color: str, r: float = 4.0, title: str = "") -> str:
    """Barra orizzontale: base squadrata a sinistra, estremità dati arrotondata."""
    w = max(0.0, w)
    r = min(r, w / 2, h / 2)
    if w <= 0:
        return ""
    d = (f"M{x:.1f},{y:.1f} H{x + w - r:.1f} Q{x + w:.1f},{y:.1f} {x + w:.1f},{y + r:.1f} "
         f"V{y + h - r:.1f} Q{x + w:.1f},{y + h:.1f} {x + w - r:.1f},{y + h:.1f} H{x:.1f} Z")
    t = f"<title>{esc(title)}</title>" if title else ""
    return f'<path d="{d}" fill="{color}">{t}</path>'


def _rounded_col(x: float, y: float, w: float, h: float, color: str, r: float = 4.0, title: str = "") -> str:
    """Colonna: base squadrata, cima arrotondata."""
    h = max(0.0, h)
    r = min(r, w / 2, h / 2)
    if h <= 0:
        return ""
    d = (f"M{x:.1f},{y + h:.1f} V{y + r:.1f} Q{x:.1f},{y:.1f} {x + r:.1f},{y:.1f} "
         f"H{x + w - r:.1f} Q{x + w:.1f},{y:.1f} {x + w:.1f},{y + r:.1f} V{y + h:.1f} Z")
    t = f"<title>{esc(title)}</title>" if title else ""
    return f'<path d="{d}" fill="{color}">{t}</path>'


def _legend(names: Sequence[str], colors: Sequence[str]) -> str:
    if len(names) < 2:
        return ""
    items = "".join(
        f'<span class="lg"><i style="background:{c}"></i>{esc(n)}</span>' for n, c in zip(names, colors))
    return f'<div class="legend">{items}</div>'


def _table(headers: Sequence[str], rows: Iterable[Sequence], caption: str = "", numeric_from: int = 1) -> str:
    th = "".join(f"<th>{esc(h)}</th>" for h in headers)
    body = []
    for r in rows:
        cells = "".join(
            f'<td class="{"num" if i >= numeric_from else ""}">{esc(c)}</td>' for i, c in enumerate(r))
        body.append(f"<tr>{cells}</tr>")
    cap = f"<summary>{esc(caption or 'Tabella dei dati')}</summary>"
    return (f'<details class="tv">{cap}<table><thead><tr>{th}</tr></thead>'
            f'<tbody>{"".join(body)}</tbody></table></details>')


def figure(title: str, svg: str, subtitle: str = "", legend: str = "", table: str = "", note: str = "",
           classe: str = "") -> str:
    """classe: classi in piu' sul <figure> (per esempio «divisibile», per un
    grafico fatto di file di pannelli che in stampa puo' andare a pagina nuova
    fra una fila e l'altra)."""
    sub = f'<p class="fig-sub">{esc(subtitle)}</p>' if subtitle else ""
    nt = f'<p class="fig-note">{esc(note)}</p>' if note else ""
    cls = f"viz {classe}".strip()
    return (f'<figure class="{esc(cls)}"><figcaption><strong>{esc(title)}</strong>{sub}</figcaption>'
            f'{legend}{svg}{nt}{table}</figure>')


# ── Barre orizzontali (grandezza per categoria nominale: UNA tinta) ──
def bar_h(items: Sequence[tuple[str, float]], title: str, unit: str = "", subtitle: str = "",
          width: int = 720, label_w: int = 150, color: str = SERIES[0], fmt=None, note: str = "") -> str:
    fmt = fmt or (lambda v: fmt_n(v, 0))
    n = len(items)
    if n == 0:
        return ""
    bh, gap = 18, 8
    top, bottom = 8, 26
    height = top + n * (bh + gap) + bottom
    vmax = max((v for _, v in items), default=0) or 1
    plot_x, plot_w = label_w, width - label_w - 70
    # tante tacche quante ne stanno: in un grafico stretto le etichette
    # («10.000») non devono toccarsi, quindi almeno 56 unita' fra l'una e l'altra
    step = _nice_step(vmax, max(1, min(5, int(plot_w // 56))))
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
           f'role="img" aria-label="{esc(title)}">']
    # griglia verticale
    g = 0.0
    while g <= vmax + 1e-9:
        gx = plot_x + plot_w * g / vmax
        out.append(f'<line x1="{gx:.1f}" y1="{top}" x2="{gx:.1f}" y2="{height - bottom}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{gx:.1f}" y="{height - 8}" font-size="11" fill="{MUTED}" text-anchor="middle" font-family=\'{FONT}\'>{esc(fmt(g))}</text>')
        g += step
    for i, (name, v) in enumerate(items):
        y = top + i * (bh + gap)
        w = plot_w * v / vmax
        out.append(f'<text x="{plot_x - 8}" y="{y + bh - 4}" font-size="12" fill="{INK}" text-anchor="end" font-family=\'{FONT}\'>{esc(name)}</text>')
        out.append(_rounded_bar_h(plot_x, y, w, bh, color, title=f"{name}: {fmt(v)} {unit}".strip()))
        out.append(f'<text x="{plot_x + w + 6}" y="{y + bh - 4}" font-size="11" fill="{INK2}" font-family=\'{FONT}\'>{esc(fmt(v))}</text>')
    out.append(f'<line x1="{plot_x}" y1="{top}" x2="{plot_x}" y2="{height - bottom}" stroke="{AXIS}" stroke-width="1"/>')
    out.append("</svg>")
    tbl = _table(["Voce", unit or "Valore"], [(n_, fmt(v)) for n_, v in items], caption="Dati del grafico")
    return figure(title, "".join(out), subtitle=subtitle, table=tbl, note=note)


# ── Colonne raggruppate/impilate (serie categoriche in ordine fisso) ──
def columns(categories: Sequence[str], series: Sequence[tuple[str, Sequence[float]]], title: str,
            unit: str = "", subtitle: str = "", stacked: bool = False, width: int = 720, height: int = 300,
            fmt=None, note: str = "", colors: Sequence[str] | None = None) -> str:
    fmt = fmt or (lambda v: fmt_n(v, 0))
    colors = list(colors or SERIES)
    ncat, nser = len(categories), len(series)
    if ncat == 0 or nser == 0:
        return ""
    left, right, top, bottom = 56, 16, 12, 44
    pw, ph = width - left - right, height - top - bottom
    if stacked:
        vmax = max(sum(s[1][i] for s in series) for i in range(ncat)) or 1
    else:
        vmax = max(max(s[1]) for s in series) or 1
    step = _nice_step(vmax)
    vmax_axis = math.ceil(vmax / step) * step
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(title)}">']
    g = 0.0
    while g <= vmax_axis + 1e-9:
        gy = top + ph - ph * g / vmax_axis
        out.append(f'<line x1="{left}" y1="{gy:.1f}" x2="{left + pw}" y2="{gy:.1f}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{left - 8}" y="{gy + 4:.1f}" font-size="11" fill="{MUTED}" text-anchor="end" font-family=\'{FONT}\'>{esc(fmt(g))}</text>')
        g += step
    band = pw / ncat
    bar_w = min(24, (band * 0.7) / (1 if stacked else nser))
    for ci, cat in enumerate(categories):
        cx = left + band * ci + band / 2
        if stacked:
            acc = 0.0
            for si, (sname, vals) in enumerate(series):
                v = vals[ci]
                h = ph * v / vmax_axis
                y = top + ph - ph * (acc + v) / vmax_axis
                # gap di superficie 2px fra i segmenti
                seg_h = max(0.0, h - (2 if si > 0 else 0))
                if seg_h > 0:
                    out.append(_rounded_col(cx - bar_w / 2, y, bar_w, seg_h, colors[si % 8],
                                            r=4 if si == nser - 1 else 0, title=f"{cat} · {sname}: {fmt(v)} {unit}".strip()))
                acc += v
            tot = sum(s[1][ci] for s in series)
            ty = top + ph - ph * tot / vmax_axis - 5
            out.append(f'<text x="{cx:.1f}" y="{ty:.1f}" font-size="11" fill="{INK2}" text-anchor="middle" font-family=\'{FONT}\'>{esc(fmt(tot))}</text>')
        else:
            gw = bar_w * nser + 2 * (nser - 1)
            for si, (sname, vals) in enumerate(series):
                v = vals[ci]
                h = ph * v / vmax_axis
                x = cx - gw / 2 + si * (bar_w + 2)
                out.append(_rounded_col(x, top + ph - h, bar_w, h, colors[si % 8], title=f"{cat} · {sname}: {fmt(v)} {unit}".strip()))
        out.append(f'<text x="{cx:.1f}" y="{height - 26}" font-size="11" fill="{INK}" text-anchor="middle" font-family=\'{FONT}\'>{esc(cat)}</text>')
    out.append(f'<line x1="{left}" y1="{top + ph}" x2="{left + pw}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
    if unit:
        out.append(f'<text x="{left}" y="{height - 8}" font-size="10" fill="{MUTED}" font-family=\'{FONT}\'>{esc(unit)}</text>')
    out.append("</svg>")
    legend = _legend([s[0] for s in series], colors)
    rows = [[cat] + [fmt(s[1][i]) for s in series] for i, cat in enumerate(categories)]
    tbl = _table(["Categoria"] + [s[0] for s in series], rows, caption="Dati del grafico")
    return figure(title, "".join(out), subtitle=subtitle, legend=legend, table=tbl, note=note)


# ── Linee (andamento nel tempo; enfasi su una serie con le altre in grigio) ──
def lines(x_labels: Sequence[str], series: Sequence[tuple[str, Sequence[float]]], title: str,
          unit: str = "", subtitle: str = "", width: int = 720, height: int = 280, emphasis: str | None = None,
          fmt=None, note: str = "", step_line: bool = False, colori: Sequence[str] | None = None,
          y_min: float | None = None) -> str:
    fmt = fmt or (lambda v: fmt_n(v, 0))
    n = len(x_labels)
    if n == 0 or not series:
        return ""
    left, right, top, bottom = 48, 40, 12, 40
    pw, ph = width - left - right, height - top - bottom
    vmax = max(max(s[1]) for s in series) or 1
    # y_min: l'asse puo' non partire da zero (una velocita' fra 20 e 35 km/h si
    # legge meglio su 15-35 che su 0-35); la base e' scritta sull'asse
    base = float(y_min) if y_min is not None and y_min < vmax else 0.0
    step = _nice_step(vmax - base)
    vmax_axis = math.ceil(vmax / step) * step
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(title)}">']
    g = base
    while g <= vmax_axis + 1e-9:
        gy = top + ph - ph * (g - base) / (vmax_axis - base)
        out.append(f'<line x1="{left}" y1="{gy:.1f}" x2="{left + pw}" y2="{gy:.1f}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{left - 8}" y="{gy + 4:.1f}" font-size="11" fill="{MUTED}" text-anchor="end" font-family=\'{FONT}\'>{esc(fmt(g))}</text>')
        g += step
    xs = [left + pw * i / max(1, n - 1) for i in range(n)]
    every = max(1, n // 12)
    for i, lab in enumerate(x_labels):
        if i % every == 0 or i == n - 1:
            out.append(f'<text x="{xs[i]:.1f}" y="{height - 20}" font-size="11" fill="{INK}" text-anchor="middle" font-family=\'{FONT}\'>{esc(lab)}</text>')
    colors = []
    for si, (sname, vals) in enumerate(series):
        propria = colori[si] if colori and si < len(colori) else SERIES[si % 8]
        col = propria if (emphasis is None or sname == emphasis) else DEEMPH
        colors.append(col)
        pts = []
        for i, v in enumerate(vals):
            y = top + ph - ph * (v - base) / (vmax_axis - base)
            if step_line and i > 0:
                pts.append(f"{xs[i]:.1f},{top + ph - ph * (vals[i - 1] - base) / (vmax_axis - base):.1f}")
            pts.append(f"{xs[i]:.1f},{y:.1f}")
        out.append(f'<polyline points="{" ".join(pts)}" fill="none" stroke="{col}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><title>{esc(sname)}</title></polyline>')
        # marcatore finale con anello di superficie + etichetta all'estremo
        yl = top + ph - ph * (vals[-1] - base) / (vmax_axis - base)
        out.append(f'<circle cx="{xs[-1]:.1f}" cy="{yl:.1f}" r="6" fill="{SURFACE}"/><circle cx="{xs[-1]:.1f}" cy="{yl:.1f}" r="4" fill="{col}"/>')
        out.append(f'<text x="{xs[-1] + 8:.1f}" y="{yl + 4:.1f}" font-size="11" fill="{INK2}" font-family=\'{FONT}\'>{esc(fmt(vals[-1]))}</text>')
        # etichetta al massimo
        imax = max(range(len(vals)), key=lambda i: vals[i])
        ym = top + ph - ph * (vals[imax] - base) / (vmax_axis - base)
        if imax != len(vals) - 1:
            anchor = "start" if imax == 0 else "middle"
            out.append(f'<circle cx="{xs[imax]:.1f}" cy="{ym:.1f}" r="6" fill="{SURFACE}"/><circle cx="{xs[imax]:.1f}" cy="{ym:.1f}" r="4" fill="{col}"/>')
            out.append(f'<text x="{xs[imax] + (8 if imax == 0 else 0):.1f}" y="{ym - 8:.1f}" font-size="11" fill="{INK2}" text-anchor="{anchor}" font-family=\'{FONT}\'>{esc(fmt(vals[imax]))}</text>')
    out.append(f'<line x1="{left}" y1="{top + ph}" x2="{left + pw}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
    if unit:
        out.append(f'<text x="{left}" y="{height - 4}" font-size="10" fill="{MUTED}" font-family=\'{FONT}\'>{esc(unit)}</text>')
    out.append("</svg>")
    legend = _legend([s[0] for s in series], colors)
    rows = [[lab] + [fmt(s[1][i]) for s in series] for i, lab in enumerate(x_labels)]
    tbl = _table(["Ora"] + [s[0] for s in series], rows, caption="Dati del grafico")
    return figure(title, "".join(out), subtitle=subtitle, legend=legend, table=tbl, note=note)


# ── Istogramma (distribuzione di una grandezza: una tinta) ──
def histogram(values: Sequence[float], title: str, bin_min: float, bin_width: float, n_bins: int,
              subtitle: str = "", unit: str = "min", width: int = 720, height: int = 260,
              label=None, note: str = "", marker: float | None = None, marker_label: str = "",
              color: str | None = None) -> str:
    label = label or (lambda lo, hi: f"{fmt_n(lo)}–{fmt_n(hi)}")
    counts = [0] * n_bins
    for v in values:
        i = int((v - bin_min) // bin_width)
        if 0 <= i < n_bins:
            counts[i] += 1
        elif i >= n_bins:
            counts[-1] += 1
        else:
            counts[0] += 1
    cats = [label(bin_min + i * bin_width, bin_min + (i + 1) * bin_width) for i in range(n_bins)]
    fig = columns(cats, [("turni", counts)], title, unit="n. turni", subtitle=subtitle, width=width, height=height, note=note,
                  colors=[color] if color else None)
    if marker is not None and bin_width > 0:
        # linea di riferimento (es. limite normativo) disegnata come nota testuale: niente seconda scala
        fig = fig.replace("</figcaption>", f' <span class="fig-sub">Riferimento: {esc(marker_label)} = {esc(fmt_n(marker))} {esc(unit)}</span></figcaption>', 1)
    return fig


# ── Gantt tempo-spazio (turni macchina / turni guida) ──
GANTT_KIND_COLORS = {
    "trip": SERIES[0],          # corsa di linea
    "deadhead": SERIES[1],      # fuorilinea / trasferimento
    "pullout": SERIES[3],       # uscita/rientro deposito
    "layover": SEQ[200],        # sosta al capolinea
    "break": DEEMPH,            # interruzione (semiunico/spezzato)
    "car": SERIES[6],           # auto aziendale
}
GANTT_KIND_NAMES = {"trip": "corsa", "deadhead": "fuorilinea", "pullout": "deposito", "layover": "sosta", "break": "interruzione", "car": "auto aziendale"}


def gantt(rows: Sequence[dict], title: str, subtitle: str = "", width: int = 900, row_h: int = 16,
          t_min: int | None = None, t_max: int | None = None, note: str = "", label_w: int = 120,
          kinds: Sequence[str] = ("trip", "deadhead", "pullout", "layover", "break", "car"),
          colori: dict | None = None, etichette: bool = False) -> str:
    """rows: [{label, sub, segments: [{start, end, kind, text}]}] (minuti dalla mezzanotte).
    colori: {tipo: colore} al posto di quelli di GANTT_KIND_COLORS."""
    tinte = {**GANTT_KIND_COLORS, **(colori or {})}
    if not rows:
        return ""
    all_s = [s for r in rows for s in r.get("segments", [])]
    if not all_s:
        return ""
    t0 = t_min if t_min is not None else (min(s["start"] for s in all_s) // 60) * 60
    t1 = t_max if t_max is not None else (max(s["end"] for s in all_s) // 60 + 1) * 60
    span = max(60, t1 - t0)
    top, bottom, gap = 22, 10, 6
    height = top + len(rows) * (row_h + gap) + bottom
    px, pw = label_w, width - label_w - 12
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(title)}">']
    hstep = 60 if span <= 12 * 60 else 120
    t = t0
    while t <= t1:
        x = px + pw * (t - t0) / span
        out.append(f'<line x1="{x:.1f}" y1="{top - 4}" x2="{x:.1f}" y2="{height - bottom}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{x:.1f}" y="{top - 8}" font-size="10" fill="{MUTED}" text-anchor="middle" font-family=\'{FONT}\'>{ora_asse(t)}</text>')
        t += hstep
    for i, r in enumerate(rows):
        y = top + i * (row_h + gap)
        out.append(f'<text x="{px - 8}" y="{y + row_h - 4}" font-size="11" fill="{INK}" text-anchor="end" font-family=\'{FONT}\'>{esc(r.get("label", ""))}</text>')
        if r.get("sub"):
            out.append(f'<title>{esc(r["sub"])}</title>')
        for s in r.get("segments", []):
            x0 = px + pw * (s["start"] - t0) / span
            x1 = px + pw * (s["end"] - t0) / span
            w = max(0.0, x1 - x0 - 2)   # gap di superficie 2px fra segmenti contigui
            col = tinte.get(s.get("kind", "trip"), SERIES[0])
            txt = s.get("text") or f'{GANTT_KIND_NAMES.get(s.get("kind"), s.get("kind"))} {hm(s["start"])}–{hm(s["end"])}'
            if s.get("kind") == "break":
                out.append(f'<rect x="{x0:.1f}" y="{y + row_h / 2 - 1:.1f}" width="{max(0.0, x1 - x0):.1f}" height="2" fill="{col}"><title>{esc(txt)}</title></rect>')
            else:
                out.append(f'<rect x="{x0:.1f}" y="{y}" width="{w:.1f}" height="{row_h}" rx="2" fill="{col}"><title>{esc(txt)}</title></rect>')
                # il numero di linea dentro il blocco, solo dove ci sta (18 unita')
                if etichette and s.get("label") and w >= 18 and w >= 6 * len(str(s["label"])) + 4:
                    testo_c = "#ffffff" if contrasto_su_bianco(col) >= 4.5 else INK
                    out.append(f'<text x="{x0 + w / 2:.1f}" y="{y + row_h / 2 + 3.3:.1f}" font-size="9.5" fill="{testo_c}" '
                               f'text-anchor="middle" font-family=\'{FONT}\' pointer-events="none">{esc(s["label"])}</text>')
                if s.get("label") and w > 26:
                    out.append(f'<text x="{x0 + w / 2:.1f}" y="{y + row_h - 4}" font-size="9" fill="#ffffff" text-anchor="middle" font-family=\'{FONT}\'>{esc(s["label"])}</text>')
    out.append("</svg>")
    legend = _legend([GANTT_KIND_NAMES[k] for k in kinds], [tinte[k] for k in kinds])
    trows = []
    for r in rows:
        for s in r.get("segments", []):
            trows.append((r.get("label", ""), GANTT_KIND_NAMES.get(s.get("kind"), s.get("kind")), ora_asse(s["start"]), ora_asse(s["end"]), s.get("text", "")))
    tbl = _table(["Riga", "Tipo", "Inizio", "Fine", "Dettaglio"], trows, caption="Segmenti del diagramma", numeric_from=2)
    return figure(title, "".join(out), subtitle=subtitle, legend=legend, table=tbl, note=note)


def schema_cambi(rows: Sequence[dict], markers: Sequence[dict], title: str, subtitle: str = "",
                 width: int = 940, row_h: int = 16, label_w: int = 70, note: str = "",
                 colori: Sequence[str] | None = None) -> str:
    """LO SCHEMA DEI CAMBI IN LINEA: una riga per vettura sulla giornata.

    rows:    [{label, span: (inizio, fine) | None, segments: [{start, end, duty, text}]}]
             span e' il turno macchina (fondo grigio chiaro), ogni segmento un
             turno guida sulla vettura, col suo codice.
    markers: [{row, at, until, n, depot, text}] i cambi: un segno numerato
             all'ora del cambio (cerchio in linea, quadrato in deposito) e, se la
             vettura resta senza conducente, il tratteggio fino alla presa.

    I colori dei turni si alternano lungo la riga, cosi' due turni contigui
    sulla stessa vettura non hanno mai lo stesso colore: chi e' chi lo dice il
    codice scritto sul tratto (e la tabella)."""
    if not rows:
        return ""
    tempi = [x for r in rows for sg in r.get("segments", []) for x in (sg["start"], sg["end"])]
    tempi += [x for r in rows if r.get("span") for x in r["span"]]
    if not tempi:
        return ""
    t0, t1 = (min(tempi) // 60) * 60, (max(tempi) // 60 + 1) * 60
    span = max(60, t1 - t0)
    top, bottom, gap = 30, 10, 10
    height = top + len(rows) * (row_h + gap) + bottom
    px, pw = label_w, width - label_w - 12
    X = lambda t: px + pw * (t - t0) / span  # noqa: E731
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(title)}">',
           '<defs><pattern id="incustodito" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">'
           f'<rect width="2" height="5" fill="{STATUS["critical"]}" opacity="0.55"/></pattern></defs>']
    hstep = 60 if span <= 12 * 60 else 120
    t = t0
    while t <= t1:
        out.append(f'<line x1="{X(t):.1f}" y1="{top - 4}" x2="{X(t):.1f}" y2="{height - bottom}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{X(t):.1f}" y="{top - 16}" font-size="10" fill="{MUTED}" text-anchor="middle" font-family=\'{FONT}\'>{ora_asse(t)}</text>')
        t += hstep
    riga_y = {}
    for i, r in enumerate(rows):
        y = top + i * (row_h + gap)
        riga_y[r.get("label")] = y
        out.append(f'<text x="{px - 8}" y="{y + row_h - 4}" font-size="11" fill="{INK}" text-anchor="end" font-family=\'{FONT}\'>{esc(r.get("label", ""))}</text>')
        if r.get("span"):
            a, b = r["span"]
            out.append(f'<rect x="{X(a):.1f}" y="{y + 3}" width="{max(0.0, X(b) - X(a)):.1f}" height="{row_h - 6}" rx="2" fill="{GRID}"/>')
        for k, sg in enumerate(sorted(r.get("segments", []), key=lambda z: z["start"])):
            x0, x1 = X(sg["start"]), X(sg["end"])
            w = max(0.0, x1 - x0 - 1)
            # colori: le tinte che si alternano fra un turno guida e il successivo
            # sulla stessa vettura (il codice scritto sopra dice chi e')
            tinte = list(colori or SERIES)
            col = tinte[k % len(tinte)]
            out.append(f'<rect x="{x0:.1f}" y="{y}" width="{w:.1f}" height="{row_h}" rx="2" fill="{col}"><title>{esc(sg.get("text") or sg.get("duty"))}</title></rect>')
            if sg.get("duty") and w > 30:
                out.append(f'<text x="{x0 + w / 2:.1f}" y="{y + row_h - 4}" font-size="9" fill="#ffffff" text-anchor="middle" font-family=\'{FONT}\'>{esc(sg["duty"])}</text>')
    for m in markers:
        y = riga_y.get(m.get("row"))
        if y is None:
            continue
        x = X(m["at"])
        if m.get("until") and m["until"] > m["at"]:
            out.append(f'<rect x="{x:.1f}" y="{y}" width="{max(1.0, X(m["until"]) - x):.1f}" height="{row_h}" fill="url(#incustodito)"><title>vettura ferma senza conducente {hm(m["at"])}–{hm(m["until"])}</title></rect>')
        out.append(f'<line x1="{x:.1f}" y1="{y - 3}" x2="{x:.1f}" y2="{y + row_h + 2}" stroke="{INK}" stroke-width="1.5"/>')
        cy = y - 7
        if m.get("depot"):
            out.append(f'<rect x="{x - 6:.1f}" y="{cy - 6:.1f}" width="12" height="12" fill="{SURFACE}" stroke="{INK}" stroke-width="1"><title>{esc(m.get("text", ""))}</title></rect>')
        else:
            out.append(f'<circle cx="{x:.1f}" cy="{cy:.1f}" r="6.5" fill="{SURFACE}" stroke="{INK}" stroke-width="1"><title>{esc(m.get("text", ""))}</title></circle>')
        out.append(f'<text x="{x:.1f}" y="{cy + 3:.1f}" font-size="8" fill="{INK}" text-anchor="middle" font-family=\'{FONT}\'>{m.get("n", "")}</text>')
    out.append("</svg>")
    legend = ('<div class="legend"><span class="lg"><i style="background:' + (list(colori or SERIES))[0] + '"></i>un turno guida sulla vettura (col suo codice)</span>'
              '<span class="lg"><i style="background:' + GRID + '"></i>turno macchina: fuorilinea, soste e rientri</span>'
              '<span class="lg">○ cambio in linea · □ cambio in deposito (numero = riga della tabella)</span>'
              '<span class="lg"><i style="background:' + STATUS["critical"] + ';opacity:.55"></i>vettura ferma senza conducente</span></div>')
    trows = [(m.get("n", ""), m.get("row", ""), ora_asse(m["at"]), m.get("text", "")) for m in markers]
    tbl = _table(["N.", "Vettura", "Ora", "Cambio"], trows, caption="I cambi dello schema", numeric_from=2)
    return figure(title, "".join(out), subtitle=subtitle, legend=legend, table=tbl, note=note)


# ── Mappa di rete (proiezione equirettangolare, una tinta per linea in ordine fisso) ──
# ═══════════════════════════════════════════════════════════════
#  SFONDO CARTOGRAFICO
#  Un tracciato su fondo bianco non dice dove passa. Lo sfondo e' una
#  immagine statica Mapbox: se manca la chiave o la rete, le mappe restano
#  come prima — il documento non deve dipendere da un servizio esterno.
# ═══════════════════════════════════════════════════════════════

MAPBOX_STYLE = "light-v11"
SFONDO_TIMEOUT = 8
# Meta' risoluzione: l'SVG la scala e il documento pesa un quarto.
SFONDO_SCALA = 0.5
# Quanti sfondi scaricare al massimo in una relazione.
SFONDI_MAX = 60
NOTA_MAPPA = "Sfondo cartografico \u00a9 Mapbox \u00a9 OpenStreetMap. Proiezione Mercatore."
_sfondi: dict = {}


def _merc_y(lat: float) -> float:
    """Mercatore sferica: e' la proiezione che usano le mappe a tasselli.

    Serve proiettare i punti ESATTAMENTE come l'immagine di sfondo, o i
    tracciati scivolano rispetto alle strade."""
    lat = max(-85.05, min(85.05, lat))
    return math.degrees(math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)))


def _merc_lat(y: float) -> float:
    return math.degrees(2 * math.atan(math.exp(math.radians(y))) - math.pi / 2)


def riquadro_mercatore(pts: Sequence[tuple], width: int, height: int, margine: float = 0.08,
                       lato_minimo_m: float = 0.0):
    """Il riquadro da chiedere allo sfondo, gia' nella forma del disegno.

    Mapbox adatta il riquadro all'immagine mantenendo le proporzioni: se
    glielo diamo con proporzioni diverse allarga per conto suo e
    l'allineamento salta. Qui lo si allarga prima, nella proiezione giusta."""
    xs = [p[1] for p in pts]
    ys = [_merc_y(p[0]) for p in pts]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    dx, dy = max(1e-9, x1 - x0), max(1e-9, y1 - y0)
    x0 -= dx * margine; x1 += dx * margine
    y0 -= dy * margine; y1 += dy * margine
    if lato_minimo_m > 0:
        # un grado di longitudine a questa latitudine, in metri
        lat_media = _merc_lat((y0 + y1) / 2)
        m_per_grado = 111_320 * math.cos(math.radians(lat_media))
        minimo = lato_minimo_m / max(1.0, m_per_grado)
        if (x1 - x0) < minimo:
            c = (x0 + x1) / 2; x0, x1 = c - minimo / 2, c + minimo / 2
        if (y1 - y0) < minimo:
            c = (y0 + y1) / 2; y0, y1 = c - minimo / 2, c + minimo / 2
    dx, dy = x1 - x0, y1 - y0
    if dx / dy > width / height:
        manca = dx * height / width - dy
        y0 -= manca / 2; y1 += manca / 2
    else:
        manca = dy * width / height - dx
        x0 -= manca / 2; x1 += manca / 2
    return x0, y0, x1, y1


def proiettore(pts: Sequence[tuple], width: int, height: int, margine: float = 0.08,
               lato_minimo_m: float = 0.0):
    """Da (lat, lon) a (x, y) nel disegno, in Mercatore. Restituisce anche il
    riquadro, che serve a chiedere lo sfondo della stessa area."""
    x0, y0, x1, y1 = riquadro_mercatore(pts, width, height, margine, lato_minimo_m)
    sx = width / max(1e-9, x1 - x0)
    sy = height / max(1e-9, y1 - y0)

    def P(lat, lon):
        return (lon - x0) * sx, (y1 - _merc_y(lat)) * sy

    return P, (x0, y0, x1, y1)


def sfondo_mappa(riquadro, width: int, height: int) -> tuple:
    """L'immagine di sfondo come data URI, e il motivo se non c'e'.

    Torna (uri, motivo): uno dei due e' sempre vuoto. Il motivo finisce SOTTO
    la figura, perche' una mappa senza strade e un errore di rete si
    assomigliano troppo — e finche' non lo scriveva, l'unico modo di capirlo
    era leggere i log del server.

    L'immagine si chiede a meta' risoluzione e si lascia scalare all'SVG: la
    relazione ha decine di mappe, e a piena risoluzione il documento diventa
    di parecchi megabyte e il browser arranca.
    """
    token = os.environ.get("MAPBOX_ACCESS_TOKEN") or os.environ.get("MAPBOX_TOKEN") or ""
    if not token:
        return "", "nessuna chiave Mapbox configurata sul server"
    x0, y0, x1, y1 = riquadro
    chiave = (round(x0, 5), round(y0, 5), round(x1, 5), round(y1, 5), width, height)
    if chiave in _sfondi:
        return _sfondi[chiave]
    if len(_sfondi) >= SFONDI_MAX:
        return "", f"tetto di {SFONDI_MAX} sfondi per relazione raggiunto"
    w = max(64, min(1280, int(width * SFONDO_SCALA)))
    h = max(64, min(1280, int(height * SFONDO_SCALA)))
    bbox = f"[{x0:.6f},{_merc_lat(y0):.6f},{x1:.6f},{_merc_lat(y1):.6f}]"
    url = (f"https://api.mapbox.com/styles/v1/mapbox/{MAPBOX_STYLE}/static/"
           f"{urllib.parse.quote(bbox, safe=',')}/{w}x{h}"
           f"?access_token={urllib.parse.quote(token, safe='')}&attribution=false&logo=false")
    try:
        with urllib.request.urlopen(url, timeout=SFONDO_TIMEOUT) as r:   # noqa: S310
            if r.status != 200:
                raise OSError(f"HTTP {r.status}")
            dati = r.read()
        esito = ("data:image/png;base64," + base64.b64encode(dati).decode("ascii"), "")
    except Exception as e:                                               # noqa: BLE001
        motivo = f"{type(e).__name__}: {e}"
        print(f"[report] sfondo cartografico non disponibile: {motivo}", file=sys.stderr)
        esito = ("", motivo)
    _sfondi[chiave] = esito
    return esito


def _strato_sfondo(riquadro, width: int, height: int) -> tuple:
    """Lo strato di fondo, e il motivo se e' rimasto piatto."""
    uri, motivo = sfondo_mappa(riquadro, width, height)
    if not uri:
        return f'<rect x="0" y="0" width="{width}" height="{height}" fill="{SURFACE}"/>', motivo
    # href per i browser, xlink:href per chi converte in PDF e si ferma a SVG 1.1
    return (f'<image href="{uri}" xlink:href="{uri}" x="0" y="0" width="{width}" height="{height}" '
            f'preserveAspectRatio="none"/>'
            f'<rect x="0" y="0" width="{width}" height="{height}" fill="{SURFACE}" opacity="0.18"/>', "")


def _nota_con_sfondo(motivo: str, note: str = "") -> str:
    """La nota della figura, col perche' lo sfondo manca quando manca."""
    base = note or NOTA_MAPPA
    if not motivo:
        return base
    return f"Sfondo cartografico non disponibile ({esc(motivo)}); la mappa resta leggibile senza. {base}"


def _etichetta(x: float, y: float, testo: str, dim: int = 10, peso: str = "400",
               ancora: str = "start") -> str:
    """Testo leggibile anche sopra una mappa: alone chiaro sotto le lettere."""
    if not testo:
        return ""
    t = esc(testo)
    comune = (f'x="{x:.1f}" y="{y:.1f}" font-size="{dim}" font-weight="{peso}" '
              f'text-anchor="{ancora}" font-family=\'{FONT}\'')
    return (f'<text {comune} stroke="#ffffff" stroke-width="3" stroke-linejoin="round" opacity="0.9">{t}</text>'
            f'<text {comune} fill="{INK}">{t}</text>')


def _path_geojson(geom: dict, P) -> str:
    """Un Polygon/MultiPolygon GeoJSON come path SVG (coordinate lon, lat)."""
    if not isinstance(geom, dict):
        return ""
    anelli = []
    if geom.get("type") == "Polygon":
        anelli = geom.get("coordinates") or []
    elif geom.get("type") == "MultiPolygon":
        for poly in (geom.get("coordinates") or []):
            anelli.extend(poly)
    d = []
    for anello in anelli:
        punti = [P(float(c[1]), float(c[0])) for c in anello if len(c) >= 2]
        if len(punti) >= 3:
            d.append(" ".join(f"{'M' if k == 0 else 'L'}{x:.1f},{y:.1f}" for k, (x, y) in enumerate(punti)) + " Z")
    return " ".join(d)


def punti_di_geojson(geom: dict) -> list:
    """I vertici (lat, lon) di una geometria, per farci stare il riquadro."""
    if not isinstance(geom, dict):
        return []
    anelli = []
    if geom.get("type") == "Polygon":
        anelli = geom.get("coordinates") or []
    elif geom.get("type") == "MultiPolygon":
        for poly in (geom.get("coordinates") or []):
            anelli.extend(poly)
    return [(float(c[1]), float(c[0])) for anello in anelli for c in anello if len(c) >= 2]


def network_map(polylines: Sequence[dict], stops: Sequence[dict], title: str, subtitle: str = "",
                width: int = 900, height: int = 620, note: str = "", max_series: int = 8,
                sfondo: bool = True, isocrone: Sequence[dict] = (),
                etichetta_fermate: bool = False) -> str:
    """polylines: [{name, points: [(lat, lon), ...], color?}]; stops: [{name, lat, lon, node?}].

    `isocrone`: [{minuti, geom}] disegnate SOTTO i tracciati, dalla piu' larga
    alla piu' stretta: e' la copertura a piedi di quel percorso.
    `color` sulla polilinea e' il colore proprio della linea, quello con cui
    l'azienda la pubblica: se c'e', vince sulla tavolozza."""
    pts = [p for pl in polylines for p in pl.get("points", [])] + [(s_["lat"], s_["lon"]) for s_ in stops]
    for iso in isocrone:
        pts.extend(punti_di_geojson(iso.get("geom") or {}))
    if not pts:
        return ""
    P, riquadro = proiettore(pts, width, height)
    out = [f'<svg class="chart map" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
           f'role="img" aria-label="{esc(title)}">',
           "" ]
    if sfondo:
        strato, motivo_sfondo = _strato_sfondo(riquadro, width, height)
    else:
        strato, motivo_sfondo = f'<rect x="0" y="0" width="{width}" height="{height}" fill="{SURFACE}"/>', ""
    out[-1] = strato

    names, cols = [], []
    for k, iso in enumerate(sorted(isocrone, key=lambda x: -(x.get("minuti") or 0))):
        d = _path_geojson(iso.get("geom") or {}, P)
        if not d:
            continue
        col = SERIES[(k + 2) % len(SERIES)]
        out.append(f'<path d="{d}" fill="{col}" fill-opacity="0.14" stroke="{col}" stroke-width="1.2" '
                   f'stroke-dasharray="4 3" fill-rule="evenodd">'
                   f'<title>{esc(str(iso.get("minuti") or ""))} minuti a piedi</title></path>')

    for i_, pl in enumerate(polylines):
        # il colore ufficiale della linea, scurito se sul bianco non si vede
        col = colore_tratto(pl.get("color")) or (SERIES[i_ % 8] if i_ < max_series else DEEMPH)
        if i_ < max_series or pl.get("color"):
            names.append(pl.get("name", f"linea {i_ + 1}")); cols.append(col)
        d = " ".join(f"{'M' if j_ == 0 else 'L'}{P(*p)[0]:.1f},{P(*p)[1]:.1f}"
                     for j_, p in enumerate(pl.get("points", [])))
        if d:
            # alone bianco sotto il tracciato: sopra la mappa serve a staccarlo
            out.append(f'<path d="{d}" fill="none" stroke="#ffffff" stroke-width="5.5" '
                       f'stroke-linejoin="round" stroke-linecap="round" opacity="0.75"/>')
            out.append(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="2.8" stroke-linejoin="round" '
                       f'stroke-linecap="round"><title>{esc(pl.get("name", ""))}</title></path>')

    for s_ in stops:
        x, y = P(s_["lat"], s_["lon"])
        if s_.get("node"):
            out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="6.5" fill="#ffffff" stroke="{INK}" stroke-width="1.5"/>'
                       f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3" fill="{INK}">'
                       f'<title>{esc(s_.get("name", ""))}</title></circle>')
            out.append(_etichetta(x + 9, y + 4, s_.get("name", ""), 11, "600"))
        else:
            out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="2.8" fill="#ffffff" stroke="{INK}" stroke-width="1.2">'
                       f'<title>{esc(s_.get("name", ""))}</title></circle>')
            if etichetta_fermate:
                out.append(_etichetta(x + 5, y + 3, s_.get("name", ""), 8))
    out.append("</svg>")
    if len(polylines) > max_series and not any(pl.get("color") for pl in polylines):
        names.append("altre linee"); cols.append(DEEMPH)
    tbl = _table(["Linea", "Punti del tracciato"],
                 [(pl.get("name", ""), len(pl.get("points", []))) for pl in polylines],
                 caption="Tracciati disegnati")
    visti, nn, cc = set(), [], []
    for nome, col in zip(names, cols):
        if (nome, col) in visti:
            continue
        visti.add((nome, col)); nn.append(nome); cc.append(col)
    return figure(title, "".join(out), subtitle=subtitle, legend=_legend(nn, cc), table=tbl,
                  note=_nota_con_sfondo(motivo_sfondo, note))


def alleggerisci(points: Sequence, massimo: int = 160) -> list:
    """Meno punti, stessa forma.

    Un tracciato di linea puo' avere migliaia di vertici: disegnati in una
    mappa larga 900 pixel non si distinguono, ma pesano nel documento. Si
    tiene un punto ogni N, primo e ultimo sempre."""
    pts = list(points)
    if len(pts) <= massimo:
        return pts
    passo = len(pts) / float(massimo)
    fuori = [pts[int(i * passo)] for i in range(massimo)]
    if fuori[-1] != pts[-1]:
        fuori.append(pts[-1])
    return fuori


def _contorno(punti: Sequence[tuple]) -> list:
    """Il guscio convesso di un gruppo di punti (Andrew monotone chain)."""
    p = sorted(set(punti))
    if len(p) <= 2:
        return p

    def croce(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    sotto: list = []
    for q in p:
        while len(sotto) >= 2 and croce(sotto[-2], sotto[-1], q) <= 0:
            sotto.pop()
        sotto.append(q)
    sopra: list = []
    for q in reversed(p):
        while len(sopra) >= 2 and croce(sopra[-2], sopra[-1], q) <= 0:
            sopra.pop()
        sopra.append(q)
    return sotto[:-1] + sopra[:-1]


def cluster_map(clusters: Sequence[dict], title: str, subtitle: str = "",
                width: int = 900, height: int = 560, note: str = "", colore: str | None = None) -> str:
    """Dove stanno i nodi, tutti insieme.

    A questa scala — una citta' intera — i nomi delle singole fermate si
    sovrappongono e non si leggono: qui c'e' solo il nome del nodo e un cerchio
    abbastanza grande da vedersi. Le fermate coi loro nomi stanno nelle mappe
    di dettaglio, una per nodo, che `nodo_map` disegna."""
    gruppi = [c for c in clusters if c.get("stops")]
    pts = [(float(s_["lat"]), float(s_["lon"])) for c in gruppi for s_ in c["stops"]]
    if not pts:
        return ""
    P, riquadro = proiettore(pts, width, height, margine=0.14)
    out = [f'<svg class="chart map" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
           f'role="img" aria-label="{esc(title)}">',
           ""]
    strato, motivo_sfondo = _strato_sfondo(riquadro, width, height)
    out[-1] = strato
    names, cols = [], []
    for i_, c in enumerate(gruppi):
        col = colore or SERIES[i_ % len(SERIES)]     # un colore solo: il nome dice quale nodo
        names.append(f'{c["name"]} ({len(c["stops"])})')
        cols.append(col)
        xy = [P(float(s_["lat"]), float(s_["lon"])) for s_ in c["stops"]]
        cx = sum(x for x, _ in xy) / len(xy)
        cy = sum(y for _, y in xy) / len(xy)
        # il cerchio deve VEDERSI anche quando le fermate sono a cinquanta metri
        r = max(11.0, max(math.hypot(x - cx, y - cy) for x, y in xy) + 8)
        out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="{col}" fill-opacity="0.22" '
                   f'stroke="{col}" stroke-width="2.2">'
                   f'<title>{esc(c["name"])}: {len(c["stops"])} {"fermata" if len(c["stops"]) == 1 else "fermate"}</title></circle>')
        for x, y in xy:
            out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="2.4" fill="{col}" '
                       f'stroke="#ffffff" stroke-width="0.8"/>')
        out.append(_etichetta(cx, cy - r - 6, c["name"], 12, "700", "middle"))
    out.append("</svg>")
    tbl = _table(["Nodo", "Fermate", "Quali"],
                 [(c["name"], len(c["stops"]), ", ".join(s_.get("name", "") for s_ in c["stops"]))
                  for c in gruppi],
                 caption="Nodi di interscambio e fermate che raggruppano")
    return figure(title, "".join(out), subtitle=subtitle, legend=_legend(names, cols), table=tbl,
                  note=_nota_con_sfondo(motivo_sfondo, note))


def nodo_map(cluster: dict, colore: str, width: int = 430, height: int = 300) -> str:
    """Un nodo da vicino: le sue fermate, ciascuna col proprio nome.

    Nella mappa d'insieme un nodo e' un puntino; qui si vede che cosa contiene
    davvero, cioe' fra quali banchine il conducente passa a piedi. Il riquadro
    non scende sotto i 350 metri di lato, o lo sfondo diventa un dettaglio di
    marciapiede senza riferimenti."""
    fermate = cluster.get("stops") or []
    if not fermate:
        return ""
    pts = [(float(s_["lat"]), float(s_["lon"])) for s_ in fermate]
    P, riquadro = proiettore(pts, width, height, margine=0.30, lato_minimo_m=350)
    out = [f'<svg class="chart map" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
           f'role="img" aria-label="{esc(cluster.get("name", ""))}">',
           ""]
    strato, motivo_sfondo = _strato_sfondo(riquadro, width, height)
    out[-1] = strato
    xy = [P(float(s_["lat"]), float(s_["lon"])) for s_ in fermate]
    cx = sum(x for x, _ in xy) / len(xy)
    cy = sum(y for _, y in xy) / len(xy)
    r = max(20.0, max(math.hypot(x - cx, y - cy) for x, y in xy) + 16)
    out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="{colore}" fill-opacity="0.15" '
               f'stroke="{colore}" stroke-width="2" stroke-dasharray="5 3"/>')
    # i nomi si alternano destra/sinistra e sopra/sotto: due fermate vicine
    # altrimenti si coprono a vicenda
    for k, ((x, y), s_) in enumerate(zip(xy, fermate)):
        out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="4.5" fill="{colore}" stroke="#ffffff" '
                   f'stroke-width="1.5"><title>{esc(s_.get("name", ""))}</title></circle>')
        destra = k % 2 == 0
        out.append(_etichetta(x + (8 if destra else -8), y + (4 if k % 4 < 2 else -8),
                              s_.get("name", ""), 9, "500", "start" if destra else "end"))
    out.append("</svg>")
    return figure(cluster.get("name", ""), "".join(out), subtitle=f'{len(fermate)} {"fermata" if len(fermate) == 1 else "fermate"}',
                  note=_nota_con_sfondo(motivo_sfondo) if motivo_sfondo else "")


# ═══════════════════════════════════════════════════════════════
#  SIMBOLI DELLE CATEGORIE
#  Un POI non e' un numero in una riga: un simbolo dice a colpo d'occhio
#  se una linea serve scuole o negozi. Le categorie che arrivano dai dati
#  sono decine e in inglese; si raggruppano in famiglie riconoscibili.
# ═══════════════════════════════════════════════════════════════

FAMIGLIE_POI = [
    ("sanita",    "#c0392b", ("pharmac", "hospital", "doctor", "clinic", "dentist", "health", "medic",
                              "veterinar", "farmac", "ospedal", "elderly")),
    ("istruzione", "#2a78d6", ("school", "universit", "college", "kindergarten", "librar", "educat",
                               "scuol", "istitut", "plesso")),
    ("commercio", "#e08d29", ("shop", "store", "supermarket", "market", "mall", "bakery", "butcher",
                              "negozi", "supermerc")),
    ("ristorazione", "#8e44ad", ("restaurant", "cafe", "bar", "fast food", "pub", "pizzer", "ristorant")),
    ("trasporti", "#16a085", ("station", "bus", "parking", "airport", "port", "taxi", "stazion",
                              "aeroport", "terminal", "transit")),
    ("servizi pubblici", "#2c3e50", ("post", "government", "town hall", "police", "fire", "court",
                                     "embassy", "comune", "municip", "poste")),
    ("cultura e svago", "#d4a017", ("museum", "theatre", "theater", "cinema", "church", "park", "sport",
                                    "gym", "monument", "memorial", "attraction", "chiesa", "teatro",
                                    "tourism", "leisure", "worship")),
    ("lavoro e servizi", "#7f8c8d", ("office", "bank", "insurance", "agency", "real estate", "company",
                                     "banca", "ufficio", "agenzia", "workplace")),
]
FAMIGLIA_ALTRO = ("altro", "#95a5a6")

# Come le famiglie e le categorie dei dati (in inglese) si leggono nel documento.
ETICHETTA_FAMIGLIA = {"sanita": "sanità"}
CATEGORIA_POI_IT = {
    "hospital": "sanità", "school": "scuole", "shopping": "commercio", "office": "uffici",
    "tourism": "turismo", "leisure": "tempo libero", "worship": "luoghi di culto",
    "workplace": "luoghi di lavoro", "elderly": "assistenza anziani", "parking": "parcheggi",
    "transit": "trasporti", "university": "università", "restaurant": "ristorazione",
    "sport": "sport", "culture": "cultura", "government": "uffici pubblici",
}


def nome_categoria_poi(categoria: str) -> str:
    c = str(categoria or "")
    return CATEGORIA_POI_IT.get(c.strip().lower(), c)


def nome_famiglia_poi(famiglia: str) -> str:
    return ETICHETTA_FAMIGLIA.get(famiglia, famiglia)


def famiglia_poi(categoria: str) -> tuple:
    """La famiglia di una categoria POI: (nome, colore). Mai un errore: cio'
    che non si riconosce finisce in «altro», che e' un'informazione anche
    quella."""
    c = str(categoria or "").lower()
    for nome, colore, chiavi in FAMIGLIE_POI:
        if any(k in c for k in chiavi):
            return nome, colore
    return FAMIGLIA_ALTRO


def _glifo(famiglia: str, x: float, y: float, r: float, colore: str) -> str:
    """Il simbolo della famiglia: forme distinte, riconoscibili anche stampate
    in bianco e nero, dove il colore da solo non basterebbe."""
    c = f'fill="{colore}"'
    if famiglia == "sanita":          # croce
        b = r * 0.36
        return (f'<path d="M{x-b:.1f},{y-r:.1f} h{2*b:.1f} v{r-b:.1f} h{r-b:.1f} v{2*b:.1f} '
                f'h{-(r-b):.1f} v{r-b:.1f} h{-2*b:.1f} v{-(r-b):.1f} h{-(r-b):.1f} v{-2*b:.1f} '
                f'h{r-b:.1f} Z" {c}/>')
    if famiglia == "istruzione":      # triangolo (il tetto della scuola)
        return f'<path d="M{x:.1f},{y-r:.1f} L{x+r:.1f},{y+r*0.75:.1f} L{x-r:.1f},{y+r*0.75:.1f} Z" {c}/>'
    if famiglia == "commercio":       # quadrato
        return f'<rect x="{x-r*0.85:.1f}" y="{y-r*0.85:.1f}" width="{r*1.7:.1f}" height="{r*1.7:.1f}" rx="1.5" {c}/>'
    if famiglia == "ristorazione":    # cerchio pieno
        return f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r*0.9:.1f}" {c}/>'
    if famiglia == "trasporti":       # rombo
        return (f'<path d="M{x:.1f},{y-r:.1f} L{x+r:.1f},{y:.1f} L{x:.1f},{y+r:.1f} '
                f'L{x-r:.1f},{y:.1f} Z" {c}/>')
    if famiglia == "servizi pubblici":  # esagono
        pts = " ".join(f"{x + r * math.cos(math.radians(a)):.1f},{y + r * math.sin(math.radians(a)):.1f}"
                       for a in range(-90, 270, 60))
        return f'<polygon points="{pts}" {c}/>'
    if famiglia == "cultura e svago":   # stella
        pts = []
        for k in range(10):
            rr = r if k % 2 == 0 else r * 0.45
            a = math.radians(-90 + k * 36)
            pts.append(f"{x + rr * math.cos(a):.1f},{y + rr * math.sin(a):.1f}")
        return f'<polygon points="{" ".join(pts)}" {c}/>'
    if famiglia == "lavoro e servizi":  # quadrato ruotato piccolo
        return (f'<rect x="{x-r*0.7:.1f}" y="{y-r*0.7:.1f}" width="{r*1.4:.1f}" height="{r*1.4:.1f}" '
                f'transform="rotate(45 {x:.1f} {y:.1f})" {c}/>')
    return f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r*0.6:.1f}" {c}/>'


def categorie_poi(voci: Sequence[tuple], title: str, subtitle: str = "", width: int = 900) -> str:
    """Le categorie dei POI, ciascuna col suo simbolo colorato.

    voci: [(categoria, quanti)]. Le barre dicono il peso, il simbolo dice di
    che cosa si tratta senza dover leggere la parola — che spesso e' in
    inglese e viene dai dati di origine."""
    righe = [(str(n), int(v)) for n, v in voci if int(v) > 0]
    if not righe:
        return ""
    alt, gap = 22, 6
    etichetta_w, num_w = 210, 70
    barra_x = etichetta_w + 34
    barra_w = width - barra_x - num_w - 16
    height = len(righe) * (alt + gap) + 16
    massimo = max(v for _, v in righe)
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
           f'role="img" aria-label="{esc(title)}">']
    viste = {}
    for k, (nome, v) in enumerate(righe):
        y = 8 + k * (alt + gap)
        fam, col = famiglia_poi(nome)
        viste.setdefault(fam, col)
        out.append(_glifo(fam, 13, y + alt / 2, 8, col))
        out.append(f'<text x="30" y="{y + alt / 2 + 4:.1f}" font-size="11" font-family=\'{FONT}\' '
                   f'fill="{INK}">{esc(nome_categoria_poi(nome))}</text>')
        w = max(2.0, v / massimo * barra_w)
        out.append(f'<rect x="{barra_x}" y="{y}" width="{w:.1f}" height="{alt}" rx="2" fill="{col}" '
                   f'fill-opacity="0.85"><title>{esc(nome_categoria_poi(nome))}: {v}</title></rect>')
        out.append(f'<text x="{barra_x + w + 7:.1f}" y="{y + alt / 2 + 4:.1f}" font-size="11" '
                   f'font-family=\'{FONT}\' fill="{MUTED}">{v}</text>')
    out.append("</svg>")
    tbl = _table(["Categoria", "Famiglia", "Quanti"],
                 [(nome_categoria_poi(n), nome_famiglia_poi(famiglia_poi(n)[0]), v) for n, v in righe],
                 caption="Poli per categoria")
    legenda = _legend([nome_famiglia_poi(f) for f in viste.keys()], list(viste.values()))
    return figure(title, "".join(out), subtitle=subtitle, legend=legenda, table=tbl)


# ═══════════════════════════════════════════════════════════════
#  LE COINCIDENZE, IN DUE DISEGNI CHE SI LEGGONO
#  Il diagramma assonometrico faceva vedere la geografia e nascondeva la
#  domanda vera, che non e' «dove si incontrano» ma «a che ora, e quanto si
#  aspetta». Qui le due domande hanno un disegno ciascuna: la griglia dice
#  QUANDO il cambio c'e' e quando manca; il ritmo dice QUANTO e' buono.
#  Entrambi sono piani, in bianco e nero piu' un colore, e si stampano.
# ═══════════════════════════════════════════════════════════════

def _fascia_ore(ore: Sequence[int]) -> tuple:
    """La prima e l'ultima ora da disegnare, con un minimo di respiro."""
    v = [int(o) for o in ore if o is not None]
    if not v:
        return 5, 24
    return max(0, min(v)), min(30, max(v) + 1)


def griglia_coincidenze(righe: Sequence[dict], title: str, subtitle: str = "",
                        width: int = 900, note: str = "", label_w: int = 250) -> str:
    """QUANDO si puo' cambiare: una riga per relazione, una colonna per ora.

    righe: [{"label": str, "nodo": str, "colore": str, "ore": {ora: quante},
             "totale": int}]

    Il buco si vede a occhio: una casella vuota in mezzo a caselle piene e'
    un'ora in cui il cambio non c'e'. Nessun altro disegno lo fa vedere in un
    colpo solo, e per un capo movimento e' la prima cosa da sapere.

    Il colore e' il NODO, non il conteggio: con dieci relazioni su cinque nodi,
    poterli distinguere a colpo d'occhio vale piu' che graduare una tinta sola.
    L'intensita' resta il conteggio, e la legenda dice tutte e due le cose —
    senza legenda un azzurro piu' scuro non significa niente."""
    righe = [r for r in righe if isinstance(r, dict) and (r.get("ore") or {})]
    if not righe:
        return ""
    tutte = [o for r in righe for o in (r.get("ore") or {})]
    o0, o1 = _fascia_ore(tutte)
    n_ore = max(1, o1 - o0 + 1)
    massimo = max((max(r["ore"].values()) for r in righe if r.get("ore")), default=1) or 1
    cell_w = max(16.0, (width - label_w - 60) / n_ore)
    cell_h, gap = 17.0, 3.0
    top, bottom = 26, 16
    height = int(top + len(righe) * (cell_h + gap) + bottom)
    larghezza = int(label_w + n_ore * cell_w + 56)
    out = [f'<svg class="chart" viewBox="0 0 {larghezza} {height}" width="{larghezza}" height="{height}" '
           f'role="img" aria-label="{esc(title)}">']
    # le ore in testa: una etichetta ogni due se sono strette
    passo = 1 if cell_w >= 26 else 2
    for k in range(n_ore):
        ora = o0 + k
        if (ora - o0) % passo:
            continue
        x = label_w + k * cell_w + cell_w / 2
        out.append(f'<text x="{x:.1f}" y="{top - 9}" font-size="9.5" fill="{MUTED}" '
                   f'text-anchor="middle" font-family=\'{FONT}\'>{ora:02d}</text>')
    for i, r in enumerate(righe):
        y = top + i * (cell_h + gap)
        tinta = str(r.get("colore") or SERIES[0])
        # il bollo del nodo accanto all'etichetta: lega la riga alla legenda
        out.append(f'<rect x="{label_w - 7:.1f}" y="{y + 3:.1f}" width="4" height="{cell_h - 6:.1f}" '
                   f'rx="1" fill="{tinta}"/>')
        out.append(f'<text x="{label_w - 14}" y="{y + cell_h - 4.5:.1f}" font-size="10.5" fill="{INK}" '
                   f'text-anchor="end" font-family=\'{FONT}\'>{esc(r.get("label", ""))}</text>')
        for k in range(n_ore):
            ora = o0 + k
            n = int((r.get("ore") or {}).get(ora, 0) or 0)
            x = label_w + k * cell_w
            if n <= 0:
                out.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{cell_w - 2:.1f}" height="{cell_h:.1f}" '
                           f'rx="2" fill="none" stroke="{GRID}" stroke-width="1"/>')
                continue
            q = n / massimo
            # l'intensita' e' il conteggio, la tinta e' il nodo
            opacita = 0.30 + 0.70 * (0.2 if q <= 0.2 else 0.4 if q <= 0.4
                                     else 0.65 if q <= 0.6 else 0.85 if q <= 0.8 else 1.0)
            testo = "#ffffff" if q > 0.5 else INK
            out.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{cell_w - 2:.1f}" height="{cell_h:.1f}" rx="2" '
                       f'fill="{tinta}" opacity="{opacita:.2f}">'
                       f'<title>{esc(r.get("label", ""))} · ore {ora_asse(ora * 60)}: {n} {"coincidenza" if n == 1 else "coincidenze"}</title></rect>')
            if cell_w >= 20:
                out.append(f'<text x="{x + (cell_w - 2) / 2:.1f}" y="{y + cell_h - 4.5:.1f}" font-size="9.5" '
                           f'fill="{testo}" text-anchor="middle" font-family=\'{FONT}\'>{n}</text>')
        tot = int(r.get("totale") or sum((r.get("ore") or {}).values()))
        out.append(f'<text x="{label_w + n_ore * cell_w + 8:.1f}" y="{y + cell_h - 4.5:.1f}" font-size="10" '
                   f'fill="{INK2}" font-family=\'{FONT}\'>{tot}</text>')
    out.append(f'<text x="{label_w + n_ore * cell_w + 8:.1f}" y="{top - 9}" font-size="9.5" fill="{MUTED}" '
               f'font-family=\'{FONT}\'>tot</text>')
    out.append("</svg>")
    trows = [(r.get("label", ""), ", ".join(f"{ora_asse(o * 60)} ×{n}" for o, n in sorted((r.get("ore") or {}).items())),
              int(r.get("totale") or 0)) for r in righe]
    tbl = _table(["Relazione", "Coincidenze ora per ora", "Totale"], trows,
                 caption="La griglia in numeri", numeric_from=2)
    # La legenda dice le DUE cose che il disegno codifica: la tinta e' il nodo,
    # l'intensita' e' quante coincidenze ci sono in quell'ora.
    nodi: dict = {}
    for r in righe:
        n_ = str(r.get("nodo") or "").strip()
        if n_ and n_ not in nodi:
            nodi[n_] = str(r.get("colore") or SERIES[0])
    legenda = ""
    if nodi:
        legenda = ('<div class="legend"><span><b>Il colore è il nodo</b></span>'
                   + "".join(f'<span><i style="background:{c}"></i>{esc(n_)}</span>'
                             for n_, c in nodi.items())
                   + "</div>")
    # La scala si mostra NEL COLORE DI UN NODO VERO, non in nero: pastiglie
    # nere accanto a caselle arancioni e blu sono una legenda che non
    # corrisponde a niente di quello che si vede nel disegno.
    campione = next(iter(nodi.values()), SERIES[0])
    legenda += ('<div class="legend">'
                '<span><b>Quanto è piena</b>: le coincidenze di quell\'ora '
                '(qui nel colore del primo nodo, ma vale per ogni tinta)</span>'
                + "".join(f'<span><i style="background:{campione};opacity:{op:.2f}"></i>{et}</span>'
                          for op, et in ((0.44, "una"), (0.76, "qualcuna"), (1.0, "tante")))
                + f'<span><i style="background:transparent;border:1px solid {GRID}"></i>'
                  f'nessun cambio in quell\'ora</span></div>')
    return figure(title, "".join(out), subtitle=subtitle, legend=legenda, table=tbl, note=note)


def ritmo_relazione(passaggi: Sequence[dict], title: str, subtitle: str = "",
                    finestra: tuple = (2, 5), width: int = 430, height: int = 210,
                    note: str = "", colore: str = "", legenda: bool = False) -> str:
    """QUANTO e' buono il cambio, passaggio per passaggio.

    In orizzontale l'ora del giorno, in verticale i minuti di attesa; la fascia
    chiara e' la finestra utile. Un punto sopra la fascia e' un'attesa lunga,
    uno sotto e' un cambio da prendere di corsa. Le due cose che contano si
    vedono insieme: se il servizio copre tutta la giornata e se l'attesa tiene.

    `colore` e' la tinta del NODO, la stessa della griglia di 8.2: serve a
    ritrovare la stessa relazione nelle due figure. `legenda` la mette sotto —
    una sola volta per gruppo di disegni, perche' ripeterla dodici volte
    occuperebbe piu' spazio dei disegni."""
    punti = []
    for p in passaggi or []:
        if not isinstance(p, dict):
            continue
        m = _numero(p.get("arrivoMin"))
        a = _numero(p.get("attesaMin"))
        if m is None or a is None:
            continue
        punti.append((float(m), float(a)))
    if not punti:
        return ""
    lo, hi = float(finestra[0]), float(finestra[1])
    o0 = int(min(p[0] for p in punti) // 60)
    o1 = int(max(p[0] for p in punti) // 60) + 1
    t0, t1 = o0 * 60, max(o1 * 60, o0 * 60 + 60)
    a_max = max(hi, max(p[1] for p in punti)) * 1.15 + 1
    left, right, top, bottom = 34, 10, 20, 26
    pw, ph = width - left - right, height - top - bottom
    X = lambda m: left + pw * (m - t0) / max(1, t1 - t0)          # noqa: E731
    Y = lambda a: top + ph * (1 - a / a_max)                       # noqa: E731
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
           f'role="img" aria-label="{esc(title)}">']
    # la finestra utile: la fascia dentro cui il cambio si fa
    out.append(f'<rect x="{left}" y="{Y(hi):.1f}" width="{pw}" height="{max(1.0, Y(lo) - Y(hi)):.1f}" '
               f'fill="{SEQ[100]}" opacity="0.75"><title>finestra utile {fmt_n(lo)}–{fmt_n(hi)} minuti</title></rect>')
    # griglia delle ore
    passo = 1 if (o1 - o0) <= 8 else 2 if (o1 - o0) <= 16 else 3
    for ora in range(o0, o1 + 1):
        x = X(ora * 60)
        out.append(f'<line x1="{x:.1f}" y1="{top}" x2="{x:.1f}" y2="{top + ph}" stroke="{GRID}" stroke-width="1"/>')
        if (ora - o0) % passo == 0:
            out.append(f'<text x="{x:.1f}" y="{top + ph + 13}" font-size="9" fill="{MUTED}" '
                       f'text-anchor="middle" font-family=\'{FONT}\'>{ora:02d}</text>')
    # scala delle attese
    step = _nice_step(a_max, 4)
    v = 0.0
    while v <= a_max:
        y = Y(v)
        out.append(f'<line x1="{left}" y1="{y:.1f}" x2="{left + pw}" y2="{y:.1f}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{left - 6}" y="{y + 3.5:.1f}" font-size="9" fill="{MUTED}" text-anchor="end" '
                   f'font-family=\'{FONT}\'>{fmt_n(v)}</text>')
        v += step
    out.append(f'<line x1="{left}" y1="{top}" x2="{left}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
    out.append(f'<line x1="{left}" y1="{top + ph}" x2="{left + pw}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
    out.append(f'<text x="{left - 6}" y="{top - 7}" font-size="9" fill="{MUTED}" text-anchor="end" '
               f'font-family=\'{FONT}\'>min</text>')
    tinta = str(colore or SERIES[0])
    for m, a in sorted(punti):
        dentro = lo <= a <= hi
        # Colore FISSO, uguale in tutti i disegni: la legenda si scrive una
        # volta sola e deve valere per tutti. La tinta del nodo sta sulla
        # fascetta del titolo, non sui punti.
        col = SERIES[0] if dentro else (STATUS["warning"] if a > hi else STATUS["critical"])
        out.append(f'<circle cx="{X(m):.1f}" cy="{Y(a):.1f}" r="3.4" fill="{col}" stroke="#ffffff" '
                   f'stroke-width="0.9"><title>{hm(m)} · attesa {fmt_n(a)} minuti</title></circle>')
    out.append("</svg>")
    leg = ""
    if legenda:
        leg = ('<div class="legend">'
               f'<span><b>Ogni punto è un passaggio</b></span>'
               f'<span><i style="background:{SERIES[0]}"></i>attesa dentro la finestra: il cambio si fa</span>'
               f'<span><i style="background:{STATUS["warning"]}"></i>attesa lunga: si aspetta</span>'
               f'<span><i style="background:{STATUS["critical"]}"></i>cambio stretto: non si fa in tempo</span>'
               f'<span><i style="background:{SEQ[100]}"></i>la fascia chiara è la finestra utile, '
               f'{fmt_n(lo)}–{fmt_n(hi)} minuti</span>'
               '</div>')
    # La tinta del nodo resta, ma sul TITOLO: lega il disegno alla griglia di
    # sopra senza entrare in conflitto coi colori dei punti.
    fig = figure(title, "".join(out), subtitle=subtitle, legend=leg, note=note)
    bollo = (f'<span style="display:inline-block;width:4px;height:12px;border-radius:1px;'
             f'background:{tinta};margin-right:7px;vertical-align:-1px"></span>')
    atteso = f'<figcaption><strong>{esc(title)}</strong>'
    assert atteso in fig, "il frontespizio della figura e' cambiato: il bollo del nodo non si aggancia"
    return fig.replace(atteso, f'<figcaption><strong>{bollo}{esc(title)}</strong>', 1)


# ── Riquadri KPI (quando il dato è UN numero) ──
def kpi_row(tiles: Sequence[tuple[str, str, str]]) -> str:
    """tiles: [(label, value, hint)]"""
    cells = "".join(
        f'<div class="tile"><div class="tile-l">{esc(l)}</div><div class="tile-v">{esc(v)}</div>'
        f'<div class="tile-h">{esc(h)}</div></div>' for l, v, h in tiles)
    # la griglia sta in un blocco che non si spezza: in stampa Chromium non
    # rispetta sempre break-inside sugli elementi di una griglia
    return f'<div class="kpis-blocco"><div class="kpis">{cells}</div></div>'


CSS = f"""
:root {{ color-scheme: light; --surface:{SURFACE}; --page:#f9f9f7; --ink:{INK}; --ink2:{INK2}; --muted:{MUTED}; --grid:{GRID}; --axis:{AXIS}; --accent:{SERIES[0]}; }}
* {{ box-sizing: border-box; }}
body {{ margin:0; background:var(--page); color:var(--ink); font-family:{FONT}; font-size:14px; line-height:1.5; }}
.page {{ max-width: 980px; margin: 0 auto; padding: 32px 40px 80px; background: var(--surface); }}
h1 {{ font-size: 30px; line-height:1.15; margin: 0 0 6px; letter-spacing:-0.01em; }}
h2 {{ font-size: 21px; margin: 44px 0 10px; padding-top: 14px; border-top: 1px solid var(--grid); }}
h3 {{ font-size: 16px; margin: 26px 0 8px; }}
h4 {{ font-size: 14px; margin: 18px 0 6px; color: var(--ink2); }}
p {{ margin: 8px 0; }}
.lead {{ font-size: 16px; color: var(--ink2); }}
.meta {{ color: var(--muted); font-size: 12px; margin-bottom: 18px; }}
.banner {{ border:1px solid {STATUS['warning']}; background:#fff8e6; padding:10px 14px; border-radius:6px; margin:14px 0; font-size:13px; }}
.banner b {{ color:#7a4b00; }}
table {{ border-collapse: collapse; width: 100%; font-size: 12.5px; margin: 8px 0 14px; }}
th, td {{ padding: 5px 8px; border-bottom: 1px solid var(--grid); text-align: left; vertical-align: top; }}
th {{ color: var(--ink2); font-weight: 600; background: #f3f2ee; }}
td.num, th.num {{ text-align: right; font-variant-numeric: tabular-nums; }}
tr.total td {{ font-weight: 600; border-top: 1px solid var(--axis); }}
.kpis-blocco {{ display:block; break-inside:avoid; page-break-inside:avoid; }}
.kpis {{ display:grid; grid-template-columns: repeat(auto-fit, minmax(150px,1fr)); gap:10px; margin: 14px 0 6px; }}
.tile {{ border:1px solid var(--grid); border-radius:8px; padding:10px 12px; background:#fff; }}
.tile-l {{ font-size:12px; color:var(--ink2); }}
.tile-v {{ font-size:26px; font-weight:600; margin:2px 0; }}
.tile-h {{ font-size:11px; color:var(--muted); }}
figure.viz {{ margin: 18px 0 22px; padding: 12px 12px 6px; border: 1px solid var(--grid); border-radius: 8px; background: var(--surface); page-break-inside: avoid; }}
/* le mappe di dettaglio dei nodi stanno affiancate finche' ci stanno */
.griglia-mappe {{ display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start; }}
.griglia-mappe figure.viz {{ flex: 1 1 400px; max-width: 470px; margin: 6px 0; }}
.griglia-mappe figure.viz svg {{ width: 100%; height: auto; }}
figure.viz figcaption {{ margin-bottom: 6px; }}
.fig-sub {{ margin: 2px 0 0; font-size: 12px; color: var(--ink2); }}
.fig-note {{ margin: 4px 0 0; font-size: 11.5px; color: var(--muted); }}
.chart {{ max-width: 100%; height: auto; display:block; }}
.legend {{ display:flex; flex-wrap:wrap; gap: 6px 16px; font-size: 12px; color: var(--ink2); margin: 4px 0 8px; }}
.legend i {{ display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:6px; vertical-align:-1px; }}
details.tv {{ margin-top: 4px; font-size: 12px; }}
details.tv summary {{ cursor: pointer; color: var(--muted); }}
details.tv table {{ margin-top: 6px; }}
.formula {{ font-family: "Cambria Math", "STIX Two Math", "Times New Roman", serif; font-size: 15px; padding: 8px 14px; margin: 8px 0; background: #f7f7f4; border-left: 3px solid var(--axis); overflow-x:auto; }}
.formula .w {{ font-family:{FONT}; font-size:12.5px; color:var(--ink2); display:block; margin-top:4px; }}
.callout {{ border-left: 3px solid var(--accent); padding: 6px 12px; margin: 10px 0; background: #f3f7fc; }}
.timeline {{ list-style:none; padding:0; margin: 8px 0; }}
.timeline li {{ padding: 6px 0 6px 18px; border-left: 2px solid var(--grid); position:relative; }}
.timeline li::before {{ content:""; position:absolute; left:-6px; top:12px; width:10px; height:10px; border-radius:50%; background:var(--accent); border:2px solid var(--surface); }}
.timeline .t {{ color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }}
.toc {{ columns: 2; font-size: 13px; }}
.toc a {{ color: var(--ink); text-decoration: none; }}
.grid2 {{ display:grid; grid-template-columns: 1fr 1fr; gap: 14px; }}
.small {{ font-size: 12px; color: var(--ink2); }}
.ok {{ color: #006300; }}
.warn {{ color: #7a4b00; }}
.bad {{ color: {STATUS['critical']}; }}
/* ── Copertina e marchio ─────────────────────────────────────────────
   Il documento esce dall'azienda: il frontespizio dice di chi e', di che
   cosa parla e a quale giorno si riferisce, prima di ogni numero. */
.copertina {{ padding: 6px 0 10px; }}
.marchio {{ display: flex; align-items: center; gap: 9px; padding-bottom: 14px;
           margin-bottom: 20px; border-bottom: 2px solid var(--ink); }}
.marchio .bollo {{ width: 13px; height: 13px; border-radius: 3px; background: var(--ink);
                  box-shadow: 5px 0 0 0 {SERIES[0]}, 10px 0 0 0 {SERIES[2]}; margin-right: 11px; }}
.marchio .chi {{ font-weight: 700; letter-spacing: .04em; text-transform: uppercase; font-size: 12px; }}
.marchio .prodotto {{ margin-left: auto; font-size: 11px; color: var(--muted);
                     letter-spacing: .10em; text-transform: uppercase; }}
.copertina h1 {{ font-size: 30px; line-height: 1.16; margin: 0 0 8px; letter-spacing: -.012em; }}
.copertina .lead {{ font-size: 15px; color: var(--muted); margin: 0 0 22px; max-width: 62ch; }}
.frontespizio {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
                gap: 0; margin: 0 0 26px; border-top: 1px solid var(--grid); }}
.frontespizio .voce {{ padding: 9px 14px 9px 0; border-bottom: 1px solid var(--grid); }}
.frontespizio dt {{ font-size: 10px; letter-spacing: .09em; text-transform: uppercase;
                   color: var(--muted); margin-bottom: 3px; }}
.frontespizio dd {{ margin: 0; font-size: 13.5px; font-weight: 600; }}
.toc-t {{ font-size: 10px; letter-spacing: .09em; text-transform: uppercase;
         color: var(--muted); margin-bottom: 8px; }}

/* ── Fogli turno ─────────────────────────────────────────────────────
   Gli allegati sono gli stessi fogli che escono da «Fucina → turni guida
   → esporta → Fogli turno»: un turno per pagina, nel formato che il
   conducente si trova in mano. Sta tutto sotto .foglio perche' la
   relazione ha gia' un suo foglio di stile e i due non devono pestarsi. */
.foglio {{ border: 1px solid var(--grid); border-radius: 8px; padding: 14px 16px 10px;
          margin: 16px 0; background: #fff; break-inside: avoid; font-size: 12px; }}
.foglio h4 {{ margin-top: 2px; }}
.foglio .testa {{ display: flex; justify-content: space-between; align-items: flex-start;
          border-bottom: 2px solid var(--accent); padding-bottom: 7px; }}
.foglio .matricola {{ margin: 0; font-size: 34px; font-weight: 800; line-height: 1;
          letter-spacing: -.02em; color: var(--ink); }}
.foglio .testa .sub {{ display: flex; align-items: center; gap: 8px; margin-top: 7px; }}
.foglio .deposito {{ font-weight: 700; color: var(--ink2); font-size: 14px; letter-spacing: .02em; }}
.foglio .destra {{ text-align: right; color: var(--ink2); }}
.foglio .destra div {{ margin-bottom: 3px; }}
.foglio .destra b {{ font-size: 14px; color: var(--ink); font-variant-numeric: tabular-nums; }}
.foglio .k {{ text-transform: uppercase; letter-spacing: .08em; color: var(--muted);
          font-weight: 700; font-size: 9.5px; margin-right: 8px; }}
.foglio .chip {{ display: inline-block; border: 1px solid var(--grid); border-radius: 999px;
          padding: 1px 9px; font-size: 10px; font-weight: 600; color: var(--ink2);
          background: #f6f6f3; white-space: nowrap; }}
.foglio .chip.verde {{ background: #dcf0dc; border-color: #9ccb9c; color: #14532d; }}
.foglio .chip.vuota {{ background: #fff; }}
.foglio .programma {{ display: flex; justify-content: space-between; color: var(--muted);
          font-size: 11px; padding: 5px 0 7px; }}
.foglio .riga {{ display: grid; grid-template-columns: 96px 46px 1fr 46px 46px;
          align-items: center; gap: 8px; padding: 4px 6px; }}
.foglio .riga .lbl {{ font-style: italic; font-weight: 700; color: var(--ink2); }}
.foglio .riga .t {{ font-weight: 700; font-variant-numeric: tabular-nums; }}
.foglio .riga .t.fine {{ text-align: right; }}
.foglio .riga .freccia {{ color: var(--muted); }}
.foglio .riga .chip {{ justify-self: end; }}
.foglio .riga.cambio {{ grid-template-columns: 96px 46px 1fr auto; background: #fdf6e3; border-radius: 4px; }}
.foglio .corsa {{ border: 1px solid var(--grid); border-left: 4px solid var(--accent);
          border-radius: 6px; padding: 7px 9px; margin: 5px 0; break-inside: avoid; }}
.foglio .corsa-testa {{ display: grid; grid-template-columns: 68px fit-content(190px) 1fr fit-content(190px) 54px;
          align-items: center; gap: 8px; }}
.foglio .bollino {{ display: block; padding: 4px 6px; border: 1px solid #9ccb9c; border-radius: 6px;
          background: #dcf0dc; color: #14532d; font-weight: 800; font-size: 17px; text-align: center; }}
.foglio .tm {{ font-size: 9.5px; color: var(--muted); margin-top: 3px; font-weight: 600; text-align: center; }}
.foglio .part .big, .foglio .arrivo .big {{ font-size: 20px; font-weight: 800; line-height: 1.05;
          color: var(--ink); font-variant-numeric: tabular-nums; }}
.foglio .part .dove, .foglio .arrivo .dove {{ font-size: 12px; font-weight: 600; color: var(--ink2); }}
.foglio .arrivo {{ text-align: right; }}
/* fra partenza e arrivo, la descrizione del percorso: i punti orari */
.foglio .percorso {{ display: flex; flex-wrap: wrap; justify-content: center; align-content: center;
          gap: 2px 12px; font-size: 10.5px; color: var(--ink2); min-width: 0; }}
.foglio .percorso span {{ white-space: nowrap; }}
.foglio .percorso b {{ color: var(--ink); font-variant-numeric: tabular-nums; }}
.foglio .coda {{ display: flex; flex-direction: column; align-items: flex-end; gap: 3px; }}
/* la riserva: una banda verde alta come una corsa, inizio a sinistra e fine a destra */
.foglio .riserva {{ display: flex; align-items: center; gap: 10px; margin: 5px 0; padding: 7px 9px;
          background: #dcfce7; border: 1px solid #16a34a; border-left: 4px solid #15803d;
          border-radius: 6px; color: #14532d; break-inside: avoid; }}
.foglio .riserva .big {{ font-size: 20px; font-weight: 800; line-height: 1.05; font-variant-numeric: tabular-nums; }}
.foglio .riserva .centro {{ flex: 1; display: flex; flex-direction: column; align-items: center; gap: 1px; }}
.foglio .riserva .centro b {{ font-size: 15px; letter-spacing: .14em; }}
.foglio .riserva .centro span {{ font-size: 11px; font-weight: 600; }}
.foglio .stacco {{ display: flex; align-items: center; gap: 8px; color: var(--muted);
          font-size: 10px; font-weight: 700; letter-spacing: .1em; margin: 5px 0; }}
.foglio .stacco::before, .foglio .stacco::after {{ content: ""; flex: 1; border-top: 1px dashed var(--grid); }}
.foglio .stacco.forte {{ color: #7a4b00; }}
.foglio .stacco.forte::before, .foglio .stacco.forte::after {{ border-top: 2px solid {STATUS['warning']}; }}
/* la sosta (pagata, breve): una riga blu, tratteggiata */
.foglio .stacco.sosta {{ color: #0369a1; }}
.foglio .stacco.sosta::before, .foglio .stacco.sosta::after {{ border-top: 2px dashed #38bdf8; }}
/* l'interruzione (non è lavoro): una banda ambra, diversa dalla riserva verde */
.foglio .interruzione {{ display: flex; align-items: center; gap: 10px; margin: 5px 0; padding: 7px 9px;
          background: #fef3c7; border: 1px solid #d97706; border-left: 4px solid #b45309;
          border-radius: 6px; color: #78350f; break-inside: avoid; }}
.foglio .interruzione .big {{ font-size: 20px; font-weight: 800; line-height: 1.05; font-variant-numeric: tabular-nums; }}
.foglio .interruzione .centro {{ flex: 1; display: flex; flex-direction: column; align-items: center; gap: 1px; }}
.foglio .interruzione .centro b {{ font-size: 15px; letter-spacing: .14em; }}
.foglio .interruzione .centro span {{ font-size: 11px; font-weight: 600; }}
.foglio .richiamo {{ display: inline-block; min-width: 17px; height: 17px; line-height: 17px;
          text-align: center; background: {STATUS['critical']}; color: #fff; border-radius: 4px;
          font-size: 10px; font-weight: 800; }}
.foglio .piede {{ border-top: 1px solid var(--axis); margin-top: 9px; padding-top: 7px; font-size: 11px; }}
.foglio .piede .conti b {{ margin-right: 16px; font-variant-numeric: tabular-nums; }}
.foglio .piede .note {{ margin-top: 6px; }}
.foglio .piede .nota {{ display: flex; gap: 8px; align-items: flex-start; margin-top: 3px; }}
.foglio .piede .nota.assenti {{ color: var(--muted); }}
.foglio table {{ font-size: 11.5px; margin: 6px 0 8px; }}
@media print {{
  @page {{ margin: 16mm 14mm 18mm; }}
  .copertina {{ break-after: page; page-break-after: always; }}
  .marchio {{ border-bottom-width: 1.5px; }}
  .foglio {{ break-before: page; page-break-before: always; break-inside: avoid;
            border: none; border-radius: 0; padding: 0; margin: 0; }}
  .foglio .corsa {{ break-inside: avoid; page-break-inside: avoid; }}
  .foglio:first-of-type {{ break-before: auto; page-break-before: auto; }}
  body {{ background: #fff; }}
  .page {{ max-width: none; padding: 0; }}
  h2 {{ page-break-before: always; border-top: none; }}
  h2.first {{ page-break-before: auto; }}
  details.tv {{ display: none; }}
  figure.viz {{ border: none; }}
}}
"""
