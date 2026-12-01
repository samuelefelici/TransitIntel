"""I GRAFICI DELLA RELAZIONE UFFICIALE (report_ufficiale.py).

Si aggiungono a report_charts, di cui usano le stesse regole: SVG scritto a
mano, nessuna dipendenza, ogni figura con la sua tabella dei dati. Qui stanno
quelli che servono al documento compatto: i colori delle linee sono quelli
veri (report_builder.colore_linea), non una tavolozza a otto tinte.
"""
from __future__ import annotations

import math
from typing import Sequence

import report_charts as rc
from report_charts import AXIS, FONT, GRID, INK, INK2, MUTED, colore_tratto, contrasto_su_bianco, esc, fmt_n, hm

# La scala sequenziale neutra delle mappe di calore: dal chiaro allo scuro in una
# tinta sola (ardesia), uguale per tutte le righe. Il colore della linea sta
# nel suo bollino, non nelle celle.
SCALA_NEUTRA = ("#eef1f5", "#1e293b")


def _mescola(a: str, b: str, t: float) -> str:
    """Il colore a una frazione t (0-1) fra a e b, in RGB."""
    ca = [int(a[k:k + 2], 16) for k in (1, 3, 5)]
    cb = [int(b[k:k + 2], 16) for k in (1, 3, 5)]
    return "#" + "".join(f"{round(x + (y - x) * t):02x}" for x, y in zip(ca, cb))


def bordo_bollino(sfondo: str) -> str:
    """Il bordo di 1 px di un bollino chiaro (giallo, celeste): sul bianco il
    bollino col colore ufficiale non si staccherebbe dal foglio. Vuoto se il
    colore e' gia' abbastanza scuro."""
    try:
        chiaro = contrasto_su_bianco(sfondo) < 3.0
    except (ValueError, IndexError):
        return ""
    return colore_tratto(sfondo) if chiaro else ""


def _ora(h: int) -> str:
    """L'ora del giorno sull'asse: 25 → «01»."""
    return f"{h % 24:02d}"


