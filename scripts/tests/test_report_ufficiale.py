"""La relazione ufficiale (report_ufficiale.py): cruscotto in prima pagina, i
capitoli nell'ordine del ragionamento, i marchi, i colori delle linee."""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import report_builder as rb  # noqa: E402
import report_charts as rc  # noqa: E402
import report_grafici as rg  # noqa: E402
import report_ufficiale as ru  # noqa: E402
from test_report_builder import _con_cambi, _con_incasso, _dossier, _duty, _piece  # noqa: E402


def _con_linee(d):
    """Due linee coi colori del Planning Studio, corse in andata e ritorno, nodi con le coordinate."""
    d = json.loads(json.dumps(d))
    d["meta"]["scenarioName"] = "Scenario di prova · 6 corse"
    d["network"]["lines"] = [{"name": "1/4", "routeId": "r1", "color": "#FF9900", "trips": 4, "km": 12.5, "longName": "LINEA 1-4  NORD - SUD"},
                             {"name": "3", "routeId": "r3", "color": None, "trips": 2}]
    d["network"]["clusters"] = [{"name": "Nodo Nord", "stops": [{"name": "Nord A", "lat": 43.60, "lon": 13.50},
                                                                {"name": "Nord B", "lat": 43.601, "lon": 13.501}]},
                                {"name": "Nodo Sud", "stops": [{"name": "Sud A", "lat": 43.58, "lon": 13.52}]}]
    v = d["final"]["vsp"]["vehicleShifts"][0]
    for t in v["trips"]:
        if t.get("type") == "trip" and t.get("routeName") == "1/4":
            t["firstStopName"], t["lastStopName"] = ("Capolinea Nord", "Capolinea Sud") if t["departureMin"] == 440 else ("Capolinea Sud", "Capolinea Nord")
    return d


def test_regge_un_dossier_vuoto_e_dice_tutti_i_capitoli():
    html = rb.build({})
    assert "<h1>" in html and "Relazione del programma di esercizio" in html
    for _, titolo in ru.TOC[1:]:
        assert titolo in html, titolo
    assert "non e' stato prodotto" not in html.replace("&#x27;", "'")


def test_il_titolo_e_il_progetto_con_la_data_e_ci_sono_i_due_marchi():
    d = _con_linee(_dossier())
    d["meta"].update(projectName="Rete festiva", udpName="Rete festiva · Festivo · Domenica (340 corse)",
                     dayType="Festivo · Domenica (scuole aperte) (festivo/domenica_aperte/-)",
                     dssName="32 turni tutti interi", generatedAt="2026-09-21 17:06")
    html = rb.build(d)
    # il <title> (il nome proposto per il PDF) e' il nome completo dello scenario
    assert "<title>Scenario di prova · 6 corse</title>" in html
    cop = html[html.index('class="copertina"'):html.index('id="cruscotto"')]
    assert "<h1>Rete festiva</h1>" in cop and '<div class="sottotitolo">domenica 20 settembre 2026</div>' in cop
    assert "Programma di esercizio · Festivo</div>" in cop
    # i dati: lo scenario per intero, l'UdP senza il conteggio vecchio, il giorno-tipo
    # col suo nome (parentesi comprese) ma senza il codice, la data di produzione
    assert "<dd>Scenario di prova · 6 corse</dd>" in cop
    assert "<dd>Rete festiva · Festivo · Domenica</dd>" in cop and "340 corse" not in html
    assert "<dd>Festivo · Domenica (scuole aperte)</dd>" in cop and "domenica_aperte" not in html
    assert "<dd>32 turni tutti interi</dd>" in cop and "<dd>21/09/2026 17:06</dd>" in cop
    assert "Giorno di servizio" not in cop, "la data e' gia' nel sottotitolo"
    # la testatina delle pagine stampate e il titolo salvato in Cerbero sono la stessa riga
    assert '@top-left { content: "Rete festiva · domenica 20 settembre 2026"' in html
    assert rb.summary_of(d)["title"] == "Rete festiva · domenica 20 settembre 2026"
    assert "relazione generata da Cerbero Scheduling Engine il 21/09/2026 17:06" in html
    # in copertina il marchio dell'analisi (Cerbero blu), col nome del modulo in testo vero
    assert '<div class="marchio-c" style="--tema:#1059a2"><img src="data:image/png;base64,' in cop
    assert '<span class="m-sotto">Transportation Management</span>' in cop
    # <sf/>: parentesi nell'arancio del marchio, a pie' di pagina e non in testata
    assert '<span class="sf-k">&lt;</span>sf<span class="sf-k">/&gt;</span>' in html and "samuelefelici.com" in html
    assert "marchio-sf" not in cop and "marchio-sf" in html[html.index('class="chiusura"'):]
    # la filigrana geometrica, fitta e leggera, su tutte le pagine: un'immagine
    # fissa e non uno sfondo, cosi' esce in stampa anche senza «grafica di sfondo»
    assert '<img class="filigrana" src="data:image/svg+xml;base64,' in html and "body.uff::before" not in html


