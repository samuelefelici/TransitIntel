# Font della relazione ufficiale

Inter 4.0 (The Inter Project Authors, licenza SIL Open Font License 1.1, testo in `OFL.txt`),
in tre pesi: 400, 600 e 800. `report_ufficiale.py` li incorpora nel documento come data URI
`@font-face` col nome «Inter Relazione», così il PDF è uguale su ogni macchina e non dipende
dai font installati.

Sono sottoinsiemi: Latin, Latin-1 e i pochi simboli che la relazione usa (trattini, primo
′, euro, frecce, ≥, apici ⁺¹, □ e ○). Ogni file pesa circa 20 KB. Per rifarli, da un Inter
4.x statico in OTF e con `pip install fonttools brotli`:

```sh
U="U+0020-007E,U+00A0-00FF,U+0131,U+0152-0153,U+02C6,U+02DA,U+02DC,U+2010-2027,U+2030,U+2032-2033,U+2039-203A,U+2070,U+2074-207B,U+20AC,U+2122,U+2190-2193,U+2212,U+2248,U+2260,U+2264-2265,U+25A1,U+25CB,U+25CF"
for p in "400 Regular" "600 SemiBold" "800 ExtraBold"; do set -- $p
  python3 -m fontTools.subset Inter-$2.otf --unicodes="$U" \
    --layout-features='kern,liga,calt,ccmp,locl,mark,mkmk,tnum,case' \
    --flavor=woff2 --desubroutinize --no-hinting --name-IDs='*' --output-file=inter-$1.woff2
done
```

Se la relazione comincia a usare un carattere fuori da questo elenco, aggiungilo a `U` e
rifai i file: altrimenti il browser lo prende da un altro font.