# ── Colonne impilate con una tinta per serie (le linee, col loro colore) ──
def colonne_impilate(categorie: Sequence[str], serie: Sequence[tuple[str, Sequence[float], str]], titolo: str,
                     sottotitolo: str = "", unita: str = "", width: int = 900, height: int = 270,
                     nota: str = "") -> str:
    """serie: [(nome, valori per categoria, colore)]."""
    nc = len(categorie)
    if not nc or not serie:
        return ""
    left, right, top, bottom = 40, 10, 14, 34
    pw, ph = width - left - right, height - top - bottom
    tot = [sum(s[1][i] for s in serie) for i in range(nc)]
    vmax = max(tot) or 1
    step = rc._nice_step(vmax, 4)
    vtop = math.ceil(vmax / step) * step
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(titolo)}">']
    g = 0.0
    while g <= vtop + 1e-9:
        y = top + ph - ph * g / vtop
        out.append(f'<line x1="{left}" y1="{y:.1f}" x2="{left + pw}" y2="{y:.1f}" stroke="{GRID}" stroke-width="1"/>')
        out.append(f'<text x="{left - 6}" y="{y + 4:.1f}" font-size="10" fill="{MUTED}" text-anchor="end" font-family=\'{FONT}\'>{fmt_n(g)}</text>')
        g += step
    banda = pw / nc
    bw = min(26.0, banda * 0.74)
    for i, cat in enumerate(categorie):
        cx = left + banda * i + banda / 2
        acc = 0.0
        for nome, valori, col in serie:
            col = colore_tratto(col)
            v = float(valori[i] or 0)
            if v <= 0:
                continue
            y0 = top + ph - ph * (acc + v) / vtop
            h = ph * v / vtop
            out.append(f'<rect x="{cx - bw / 2:.1f}" y="{y0:.1f}" width="{bw:.1f}" height="{max(0.5, h - 0.8):.1f}" fill="{col}">'
                       f'<title>{esc(cat)} · {esc(nome)}: {fmt_n(v)}{(" " + esc(unita)) if unita else ""}</title></rect>')
            acc += v
        if tot[i]:
            out.append(f'<text x="{cx:.1f}" y="{top + ph - ph * tot[i] / vtop - 4:.1f}" font-size="9.5" fill="{INK2}" '
                       f'text-anchor="middle" font-family=\'{FONT}\'>{fmt_n(tot[i])}</text>')
        out.append(f'<text x="{cx:.1f}" y="{height - 18}" font-size="10" fill="{INK}" text-anchor="middle" font-family=\'{FONT}\'>{esc(cat)}</text>')
    out.append(f'<line x1="{left}" y1="{top + ph}" x2="{left + pw}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
    if unita:
        out.append(f'<text x="{left}" y="{height - 3}" font-size="9.5" fill="{MUTED}" font-family=\'{FONT}\'>{esc(unita)}</text>')
    out.append("</svg>")
    legenda = rc._legend([s[0] for s in serie], [colore_tratto(s[2]) for s in serie])
    tab = rc._table(["Ora"] + [s[0] for s in serie] + ["Totale"],
                    [[cat] + [fmt_n(s[1][i]) for s in serie] + [fmt_n(tot[i])] for i, cat in enumerate(categorie)],
                    caption="Dati del grafico")
    return rc.figure(titolo, "".join(out), subtitle=sottotitolo, legend=legenda, table=tab, note=nota)


# ── Mappa di calore: righe (linee) per colonne (ore) ──
def mappa_calore(righe: Sequence[tuple[str, str]], colonne: Sequence[str], valori: Sequence[Sequence[float]],
                 titolo: str, sottotitolo: str = "", nota: str = "", width: int = 900, label_w: int = 64) -> str:
    """righe: [(nome, colore)]; valori[r][c]. Le celle sono su una scala sola,
    dal chiaro allo scuro (SCALA_NEUTRA), uguale per tutte le linee: il valore
    si confronta fra le righe senza che un giallo sembri «meno» di un blu. La
    linea si riconosce dal bollino a sinistra, col suo colore."""
    nr, nc = len(righe), len(colonne)
    if not nr or not nc:
        return ""
    cell_h, top, bottom = 15, 18, 6
    cw = (width - label_w - 8) / nc
    height = top + nr * (cell_h + 2) + bottom
    vmax = max((v for r in valori for v in r), default=0) or 1
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(titolo)}">']
    for c, nome in enumerate(colonne):
        out.append(f'<text x="{label_w + cw * c + cw / 2:.1f}" y="{top - 6}" font-size="9" fill="{MUTED}" text-anchor="middle" '
                   f'font-family=\'{FONT}\'>{esc(nome)}</text>')
    for r, (nome, col) in enumerate(righe):
        y = top + r * (cell_h + 2)
        sf, tx = _bollino(col, nome)
        bordo = bordo_bollino(sf)
        tratto_b = f' stroke="{bordo}" stroke-width="1"' if bordo else ""
        out.append(f'<rect x="2" y="{y}" width="{label_w - 10}" height="{cell_h}" rx="3" fill="{sf}"{tratto_b}/>'
                   f'<text x="{2 + (label_w - 10) / 2:.1f}" y="{y + cell_h - 4}" font-size="9.5" font-weight="700" fill="{tx}" '
                   f'text-anchor="middle" font-family=\'{FONT}\'>{esc(nome)}</text>')
        for c in range(nc):
            v = float(valori[r][c] or 0)
            x = label_w + cw * c
            if v <= 0:
                out.append(f'<rect x="{x + 0.5:.1f}" y="{y}" width="{cw - 1:.1f}" height="{cell_h}" fill="#f4f3ef"/>')
                continue
            t = 0.12 + 0.88 * v / vmax
            cella = _mescola(SCALA_NEUTRA[0], SCALA_NEUTRA[1], t)
            out.append(f'<rect x="{x + 0.5:.1f}" y="{y}" width="{cw - 1:.1f}" height="{cell_h}" fill="{cella}">'
                       f'<title>{esc(nome)} · {esc(colonne[c])}: {fmt_n(v)}</title></rect>')
            if cw >= 18:
                testo = "#ffffff" if contrasto_su_bianco(cella) >= 4.5 else INK
                out.append(f'<text x="{x + cw / 2:.1f}" y="{y + cell_h - 4}" font-size="8.5" fill="{testo}" text-anchor="middle" '
                           f'font-family=\'{FONT}\'>{fmt_n(v)}</text>')
    out.append("</svg>")
    tab = rc._table(["Linea"] + list(colonne), [[n] + [fmt_n(v) for v in valori[i]] for i, (n, _) in enumerate(righe)],
                    caption="Dati della mappa di calore")
    return rc.figure(titolo, "".join(out), subtitle=sottotitolo, table=tab, note=nota)


# il vecchio nome, per chi lo usa ancora
tratto = colore_tratto


def _bollino(colore: str | None, nome: str = "") -> tuple[str, str]:
    """(sfondo, testo) del bollino di una linea: il suo colore, o la tavolozza."""
    import report_builder as rb
    return rb.colore_linea(colore, nome)