def test_i_capitoli_seguono_l_ordine_del_ragionamento():
    html = rb.build(_con_cambi(_con_linee(_dossier())))
    pos = [html.index(f'id="{i_}"') for i_, _ in ru.TOC]
    assert pos == sorted(pos), "cruscotto, domanda, linee, scambi, distribuzione, turni, vetture, cambi, metodo"
    # la relazione lunga di prima resta disponibile a parte
    assert "4. Metodo e modelli matematici" in rb.build_esteso(_dossier())


def test_il_cruscotto_ha_i_numeri_che_contano_coi_colori_dei_temi():
    d = _con_incasso(_con_linee(_dossier()))
    html = rb.build(d)
    # pagina 1: la sintesi, i quattro numeri che contano e la giornata
    cop = html[html.index('class="copertina"'):html.index('id="cruscotto"')]
    assert cop.index("In sintesi") < cop.index('class="numeri"') < cop.index("La giornata")
    numeri = cop[cop.index('class="numeri"'):cop.index("La giornata")]
    for voce in ("Costo giornaliero", "Corse", "Vetture", "Turni guida"):
        assert f'<div class="t-l">{voce}</div>' in numeri, voce
    assert f'<b style="color:{ru.CRITICO}">margine −€ 602</b>' in numeri, "il margine sotto il costo, in rosso"
    assert "Il turno più pesante è" in cop
    # pagina 2: il cruscotto, che comincia col suo titolo e finisce con l'indice
    cr = html[html.index('id="cruscotto"'):html.index('id="domanda"')]
    assert cr.index('<div class="pag-t">Cruscotto</div>') < cr.index('class="intero gruppi"') < cr.index("Dove va il costo") < cr.index('class="indice"')
    for voce in ("Costo giornaliero", "Incasso giornaliero", "Margine", "Corse", "km in linea", "Vetture (turni macchina)",
                 "Turni guida", "Lavoro medio", "Conformità", "Carico medio", "Cambi in linea"):
        assert voce in cr, voce
    assert "€ 688" in cr, "costo del documento: vetture al netto delle penalità (88) + guida (600)"
    assert f'<div class="t-v" style="color:{ru.CRITICO}">−€ 602</div>' in cr, "il margine negativo in rosso"
    # i sei gruppi hanno il colore della parte (analisi), non sei colori diversi
    assert cr.count(f'<div class="gruppo" style="--tema:{ru.TEMA["analisi"]}">') == 6
    assert "Carico dei turni guida" in cr and "In sintesi" not in cr