# ── Tempi di percorrenza per ora di partenza, una linea per riquadro ──
def percorrenze_per_linea(pannelli: Sequence[dict], titolo: str, sottotitolo: str = "", nota: str = "",
                          ora0: int = 5, ora1: int = 26, larghezza: int = 290, altezza: int | None = None) -> str:
    """pannelli: [{linea, colore, versi: [{nome, corse: [(partenza_min, durata_min)]}]}].

    Ogni riquadro e' una linea: l'asse orizzontale e' la giornata (uguale per
    tutti, cosi' i riquadri si confrontano), quello verticale la durata della
    corsa. Pieno l'andata, vuoto il ritorno. Una durata che sale nelle ore di
    punta si vede subito; una piatta dice che l'orario non segue il traffico."""
    if not pannelli:
        return ""
    W, H = larghezza, altezza or round(larghezza * 118 / 290)
    left, right, top, bottom = 30, 8, 8, 20
    pw, ph = W - left - right, H - top - bottom
    t0, t1 = ora0 * 60, ora1 * 60
    X = lambda t: left + pw * (min(max(t, t0), t1) - t0) / (t1 - t0)  # noqa: E731
    celle, righe_tab = [], []
    for p in pannelli:
        durate = [d for v in p["versi"] for _, d in v["corse"]]
        if not durate:
            continue
        lo, hi = min(durate), max(durate)
        pad = max(2, (hi - lo) * 0.25)
        y0, y1 = max(0, math.floor((lo - pad) / 5) * 5), math.ceil((hi + pad) / 5) * 5
        if y1 - y0 < 10:
            y1 = y0 + 10
        Y = lambda d: top + ph - ph * (d - y0) / (y1 - y0)  # noqa: E731
        sf, tx = _bollino(p["colore"], p["linea"])
        st = tratto(sf)
        svg = [f'<svg class="chart" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" aria-label="linea {esc(p["linea"])}">']
        for h in range(ora0, ora1 + 1, 3):
            x = X(h * 60)
            svg.append(f'<line x1="{x:.1f}" y1="{top}" x2="{x:.1f}" y2="{top + ph}" stroke="{GRID}" stroke-width="1"/>'
                       f'<text x="{x:.1f}" y="{H - 6}" font-size="8.5" fill="{MUTED}" text-anchor="middle" font-family=\'{FONT}\'>{_ora(h)}</text>')
        for d in (y0, y1):
            svg.append(f'<text x="{left - 4}" y="{Y(d) + 3:.1f}" font-size="8.5" fill="{MUTED}" text-anchor="end" font-family=\'{FONT}\'>{d}′</text>')
        svg.append(f'<line x1="{left}" y1="{top + ph}" x2="{left + pw}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
        for k, v in enumerate(p["versi"][:2]):
            pts = sorted(v["corse"])
            if len(pts) > 1:
                d_ = " ".join(f"{'M' if j == 0 else 'L'}{X(a):.1f},{Y(b):.1f}" for j, (a, b) in enumerate(pts))
                tratteggio = ' stroke-dasharray="3 2"' if k else ""
                svg.append(f'<path d="{d_}" fill="none" stroke="{st}" stroke-width="1.2" stroke-opacity="0.55"{tratteggio}/>')
            for a, b in pts:
                svg.append(f'<circle cx="{X(a):.1f}" cy="{Y(b):.1f}" r="2.6" fill="{st if k == 0 else "#ffffff"}" stroke="{st}" stroke-width="1.2">'
                           f'<title>{esc(v["nome"])} · partenza {rc.ora_asse(a)}: {fmt_n(b)} minuti</title></circle>')
            if pts:
                ds = sorted(b for _, b in pts)
                righe_tab.append((p["linea"], v["nome"], fmt_n(len(pts)), f'{fmt_n(ds[0])}′', f'{fmt_n(ds[len(ds) // 2])}′', f'{fmt_n(ds[-1])}′'))
        svg.append("</svg>")
        versi = "".join(f'<span class="verso{" r" if k else ""}"><i style="border-color:{st};{"background:" + st if not k else ""}"></i>'
                           f'{esc(v["nome"])}</span>' for k, v in enumerate(p["versi"][:2]))
        bordo = bordo_bollino(sf)
        celle.append(f'<div class="pannello"><div class="p-testa"><span class="bollino-l" style="background:{sf};color:{tx}'
                     + (f';box-shadow:inset 0 0 0 1px {bordo}' if bordo else "") + '">'
                     f'{esc(p["linea"])}</span><span class="p-versi">{versi}</span></div>{"".join(svg)}</div>')
    if not celle:
        return ""
    tab = rc._table(["Linea", "Verso", "Corse", "Più breve", "Mediana", "Più lunga"], righe_tab,
                    caption="Durate delle corse per linea e verso", numeric_from=2)
    # in file da tre, ognuna un blocco che non si spezza: in stampa il grafico
    # va a pagina nuova fra una fila e l'altra, e non lascia mezza pagina
    # bianca per non dividersi (una griglia sola non si divide bene)
    file = "".join(f'<div class="intero fila-pannelli"><div class="pannelli">{"".join(celle[i:i + 3])}</div></div>'
                   for i in range(0, len(celle), 3))
    return rc.figure(titolo, file, subtitle=sottotitolo, table=tab, note=nota, classe="divisibile")


# ── Le percorrenze di tutte le linee su una scala sola ──
def fasce_percorrenza(righe: Sequence[dict], titolo: str, sottotitolo: str = "", nota: str = "",
                      width: int = 900, row_h: int = 15) -> str:
    """righe: [{linea, colore, verso, durate: [minuti]}], gia' nell'ordine voluto.

    Una riga per linea e verso; la barra va dalla corsa piu' breve alla piu'
    lunga, sulla stessa scala per tutte le righe, e il trattino chiaro e' la
    mediana. Una barra corta (o un punto) e' una linea con la stessa percorrenza
    tutto il giorno; una barra lunga, una linea che cambia con le ore."""
    righe = [r for r in righe if r.get("durate")]
    if not righe:
        return ""
    tutte = [x for r in righe for x in r["durate"]]
    lo = max(0, math.floor(min(tutte) / 5) * 5)
    hi = max(lo + 10, math.ceil(max(tutte) / 5) * 5)
    bl_w, verso_w, val_w, top, bottom = 40, 196, 58, 20, 6
    left = bl_w + verso_w + 6
    pw = width - left - val_w
    height = top + len(righe) * row_h + bottom
    X = lambda m: left + pw * (m - lo) / (hi - lo)  # noqa: E731
    passo = 5 if hi - lo <= 40 else 10
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(titolo)}">']
    for g in range(lo, hi + 1, passo):
        x = X(g)
        out.append(f'<line x1="{x:.1f}" y1="{top - 4}" x2="{x:.1f}" y2="{height - bottom}" stroke="{GRID}" stroke-width="1"/>'
                   f'<text x="{x:.1f}" y="{top - 8}" font-size="9.5" fill="{MUTED}" text-anchor="middle" font-family=\'{FONT}\'>{g}′</text>')
    tab = []
    for i, r in enumerate(righe):
        y = top + i * row_h
        cy = y + row_h / 2
        sf, tx = _bollino(r["colore"], r["linea"])
        bordo = bordo_bollino(sf)
        tratto_b = f' stroke="{bordo}" stroke-width="1"' if bordo else ""
        verso = str(r.get("verso") or "")
        verso = verso if len(verso) <= 36 else verso[:35].rstrip() + "…"
        ds = sorted(r["durate"])
        a, b, med = ds[0], ds[-1], ds[len(ds) // 2]
        col = colore_tratto(r["colore"])
        out.append(f'<rect x="1" y="{y + 1.5:.1f}" width="{bl_w - 8}" height="{row_h - 3}" rx="3" fill="{sf}"{tratto_b}/>'
                   f'<text x="{1 + (bl_w - 8) / 2:.1f}" y="{cy + 3.4:.1f}" font-size="9.5" font-weight="700" fill="{tx}" '
                   f'text-anchor="middle" font-family=\'{FONT}\'>{esc(r["linea"])}</text>'
                   f'<text x="{bl_w}" y="{cy + 3.4:.1f}" font-size="9.5" fill="{INK2}" font-family=\'{FONT}\'>{esc(verso)}</text>')
        titolo_r = f'{r["linea"]} {r.get("verso") or ""}: {len(ds)} corse, da {a}′ a {b}′ (mediana {med}′)'
        if b > a:
            out.append(f'<rect x="{X(a):.1f}" y="{cy - 3:.1f}" width="{X(b) - X(a):.1f}" height="6" rx="3" fill="{col}">'
                       f'<title>{esc(titolo_r)}</title></rect>'
                       f'<rect x="{X(med) - 1:.1f}" y="{cy - 2:.1f}" width="2" height="4" fill="#ffffff"/>')
        else:
            out.append(f'<circle cx="{X(a):.1f}" cy="{cy:.1f}" r="3.5" fill="{col}"><title>{esc(titolo_r)}</title></circle>')
        out.append(f'<text x="{width - val_w + 6}" y="{cy + 3.4:.1f}" font-size="9.5" fill="{INK}" font-family=\'{FONT}\'>'
                   f'{f"{a}–{b}′" if b > a else f"{a}′"}</text>')
        tab.append((r["linea"], r.get("verso") or "", fmt_n(len(ds)), f"{a}′", f"{med}′", f"{b}′"))
    out.append("</svg>")
    tabella = rc._table(["Linea", "Verso", "Corse", "Più breve", "Mediana", "Più lunga"], tab,
                        caption="Durate delle corse per linea e verso", numeric_from=2)
    return rc.figure(titolo, "".join(out), subtitle=sottotitolo, table=tabella, note=nota)


# ── Orario-percorso: la corsa tipica di ogni linea, orario contro realta' ──
SOGLIA_SCARTO_S = 120


def durata_mss(s: float | int | None, segno: bool = False) -> str:
    """Secondi → «3′35″»; col segno «+3′35″» / «−0′40″» (meno tipografico)."""
    if s is None:
        return "–"
    s = int(round(s))
    a = abs(s)
    testo = f"{a // 60}′{a % 60:02d}″"
    if not segno:
        return ("−" if s < 0 else "") + testo
    return ("+" if s > 0 else "−" if s < 0 else "±") + testo


def colore_scarto(scarto_s: float | None, stati: dict) -> str:
    """Il colore dello scarto al capolinea, come il verdetto della pagina Tempi
    di percorrenza: oltre 2′ in piu' l'orario e' stretto (critico), oltre 2′ in
    meno e' largo (attenzione), dentro i 2′ regge (buono)."""
    if scarto_s is None:
        return stati["neutro"]
    if scarto_s > SOGLIA_SCARTO_S:
        return stati["critico"]
    if scarto_s < -SOGLIA_SCARTO_S:
        return stati["attenzione"]
    return stati["buono"]


def _accorcia(testo: str, n: int) -> str:
    return testo if len(testo) <= n else testo[:n - 1].rstrip() + "…"


def _pannello_orario(v: dict, stati: dict, larghezza: int, nome_fermata=lambda x: x) -> str:
    """Un verso: le fermate in verticale nell'ordine del percorso, i minuti dalla
    partenza in orizzontale; tratteggio l'orario, linea piena il reale, l'area
    fra le due e' il tempo perso o guadagnato. Punto pieno: il tratto che arriva
    li' ha passaggi osservati; vuoto: non ne ha e vale l'orario."""
    punti = [p for p in (v.get("punti") or []) if isinstance(p, dict)]
    if len(punti) < 2:
        return ""
    osservati = any(p.get("osservato") for p in punti)
    n = len(punti)
    riga = max(7.5, min(11.0, 420.0 / (n - 1)))
    fs = min(7.5, riga - 0.5)
    # il margine tiene il nome piu' lungo: 0,7 em a carattere copre Inter
    # anche con molte maiuscole; oltre i 24 caratteri il nome si accorcia
    nomi = [_accorcia(nome_fermata(str(p.get("fermata") or "")), 24) for p in punti]
    left = min(round(larghezza * 0.46), max(70, round(max(len(x) for x in nomi) * fs * 0.7) + 8))
    right, top, bottom = 8, 6, 18
    pw = larghezza - left - right
    altezza = round(top + (n - 1) * riga + bottom)
    t_max = max(60, max(max(int(p.get("progS") or 0), int(p.get("realeS") or 0)) for p in punti))
    X = lambda t: left + pw * t / t_max  # noqa: E731
    Y = lambda i: top + i * riga  # noqa: E731
    scarto = v.get("scartoS") if osservati else None
    col = colore_scarto(scarto, stati)
    titolo = f'linea {v.get("linea")} verso {nome_fermata(str(v.get("a") or ""))}'
    out = [f'<svg class="chart" viewBox="0 0 {larghezza} {altezza}" width="{larghezza}" height="{altezza}" '
           f'role="img" aria-label="Orario-percorso, {esc(titolo)}">']
    passo = 300 if t_max <= 2700 else 600
    for t in range(0, t_max + 1, passo):
        x = X(t)
        out.append(f'<line x1="{x:.1f}" y1="{top - 3}" x2="{x:.1f}" y2="{Y(n - 1) + 3:.1f}" stroke="{GRID}" stroke-width="1"/>'
                   f'<text x="{x:.1f}" y="{altezza - 5}" font-size="7.5" fill="{MUTED}" text-anchor="middle" '
                   f'font-family=\'{FONT}\'>{t // 60}′</text>')
    for i, nome in enumerate(nomi):
        capo = i in (0, n - 1)
        peso = ' font-weight="700"' if capo else ""
        out.append(f'<line x1="{left}" y1="{Y(i):.1f}" x2="{left + pw}" y2="{Y(i):.1f}" stroke="{GRID}" stroke-width="0.5"/>'
                   f'<text x="{left - 4}" y="{Y(i) + fs * 0.36:.1f}" font-size="{fs:.1f}" fill="{INK if capo else INK2}" '
                   f'text-anchor="end"{peso} font-family=\'{FONT}\'>{esc(nome)}</text>')
    prog = [(X(int(p.get("progS") or 0)), Y(i)) for i, p in enumerate(punti)]
    reale = [(X(int(p.get("realeS") or 0)), Y(i)) for i, p in enumerate(punti)]
    if osservati:
        area = " L".join(f"{x:.1f},{y:.1f}" for x, y in prog + reale[::-1])
        out.append(f'<path d="M{area} Z" fill="{col}" fill-opacity="0.13"/>')
    out.append('<path d="' + " ".join(f"{'M' if i == 0 else 'L'}{x:.1f},{y:.1f}" for i, (x, y) in enumerate(prog))
               + f'" fill="none" stroke="{stati["neutro"]}" stroke-width="1.2" stroke-dasharray="4 3" stroke-linejoin="round"/>')
    if osservati:
        out.append('<path d="' + " ".join(f"{'M' if i == 0 else 'L'}{x:.1f},{y:.1f}" for i, (x, y) in enumerate(reale))
                   + f'" fill="none" stroke="{col}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>')
        for i, p in enumerate(punti):
            ps, rs = int(p.get("progS") or 0), int(p.get("realeS") or 0)
            pieno = bool(p.get("osservato"))
            tip = (f'{nomi[i]}: orario {durata_mss(ps)}, reale {durata_mss(rs)} dalla partenza '
                   f'({durata_mss(rs - ps, True)})' + ("" if pieno else ", tratto senza passaggi osservati"))
            out.append(f'<circle cx="{reale[i][0]:.1f}" cy="{reale[i][1]:.1f}" r="2" fill="{col if pieno else "#ffffff"}" '
                       f'stroke="{col}" stroke-width="1"><title>{esc(tip)}</title></circle>')
    out.append("</svg>")
    return "".join(out)


def orario_percorso(versi: Sequence[dict], titolo: str, stati: dict, sottotitolo: str = "", nota: str = "",
                    larghezza: int = 324, nome_fermata=lambda x: x) -> str:
    """versi: [{linea, colore, direzione, a, corse, punti: [{fermata, progS, realeS, osservato}],
    progTotS, realeTotS, scartoS, coperturaPct}], gia' in ordine di linea.

    Una fila per linea, andata e ritorno affiancati: il diagramma orario-percorso
    della pagina Tempi di percorrenza, per la corsa tipica. stati: i colori
    buono / attenzione / critico / neutro (l'orario) del documento."""
    per_linea: dict[str, list[dict]] = {}
    for v in versi:
        if isinstance(v, dict) and len(v.get("punti") or []) >= 2:
            per_linea.setdefault(str(v.get("linea") or "–"), []).append(v)
    if not per_linea:
        return ""
    file, righe_tab = [], []
    for linea, vv in per_linea.items():
        celle = []
        for v in vv:
            osservati = any(p.get("osservato") for p in v.get("punti") or [])
            scarto = v.get("scartoS") if osservati else None
            col = colore_scarto(scarto, stati)
            sf, tx = _bollino(v.get("colore"), linea)
            bordo = bordo_bollino(sf)
            verso = f'verso {nome_fermata(str(v.get("a") or ""))}'
            cifra = (f'<span class="op-scarto" style="color:{col}">{durata_mss(scarto, True)} al capolinea</span>'
                     if scarto is not None else '<span class="op-scarto">senza passaggi osservati</span>')
            dettaglio = (f'orario {durata_mss(v.get("progTotS"))}'
                         + (f' · reale {durata_mss(v.get("realeTotS"))}' if scarto is not None else "")
                         + f' · {fmt_n(v.get("corse"))} corse · tratti osservati {fmt_n(v.get("coperturaPct"))}%')
            celle.append(f'<div class="pannello op-verso"><div class="p-testa"><span class="bollino-l" style="background:{sf};color:{tx}'
                         + (f';box-shadow:inset 0 0 0 1px {bordo}' if bordo else "") + f'">{esc(linea)}</span>'
                         f'<span class="op-nome">{esc(_accorcia(verso, 40))}</span>{cifra}</div>'
                         f'<div class="op-dett">{esc(dettaglio)}</div>'
                         f'{_pannello_orario(v, stati, larghezza, nome_fermata)}</div>')
            righe_tab.append((linea, verso, fmt_n(v.get("corse")), durata_mss(v.get("progTotS")),
                              durata_mss(v.get("realeTotS")) if scarto is not None else "–",
                              durata_mss(scarto, True) if scarto is not None else "–", f'{fmt_n(v.get("coperturaPct"))}%'))
        file.append(f'<div class="intero fila-pannelli"><div class="op-fila">{"".join(celle)}</div></div>')
    legenda = (f'<div class="op-legenda"><span><svg width="18" height="6"><line x1="0" y1="3" x2="18" y2="3" stroke="{stati["neutro"]}" '
               f'stroke-width="1.2" stroke-dasharray="4 3"/></svg> orario</span>'
               f'<span><svg width="18" height="6"><line x1="0" y1="3" x2="18" y2="3" stroke="{INK2}" stroke-width="1.8"/></svg> reale</span>'
               f'<span><i class="op-p pieno"></i> tratto osservato</span><span><i class="op-p"></i> senza passaggi: vale l\'orario</span>'
               f'<span><b style="color:{stati["critico"]}">oltre 2′ in più</b> · <b style="color:{stati["buono"]}">entro 2′</b> · '
               f'<b style="color:{stati["attenzione"]}">oltre 2′ in meno</b></span></div>')
    tab = rc._table(["Linea", "Verso", "Corse", "Orario", "Reale", "Scarto", "Tratti osservati"], righe_tab,
                    caption="Orario e reale al capolinea, per linea e verso", numeric_from=2)
    return rc.figure(titolo, legenda + "".join(file), subtitle=sottotitolo, table=tab, note=nota, classe="divisibile")


# ── La giornata in un colpo d'occhio: corse per ora (colonne), vetture e conducenti (linee) ──
def giornata(ore: Sequence[int], corse: Sequence[float], vetture: Sequence[float], conducenti: Sequence[float],
             titolo: str, sottotitolo: str = "", width: int = 560, height: int = 200, colori: dict | None = None) -> str:
    if not ore:
        return ""
    colori = colori or {}
    c_corse, c_vett, c_cond = colori.get("corse", "#cbd5e1"), colori.get("vetture", "#4f46e5"), colori.get("conducenti", "#0d9488")
    left, right, top, bottom = 28, 8, 10, 22
    pw, ph = width - left - right, height - top - bottom
    vmax = max(list(corse) + list(vetture) + list(conducenti) + [1])
    step = rc._nice_step(vmax, 4)
    vtop = math.ceil(vmax / step) * step
    n = len(ore)
    banda = pw / n
    Y = lambda v: top + ph - ph * v / vtop  # noqa: E731
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(titolo)}">']
    g = 0.0
    while g <= vtop + 1e-9:
        out.append(f'<line x1="{left}" y1="{Y(g):.1f}" x2="{left + pw}" y2="{Y(g):.1f}" stroke="{GRID}" stroke-width="1"/>'
                   f'<text x="{left - 5}" y="{Y(g) + 3:.1f}" font-size="9" fill="{MUTED}" text-anchor="end" font-family=\'{FONT}\'>{fmt_n(g)}</text>')
        g += step
    for i, h in enumerate(ore):
        x = left + banda * i
        out.append(f'<rect x="{x + banda * 0.14:.1f}" y="{Y(corse[i]):.1f}" width="{banda * 0.72:.1f}" height="{ph * corse[i] / vtop:.1f}" '
                   f'rx="2" fill="{c_corse}"><title>{rc.ora_asse(h * 60)} · {fmt_n(corse[i])} corse in partenza</title></rect>')
        if i % 2 == 0:
            out.append(f'<text x="{x + banda / 2:.1f}" y="{height - 7}" font-size="9" fill="{MUTED}" text-anchor="middle" font-family=\'{FONT}\'>{_ora(h)}</text>')
    for vals, col, nome in ((vetture, c_vett, "vetture in linea"), (conducenti, c_cond, "conducenti in servizio")):
        d_ = " ".join(f"{'M' if i == 0 else 'L'}{left + banda * i + banda / 2:.1f},{Y(v):.1f}" for i, v in enumerate(vals))
        out.append(f'<path d="{d_}" fill="none" stroke="{col}" stroke-width="2.2" stroke-linejoin="round"><title>{nome}</title></path>')
    out.append(f'<line x1="{left}" y1="{top + ph}" x2="{left + pw}" y2="{top + ph}" stroke="{AXIS}" stroke-width="1"/>')
    out.append("</svg>")
    legenda = rc._legend(["corse in partenza", "vetture in linea", "conducenti in servizio"], [c_corse, c_vett, c_cond])
    tab = rc._table(["Ora", "Corse", "Vetture", "Conducenti"],
                    [(rc.ora_asse(h * 60), fmt_n(corse[i]), fmt_n(vetture[i]), fmt_n(conducenti[i])) for i, h in enumerate(ore)],
                    caption="La giornata ora per ora")
    return rc.figure(titolo, "".join(out), subtitle=sottotitolo, legend=legenda, table=tab)