def test_linee_coi_loro_colori_e_tempi_di_percorrenza_nella_giornata():
    html = rb.build(_con_linee(_dossier()))
    cap = html[html.index('id="linee"'):html.index('id="scambi"')]
    # arancio chiaro: numero scuro e un bordo di 1 px piu' scuro che lo stacca dal foglio
    assert '<span class="bl" style="background:#ff9900;color:#0f172a;box-shadow:inset 0 0 0 1px #d68100">1/4</span>' in cap
    assert ">Nord - Sud<" in cap, "il nome lungo senza «LINEA 1-4», scritto per bene"
    # tutte le linee su una scala sola, ogni verso una riga
    assert "<strong>Quanto dura una corsa, linea per linea</strong>" in cap
    fasce = cap[cap.index("Quanto dura una corsa"):]
    assert "verso Capolinea Sud" in fasce and "verso Capolinea Nord" in fasce and ">3</text>" in fasce
    # la distribuzione delle corse: colonne per linea e mappa di calore
    dist = html[html.index('id="distribuzione"'):html.index('id="turni"')]
    assert "Corse in partenza ora per ora, per linea" in dist and "Il ritmo di ogni linea" in dist


def test_i_versi_di_una_linea():
    corse = [{"firstStopName": "A", "lastStopName": "B", "departureMin": 400, "arrivalMin": 430},
             {"firstStopName": "B", "lastStopName": "A", "departureMin": 440, "arrivalMin": 465},
             {"firstStopName": "A", "lastStopName": "B", "departureMin": 470, "arrivalMin": 502}]
    v = ru.versi_della_linea(corse)
    assert [x["nome"] for x in v] == ["verso B", "verso A"]
    assert v[0]["corse"] == [(400, 30), (470, 32)] and v[1]["corse"] == [(440, 25)]
    circ = ru.versi_della_linea([{"firstStopName": "A", "lastStopName": "A", "departureMin": 400, "arrivalMin": 430}])
    assert [x["nome"] for x in circ] == ["circolare"]


def test_vetture_per_la_centrale_operativa_e_cambi_in_linea():
    d = _con_cambi(_con_linee(_dossier()))
    d["final"]["crew"]["handovers"][0]["clusterName"] = "Nodo Nord"
    html = rb.build(d)
    vet = html[html.index('id="vetture"'):html.index('id="cambi"')]
    assert "Chi guida ogni vettura, ora per ora" in vet and "Il programma di ogni vettura" in vet
    assert "Passaggi di vettura in deposito" in vet and "centrale operativa" in vet
    cam = html[html.index('id="cambi"'):html.index('id="metodo"')]
    assert "Dove si cambia vettura" in cam and "Nodo Nord" in cam, "la mappa dei luoghi di cambio"
    # un solo schema, nel capitolo 6, coi due marcatori; il capitolo 7 ci rimanda
    assert "Lo schema dei cambi in linea" not in html and "capitolo 6 («Chi guida ogni vettura, ora per ora»)" in cam
    assert "numeri nei quadrati sono le righe dei passaggi in deposito" in vet and "nei cerchi le righe dei cambi in linea" in vet
    assert "10′ (11:40–11:50)" in cam, "la vettura ferma senza conducente"


def test_cambi_numerati_da_uno_senza_buchi_nello_schema_e_nella_tabella():
    d = _con_cambi(_con_linee(_dossier()))
    N = ru.numeri(d)
    for elenco in (N["cambiLinea"], N["cambiDeposito"]):
        assert [c["n"] for c in elenco] == list(range(1, len(elenco) + 1))
        assert [c["at"] for c in elenco] == sorted(c["at"] for c in elenco), "in ordine di ora"
    html = rb.build(d)
    cam = html[html.index('id="cambi"'):html.index('id="metodo"')]
    righe = re.findall(r"<tr><td[^>]*>(\d+)</td>", cam)
    assert [int(x) for x in righe] == list(range(1, len(N["cambiLinea"]) + 1))


def test_testi_puliti():
    assert ru.plurale(1, "volta", "volte") == "1 volta" and ru.plurale(2, "volta", "volte") == "2 volte"
    assert ru.ora(440) == "7:20" and ru.ora(1540) == "1:40⁺¹" and ru.ora("25:22") == "1:22⁺¹" and ru.ora(None) == "–"
    casi = {"PIAZZA XX SETTEMBRE": "Piazza XX Settembre", "Piazza Iv Maggio": "Piazza IV Maggio",
            "P.ZA DEL MERCATO": "P.za del Mercato", "STAZIONE F.S. (CAP. 6)": "Stazione F.S. (Cap. 6)",
            "VIA DELL'ORTO": "Via dell'Orto", "Corso Mario rossi": "Corso Mario Rossi", "C.D.": "C.D.",
            "V.LE DELLA REPUBBLICA - CAPOLINEA": "V.le della Repubblica - Capolinea", "STAZIONE FS": "Stazione FS",
            "Piazza U.Rossi Centro": "Piazza U.Rossi Centro", "": ""}
    for dentro, fuori in casi.items():
        assert ru.nome_fermata(dentro) == fuori, (dentro, ru.nome_fermata(dentro))
    # niente «comune di –» se il nome manca, niente «1 volte»
    d = _con_cambi(_con_linee(_dossier()))
    d.setdefault("analisi", {}).setdefault("territorio", {})["comune"] = {"abitanti": 1000}
    html = rb.build(d)
    assert "comune di –" not in html and not re.search(r"\b1 volte", html)


def test_un_capitolo_rotto_non_si_porta_via_il_documento(monkeypatch):
    def esplode(_d, _n):
        raise KeyError("campo cambiato")
    monkeypatch.setattr(ru, "render_scambi", esplode)
    html = rb.build(_con_linee(_dossier()))
    assert "non e' stato prodotto" in html
    assert 'id="distribuzione"' in html and 'id="cambi"' in html


def test_i_colori_chiari_si_scuriscono_per_punti_e_tratti():
    assert rg.tratto("#ffff00") != "#ffff00" and rb._luminanza(rg.tratto("#ffff00")) < 0.42
    assert rg.tratto("#1d4ed8") == "#1d4ed8"


def test_la_sintesi_elenca_i_capitoli_nuovi():
    s = rb.summary_of(_dossier())
    assert s["sections"][0] == "Cruscotto" and "7. Cambi in linea" in s["sections"]


def test_la_testatina_di_stampa_non_esce_dalla_stringa_css():
    """Il nome dello scenario va nella testatina delle pagine stampate, dentro una
    stringa CSS: virgolette, barre e «</style>» non devono chiuderla."""
    assert ru._stringa_css('a "b" \\ c') == 'a \\"b\\" \\\\ c'
    assert ru._stringa_css("x</style><script>") == "x\\3C /style\\3E \\3C script\\3E "
    assert ru._stringa_css("riga\nnuova") == "riga\\A nuova"
    d = _con_linee(_dossier())
    d["meta"]["projectName"] = 'Prova "x" </style><script>alert(1)</script>'
    html = rb.build(d)
    stile = html[html.index("<style>"):html.index("</style>") + 8]
    assert "<script" not in stile and "alert(1)" in stile, "il nome resta nel CSS, neutralizzato"
    assert "<script>alert(1)" not in html
    assert '@top-left { content: "Prova \\"x\\" \\3C /style\\3E ' in stile


def test_date_in_un_solo_formato():
    """Per esteso nel titolo, gg/mm/aaaa hh:mm per la data di produzione."""
    assert ru._data_lunga("2026-11-29") == "domenica 29 novembre 2026"
    assert ru._data_lunga("2026-02-02T08:00") == "lunedì 2 febbraio 2026"
    assert ru._data_lunga("") == "" and ru._data_lunga("ieri") == ""
    assert ru._data_ora("2026-11-30 17:06") == "30/11/2026 17:06"
    assert ru._data_ora("2026-11-30T09:05:00Z") == "30/11/2026 09:05"
    assert ru._data_ora("2026-11-30") == "30/11/2026" and ru._data_ora("") == ""