# ── Una barra al 100%: come si divide un totale ──
def barra_parti(parti: Sequence[tuple[str, float, str]], titolo: str, sottotitolo: str = "", fmt=None,
                width: int = 560, height: int = 46) -> str:
    """parti: [(nome, valore, colore)]. Le etichette stanno sotto, con il valore e la quota."""
    fmt = fmt or (lambda v: fmt_n(v))
    tot = sum(max(0.0, float(v or 0)) for _, v, _ in parti)
    if tot <= 0:
        return ""
    out = [f'<svg class="chart" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(titolo)}">']
    x = 0.0
    for nome, v, col in parti:
        w = width * max(0.0, float(v or 0)) / tot
        if w <= 0:
            continue
        out.append(f'<rect x="{x:.1f}" y="4" width="{max(0.5, w - 1.5):.1f}" height="{height - 8}" rx="3" fill="{col}">'
                   f'<title>{esc(nome)}: {esc(fmt(v))} ({100 * float(v) / tot:.0f} %)</title></rect>')
        if w > 42:
            out.append(f'<text x="{x + w / 2:.1f}" y="{height / 2 + 4:.1f}" font-size="11" font-weight="700" fill="#ffffff" '
                       f'text-anchor="middle" font-family=\'{FONT}\'>{100 * float(v) / tot:.0f}%</text>')
        x += w
    out.append("</svg>")
    voci = "".join(f'<span class="lg"><i style="background:{c}"></i>{esc(n)} <b>{esc(fmt(v))}</b></span>'
                   for n, v, c in parti if float(v or 0) > 0)
    tab = rc._table(["Voce", "Valore", "Quota"], [(n, fmt(v), f"{100 * float(v or 0) / tot:.0f} %") for n, v, _ in parti],
                    caption="Dati del grafico")
    return rc.figure(titolo, "".join(out), subtitle=sottotitolo, legend=f'<div class="legend">{voci}</div>', table=tab)