def test_i_dati_della_copertina_senza_ripetizioni():
    # il conteggio nel nome dell'UdP e' quello di quando e' stata creata: via
    assert ru._senza_conteggio("Rete · Festivo (340 corse)") == "Rete · Festivo"
    assert ru._senza_conteggio("Rete (scuole aperte)") == "Rete (scuole aperte)"
    assert ru._giorno_tipo({"dayType": "Feriale (invernale) (fer/inv)"}) == "Feriale (invernale)"
    # la riga «Turni guida» c'e' solo se dice qualcosa di diverso dallo scenario
    d = _dossier()
    d["meta"]["dssName"] = d["meta"]["scenarioName"]
    cop = rb.build(d)
    cop = cop[cop.index('class="copertina"'):cop.index('id="cruscotto"')]
    assert "<dt>Turni guida</dt>" not in cop and "<dt>Scenario</dt>" in cop
    # senza progetto ne' data il titolo regge
    d["meta"] = {"scenarioName": "Solo scenario"}
    html = rb.build(d)
    assert "<h1>Solo scenario</h1>" in html and 'class="sottotitolo"' not in html
    assert rb.summary_of(d)["title"] == "Solo scenario"


def test_una_tinta_un_significato():
    """I colori delle parti non sono colori di stato, ne' colori dei dati; ogni
    capitolo ha il colore e il marchio della sua parte."""
    stati = {ru.BUONO, ru.ATTENZIONE, ru.CRITICO}
    dati = {ru.VETTURE, ru.CONDUCENTI, ru.CORSE, ru.GENERICO, *ru.CONDUCENTI_SFUMATURE}
    assert not set(ru.TEMA.values()) & stati and not set(ru.TEMA.values()) & dati
    assert not dati & stati and len(set(ru.TEMA.values())) == len(ru.TEMA)
    assert ru.ARANCIO not in set(ru.TEMA.values()) | dati | stati, "l'arancio di <sf/> resta suo"
    html = rb.build(_con_cambi(_con_linee(_dossier())))
    attese = {"domanda": "analisi", "linee": "pianificazione", "scambi": "pianificazione", "distribuzione": "pianificazione",
              "turni": "turni", "vetture": "turni", "cambi": "turni"}
    for cap, parte in attese.items():
        h2 = html.index(f'<h2 id="{cap}">')
        testa = html[html.rindex('<section class="cap"', 0, h2):html.index("</header>", h2)]
        assert f'<section class="cap" style="--tema:{ru.TEMA[parte]}">' in testa, cap
        assert f'<span class="m-sotto">{ru.MARCHI[parte][1]}</span>' in testa, cap


def test_colore_tratto_almeno_3_a_1_sul_bianco_con_la_stessa_tinta():
    import colorsys
    import random
    casi = ["#ffff00", "#00ffff", "#ff9900", "#ffffff", "#7ed321", "#f5a623", "#fde047", "#e2e8f0"]
    casi += ["#%06x" % random.Random(k).randrange(0x1000000) for k in range(300)]
    for c in casi:
        t = rc.colore_tratto(c)
        assert rc.contrasto_su_bianco(t) >= 3.0, (c, t)
        if rc.contrasto_su_bianco(c) >= 3.0:
            assert t == c, "un colore gia' leggibile resta com'e'"
            continue
        h0, l0, s0 = colorsys.rgb_to_hls(*(int(c[k:k + 2], 16) / 255 for k in (1, 3, 5)))
        h1, l1, s1 = colorsys.rgb_to_hls(*(int(t[k:k + 2], 16) / 255 for k in (1, 3, 5)))
        assert l1 < l0, (c, t)
        if s0 > 0.15 and 0.05 < l1:
            assert min(abs(h1 - h0), 1 - abs(h1 - h0)) < 0.02, ("la tinta resta", c, t)
    assert rc.colore_tratto("") == "" and rc.colore_tratto(None) is None


def test_bollini_chiari_col_bordo_e_scuri_senza():
    assert rg.bordo_bollino("#ffff00") and rc.contrasto_su_bianco(rg.bordo_bollino("#ffff00")) >= 3
    assert rg.bordo_bollino("#1d4ed8") == ""
    assert "box-shadow" not in ru.bollino("2", {"2": "#1d4ed8"})


def test_font_incorporato_e_peso_degli_allegati():
    """Inter nei tre pesi dentro il documento, col nome che nessun sistema ha;
    font e marchi insieme pesano meno di 400 KB."""
    html = rb.build(_dossier())
    for peso in (400, 600, 800):
        assert f'font-family: "Inter Relazione"; font-style: normal; font-weight: {peso}; font-display: block; src: url("data:font/woff2;base64,' in html
    assert 'font-family="&quot;Inter Relazione&quot;' in html or "font-family='\"Inter Relazione\"" in html or '"Inter Relazione",system-ui' in html
    import base64 as b64
    import re as _re
    allegati = sum(len(m) for m in _re.findall(r"data:(?:font/woff2|image/png);base64,[A-Za-z0-9+/=]+", html))
    assert allegati < 400 * 1024, allegati
    assert len(b64.b64decode(ru._immagine("fonts/inter-400.woff2").split(",", 1)[1])) > 10000


def test_sui_dati_di_prova_mappa_nota_linee_e_orari_tornano():
    """Il dossier di prova (una giornata vera, anonima): i cambi sulla mappa e
    nella nota sono tutti, ogni linea e' nel grafico a scala comune, gli orari
    sono in un formato solo."""
    import html as H
    d = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "dossier_relazione.json")))
    html = rb.build(d)
    N = ru.numeri(d)
    cam = html[html.index('id="cambi"'):html.index('id="metodo"')]
    assert len(N["cambiLinea"]) == 22
    if '<figure class="viz"><figcaption><strong>Dove si cambia vettura</strong>' in cam:
        # la mappa c'e': i suoi luoghi e quelli della nota fanno tutti i cambi
        fig = cam[cam.index("Dove si cambia vettura"):cam.index("</figure>", cam.index("Dove si cambia vettura"))]
        per_luogo = {n: int(c) for n, c in re.findall(r'<tr><td>([^<]+)</td><td class="num">(\d+)</td>', fig)}
        assert sum(per_luogo.values()) == 22
        nota_ = re.search(r"Senza coordinate, quindi non sulla mappa: ([^<]*)\.", cam)
        for nome, k in re.findall(r"([^,]+?) \((\d+) cambi?o?\)", nota_.group(1) if nota_ else ""):
            assert per_luogo[H.unescape(nome.strip())] == int(k)
    else:
        # nessun luogo ha le coordinate: la nota li dice tutti, coi loro cambi
        nota_ = re.search(r"non c'è la mappa: ([^<]*)\.</p>", cam)
        assert nota_ and sum(int(k) for k in re.findall(r"\((\d+) cambi?o?\)", nota_.group(1))) == 22
    lin = html[html.index('id="linee"'):html.index('id="scambi"')]
    f = lin[lin.index("Quanto dura una corsa"):lin.index("</figure>", lin.index("Quanto dura una corsa"))]
    in_fasce = set(re.findall(r'font-weight="700" fill="[^"]+" text-anchor="middle" font-family=[^>]*>([^<]+)</text>', f))
    assert {str(t.get("routeName")) for t in ru.corse_di_servizio(d)} <= in_fasce, "nessuna linea scompare"
    testo = " ".join(H.unescape(re.sub(r"<[^>]+>", " ", re.sub(r"<style>.*?</style>", "", html, flags=re.S))).split())
    assert not re.findall(r"\b2[4-9]:\d\d\b", testo), "dopo mezzanotte si scrive 1:40⁺¹"
    assert not re.findall(r"(?<![\d:/])0\d:\d\d\b", testo) and "(+1)" not in testo
    assert not re.search(r"\b1 volte|comune di –| Iv ", testo)


# ── le vetture del programma di oggi ──────────────────────────────