# ── Dove si cambia: un cerchio per luogo, grande quanto i cambi che ci avvengono ──
def mappa_luoghi(luoghi: Sequence[dict], titolo: str, sottotitolo: str = "", nota: str = "",
                 colore: str = "#c2410c", width: int = 900, height: int = 520) -> str:
    """luoghi: [{nome, lat, lon, n, dettaglio}]."""
    pts = [(float(x["lat"]), float(x["lon"])) for x in luoghi if x.get("lat") is not None and x.get("lon") is not None]
    if not pts:
        return ""
    P, riquadro = rc.proiettore(pts, width, height, margine=0.16)
    strato, motivo = rc._strato_sfondo(riquadro, width, height)
    out = [f'<svg class="chart map" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="{esc(titolo)}">', strato]
    nmax = max((int(x.get("n") or 0) for x in luoghi), default=1) or 1
    for x in sorted(luoghi, key=lambda z: -int(z.get("n") or 0)):
        if x.get("lat") is None:
            continue
        cx, cy = P(float(x["lat"]), float(x["lon"]))
        r = 8 + 22 * math.sqrt(int(x.get("n") or 0) / nmax)
        out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="{colore}" fill-opacity="0.28" stroke="{colore}" stroke-width="2">'
                   f'<title>{esc(x["nome"])}: {esc(x.get("dettaglio") or "")}</title></circle>')
        out.append(f'<text x="{cx:.1f}" y="{cy + 4:.1f}" font-size="11.5" font-weight="800" fill="{INK}" text-anchor="middle" '
                   f'font-family=\'{FONT}\'>{fmt_n(x.get("n") or 0)}</text>')
        out.append(rc._etichetta(cx, cy - r - 5, x["nome"], 11, "700", "middle"))
    out.append("</svg>")
    tab = rc._table(["Luogo", "Cambi", "Dettaglio"], [(x["nome"], fmt_n(x.get("n") or 0), x.get("dettaglio") or "") for x in luoghi],
                    caption="I luoghi dei cambi", numeric_from=1)
    return rc.figure(titolo, "".join(out), subtitle=sottotitolo, table=tab, note=rc._nota_con_sfondo(motivo, nota))