def test_vetture_e_km_a_vuoto_dal_programma_salvato_non_dal_calcolo():
    """Il programma ritoccato dopo il calcolo (una vettura in più): le metriche
    del motore restano 1 vettura e 3,2 km, il server conta 2 vetture e 5 km e
    rifà il costo vetture con le tariffe uniche. Cruscotto, sintesi e nota di
    metodo dicono il programma di oggi."""
    d = _dossier()
    d["final"]["vsp"]["programma"] = {"vetture": 2, "kmVuoto": 5.0, "minVuoto": 20, "modificato": True,
                                      "calcolo": {"vetture": 1, "kmVuoto": 3.2}, "costoTariffe": 150.0}
    N = ru.numeri(d)
    assert N["vetture"] == 2 and N["kmVuoto"] == 5.0
    assert N["costoVetture"] == 150.0
    assert "tariffe uniche" in ru.render_metodo(d, N)
    s = rb.summary_of(d)
    assert s["vehicles"] == 2 and s["deadheadKm"] == 5.0 and s["vehicleCostEur"] == 150.0


def test_il_programma_del_calcolo_tiene_il_costo_del_motore():
    d = _dossier()
    d["final"]["vsp"]["programma"] = {"vetture": 1, "kmVuoto": 3.2, "minVuoto": 15, "modificato": False,
                                      "calcolo": {"vetture": 1, "kmVuoto": 3.2}, "costoTariffe": 150.0}
    N = ru.numeri(d)
    assert N["vetture"] == 1 and N["costoVetture"] == 100.0 - 12.0, "costo del motore al netto delle penalità"
    assert "tariffe uniche" not in ru.render_metodo(d, N)


def test_senza_il_conto_del_server_le_vetture_si_contano_dai_turni_macchina():
    """Un dossier di prima: niente final.vsp.programma. Le vetture sono quelle
    dei turni macchina, il costo resta quello del calcolo (le tariffe e i km dei
    percorsi stanno sul server)."""
    d = _dossier()
    d["final"]["vsp"]["vehicleShifts"] = d["final"]["vsp"]["vehicleShifts"] * 2
    N = ru.numeri(d)
    assert N["vetture"] == 2
    assert N["costoVetture"] == 100.0 - 12.0


def _con_orario_percorso(d, versi=None, **oss):
    """L'orario-percorso del dossier: la linea 1/4 in andata (2′30″ oltre
    l'orario, un tratto senza passaggi) e in ritorno (entro i 2′)."""
    d = json.loads(json.dumps(d))
    punti_a = [{"fermata": "CAPOLINEA NORD", "progS": 0, "realeS": 0, "osservato": True},
               {"fermata": "Piazza <Centrale>", "progS": 300, "realeS": 390, "osservato": True},
               {"fermata": "CAPOLINEA SUD", "progS": 600, "realeS": 750, "osservato": False}]
    punti_r = [{"fermata": "CAPOLINEA SUD", "progS": 0, "realeS": 0, "osservato": True},
               {"fermata": "CAPOLINEA NORD", "progS": 540, "realeS": 500, "osservato": True}]
    base = [{"linea": "1/4", "colore": None, "direzione": 0, "a": "CAPOLINEA SUD", "corse": 3, "corseDelVerso": 3,
             "punti": punti_a, "progTotS": 600, "realeTotS": 750, "scartoS": 150, "coperturaPct": 50},
            {"linea": "1/4", "colore": None, "direzione": 1, "a": "CAPOLINEA NORD", "corse": 2, "corseDelVerso": 2,
             "punti": punti_r, "progTotS": 540, "realeTotS": 500, "scartoS": -40, "coperturaPct": 100}]
    d.setdefault("analisi", {})["orarioPercorso"] = {
        "osservazione": {"tipoGiorno": "festivo", "giornate": 13, "dal": "2026-09-06", "al": "2026-11-29",
                         "transiti": 816, "fonte": "SIRI", "disponibile": True, **oss},
        "versi": base if versi is None else versi}
    return d


def test_orario_e_realta_per_ogni_linea_nel_capitolo_delle_percorrenze():
    html = rb.build(_con_orario_percorso(_con_linee(_dossier())))
    cap = html[html.index('id="linee"'):html.index('id="scambi"')]
    assert "<strong>Orario e realtà, linea per linea</strong>" in cap
    fig = cap[cap.index("Orario e realtà, linea per linea"):]
    # andata e ritorno della stessa linea nella stessa fila
    assert fig.count('<div class="op-fila">') == 1 and fig.count('class="pannello op-verso"') == 2
    # lo scarto al capolinea col colore del suo verdetto, come la pagina Tempi di percorrenza
    assert f'<span class="op-scarto" style="color:{ru.CRITICO}">+2′30″ al capolinea</span>' in fig
    assert f'<span class="op-scarto" style="color:{ru.BUONO}">−0′40″ al capolinea</span>' in fig
    assert "verso Capolinea Sud" in fig and "verso Capolinea Nord" in fig, "i nomi scritti per bene"
    assert "orario 10′00″ · reale 12′30″ · 3 corse · tratti osservati 50%" in fig
    # l'orario tratteggiato, il reale pieno, l'area fra le due
    assert 'stroke-dasharray="4 3"' in fig and 'fill-opacity="0.13"' in fig
    # il tratto senza passaggi: punto vuoto, e lo dice
    assert 'fill="#ffffff"' in fig and "tratto senza passaggi osservati" in fig
    # i nomi dal dossier passano da esc()
    assert "<centrale>" not in html.lower() and "&lt;centrale&gt;" in fig.lower()
    # le giornate osservate, per esteso
    assert "nelle 13 giornate festive dal 6 settembre al 29 novembre 2026 (816 passaggi" in fig
    # la sintesi prima del grafico, coi conti dei versi
    assert "sui 2 versi con passaggi osservati: più lenti dell'orario di oltre 2′ 1, entro i 2′ 1, più veloci di oltre 2′ 0" \
        in cap.replace("&#x27;", "'")
    assert "Più lenti dell'orario:" in cap.replace("&#x27;", "'") and "Più veloci:" not in cap


def test_orario_e_realta_senza_dati_o_con_errore():
    colori = {}
    assert ru.orario_e_realta(_dossier(), colori) == ""
    e = ru.orario_e_realta(_con_orario_percorso(_dossier(), versi=[]), colori)
    assert e == ""
    err = _dossier()
    err.setdefault("analisi", {})["orarioPercorso"] = {"errore": "orario-percorso non calcolato: <timeout>"}
    t = ru.orario_e_realta(err, colori)
    assert "non è stato calcolato" in t and "&lt;timeout&gt;" in t
    # nessun tratto osservato: niente grafico vuoto, una nota
    muti = [{"linea": "3", "a": "B", "punti": [{"fermata": "A", "progS": 0, "realeS": 0, "osservato": False},
                                              {"fermata": "B", "progS": 300, "realeS": 300, "osservato": False}],
             "progTotS": 300, "realeTotS": 300, "scartoS": 0, "coperturaPct": 0}]
    t = ru.orario_e_realta(_con_orario_percorso(_dossier(), versi=muti), colori)
    assert "non si può fare" in t and "op-fila" not in t


def test_durate_in_minuti_e_secondi_e_colore_dello_scarto():
    assert rg.durata_mss(215) == "3′35″" and rg.durata_mss(215, True) == "+3′35″"
    assert rg.durata_mss(-40, True) == "−0′40″" and rg.durata_mss(0, True) == "±0′00″" and rg.durata_mss(None) == "–"
    stati = {"buono": "b", "attenzione": "a", "critico": "c", "neutro": "n"}
    assert [rg.colore_scarto(x, stati) for x in (121, 120, -120, -121, None)] == ["c", "b", "b", "a", "n"]
    assert ru._dal_al("2026-09-06", "2026-11-29") == "dal 6 settembre al 29 novembre 2026"
    assert ru._dal_al("2025-12-28", "2026-01-04") == "dal 28 dicembre 2025 al 4 gennaio 2026"
    assert ru._dal_al("", "x") == ""
