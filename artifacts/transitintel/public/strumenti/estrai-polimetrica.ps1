<#
.SYNOPSIS
  Prepara i due file della polimetrica della bigliettazione per Cerbero.

.DESCRIPTION
  Si collega al database della bigliettazione regionale, fa solo letture, e
  scrive in una cartella sul Desktop («Polimetrica per Cerbero») i due file che
  Cerbero carica in Polimetriche > una fotografia > «Polimetrica della bigliettazione»:

    punti.csv        i punti tariffari di ogni linea, nell'ordine, col km
                     (linea, percorso, direzione, ordine, codice, nome, nodo, km)
    polimetrica.csv  una riga per coppia di nodi
                     (linea, percorso, direzione, da, a, km, tariffario, fascia, forzata)

  Solo rete e tariffe: nessun dato di persone. Il database non viene toccato.

  Prima controlla che le tre tabelle della polimetrica abbiano le colonne che
  servono. Se qualcosa non torna si ferma e scrive struttura.txt con i nomi
  delle tabelle e delle colonne (solo i nomi, nessun dato), da mandare a chi
  segue Cerbero.

  Uso: tasto destro sul file > «Esegui con PowerShell», poi rispondere alle
  domande (il nome del server e del database sono quelli che si vedono in
  SQL Server Management Studio).

.EXAMPLE
  .\estrai-polimetrica.ps1 -Server SERVER\ISTANZA -Database NOME_DEL_DATABASE

.EXAMPLE
  .\estrai-polimetrica.ps1 -Server SERVER -Database NOME_DEL_DATABASE -Accesso Sql
  Con utente e password di SQL Server: li chiede in una finestra.
#>
[CmdletBinding()]
param(
  [string]$Server,
  [string]$Database,
  [ValidateSet('Windows', 'Sql')][string]$Accesso,
  [System.Management.Automation.PSCredential]$Credenziale,
  [string]$Cartella,
  [switch]$SenzaPausa
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

# Le colonne che servono, tabella per tabella. Dove una colonna può chiamarsi in
# più modi, i nomi sono separati da | e vale il primo che c'è nel database, senza
# badare a maiuscole e accenti (Codice_localita trova anche Codice_località).
$TABELLE = [ordered]@{
  'TM_WFermate'          = @('Codice_linea', 'Identificativo', 'Direzione', 'Num_fermata', 'Codice_localita|localita', 'Km_Progressivo')
  'TM_WLocalita'         = @('Cod', 'Nome_loc', 'Nodo_Riferimento')
  'PercorsiGlobaleTeste' = @('Concessione|linea', 'IdentificativoPercorso|percorso', 'DirezionePercorso|direzione', 'locPartenza', 'locDestinazione', 'KmTratta', 'CodTarBase', 'RigaTarBase', 'ForzaturaUtente')
}

# Un nome senza accenti, per confrontarlo con quelli attesi.
function Semplice([string]$s) {
  $d = $s.Normalize([Text.NormalizationForm]::FormD)
  return -join @($d.ToCharArray() | Where-Object { [Globalization.CharUnicodeInfo]::GetUnicodeCategory($_) -ne [Globalization.UnicodeCategory]::NonSpacingMark })
}

function Pausa {
  if (-not $SenzaPausa) { [void](Read-Host "`nPremi Invio per chiudere") }
}

function Ferma([string]$messaggio) {
  Write-Host "`n$messaggio" -ForegroundColor Red
  Pausa
  exit 1
}

# Un nome fra parentesi quadre, come lo vuole SQL Server.
function Q([string]$nome) { '[' + $nome.Replace(']', ']]') + ']' }

# Un valore come va nel CSV: vuoto al posto di NULL, il punto per i decimali,
# 1/0 per vero/falso, le virgolette solo se servono.
$INVARIANTE = [Globalization.CultureInfo]::InvariantCulture
function Valore($v) {
  if ($null -eq $v -or $v -is [DBNull]) { return '' }
  if ($v -is [bool]) { if ($v) { return '1' } else { return '0' } }
  if ($v -is [decimal] -or $v -is [double] -or $v -is [single]) {
    return ([decimal]$v).ToString('0.######', $INVARIANTE)
  }
  $t = ([string]$v).Trim()
  if ($t -match '[",;\r\n]') { return '"' + $t.Replace('"', '""') + '"' }
  return $t
}

# L'errore vero, senza gli involucri che PowerShell mette attorno alle eccezioni di .NET.
function Causa([System.Exception]$e) {
  while ($e.InnerException -and -not ($e -is [System.Data.SqlClient.SqlException])) { $e = $e.InnerException }
  return $e
}

function Testo($v) {
  if ($null -eq $v -or $v -is [DBNull]) { return '' }
  return ([string]$v).Trim()
}

function Leggi([System.Data.SqlClient.SqlConnection]$conn, [string]$sql) {
  $cmd = $conn.CreateCommand()
  $cmd.CommandText = $sql
  $cmd.CommandTimeout = 300
  $tabella = New-Object System.Data.DataTable
  $lettore = $cmd.ExecuteReader()
  try { $tabella.Load($lettore) } finally { $lettore.Dispose() }
  # la virgola tiene insieme la tabella: senza, PowerShell la sfilerebbe riga per riga
  return , $tabella
}

function Scrivi([string]$percorso, [string[]]$intestazione, [System.Collections.Generic.List[string]]$righe) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $w = New-Object System.IO.StreamWriter($percorso, $false, $utf8)
  try {
    $w.WriteLine(($intestazione -join ','))
    foreach ($r in $righe) { $w.WriteLine($r) }
  } finally { $w.Dispose() }
}

Write-Host 'Polimetrica della bigliettazione per Cerbero' -ForegroundColor Cyan
Write-Host 'Lo script fa solo letture: il database non viene modificato.'
Write-Host ''

if (-not $Server) { $Server = (Read-Host 'Nome del server SQL (come in Management Studio, es. SERVER\ISTANZA)').Trim() }
if (-not $Database) { $Database = (Read-Host 'Nome del database della bigliettazione').Trim() }
if (-not $Server -or -not $Database) { Ferma 'Servono il nome del server e quello del database.' }
if ($Credenziale) { $Accesso = 'Sql' }
if (-not $Accesso) {
  $r = (Read-Host 'In Management Studio entri con l''autenticazione di Windows? (S/N)').Trim().ToUpper()
  if ($r -eq 'N') { $Accesso = 'Sql' } else { $Accesso = 'Windows' }
}
if (-not $Cartella) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  if (-not $desktop) { $desktop = (Get-Location).Path }
  $Cartella = Join-Path $desktop 'Polimetrica per Cerbero'
}

$b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
$b['Data Source'] = $Server
$b['Initial Catalog'] = $Database
$b['Application Name'] = 'Cerbero - estrazione della polimetrica'
$b['ApplicationIntent'] = 'ReadOnly'
$b['Connect Timeout'] = 20
$conn = New-Object System.Data.SqlClient.SqlConnection
if ($Accesso -eq 'Sql') {
  if (-not $Credenziale) { $Credenziale = Get-Credential -Message 'Utente e password di SQL Server' }
  if (-not $Credenziale) { Ferma 'Nessun utente: mi fermo.' }
  $b['Integrated Security'] = $false
  $parola = $Credenziale.Password.Copy()
  $parola.MakeReadOnly()
  $conn.ConnectionString = $b.ConnectionString
  $conn.Credential = New-Object System.Data.SqlClient.SqlCredential($Credenziale.UserName, $parola)
} else {
  $b['Integrated Security'] = $true
  $conn.ConnectionString = $b.ConnectionString
}

try {
  Write-Host "Mi collego a $Server, database $Database..."
  $conn.Open()
} catch {
  $e = Causa $_.Exception
  $m = $e.Message
  if ($e -is [System.Data.SqlClient.SqlException]) {
    switch ($e.Number) {
      18456 { Ferma "Accesso negato. Controlla utente e password, oppure rilancia e scegli l'altro tipo di accesso.`n($m)" }
      4060 { Ferma "Il database «$Database» non si apre con questo utente, o non si chiama così. Il nome giusto è nell'elenco Databases di Management Studio.`n($m)" }
    }
  }
  Ferma "Non riesco a collegarmi. Controlla il nome del server: è quello in cima all'elenco a sinistra in Management Studio.`n($m)"
}

try {
  # ── 1. La struttura: dove stanno le tabelle e come si chiamano davvero le colonne ──
  $nomi = ($TABELLE.Keys | ForEach-Object { "'" + $_ + "'" }) -join ','
  $struttura = Leggi $conn @"
SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE
  FROM INFORMATION_SCHEMA.COLUMNS
 WHERE TABLE_NAME IN ($nomi)
 ORDER BY TABLE_NAME, TABLE_SCHEMA, ORDINAL_POSITION
"@
  $dove = @{}      # tabella -> nome completo [schema].[tabella]
  $colonna = @{}   # tabella|colonna attesa -> nome vero della colonna
  $problemi = New-Object System.Collections.Generic.List[string]
  foreach ($t in $TABELLE.Keys) {
    $sue = @($struttura.Rows | Where-Object { $_.TABLE_NAME -eq $t })
    if (-not $sue.Count) { $problemi.Add("manca la tabella $t"); continue }
    $schemi = @($sue | ForEach-Object { $_.TABLE_SCHEMA } | Select-Object -Unique)
    $schema = if ($schemi -contains 'dbo') { 'dbo' } else { $schemi[0] }
    $dove[$t] = (Q $schema) + '.' + (Q $t)
    $colonne = @($sue | Where-Object { $_.TABLE_SCHEMA -eq $schema })
    foreach ($c in $TABELLE[$t]) {
      $nomi = @($c -split '\|')
      $vera = $null
      foreach ($n in $nomi) {
        $vera = @($colonne | Where-Object { (Semplice $_.COLUMN_NAME) -eq (Semplice $n) }) | Select-Object -First 1
        if ($vera) { break }
      }
      if ($vera) { $colonna["$t|$($nomi[0])"] = $vera.COLUMN_NAME }
      elseif ($nomi.Count -gt 1) { $problemi.Add("nella tabella $t manca la colonna $($nomi[0]) (o $(@($nomi | Select-Object -Skip 1) -join ', '))") }
      else { $problemi.Add("nella tabella $t manca la colonna $($nomi[0])") }
    }
  }
  if ($problemi.Count) {
    if (-not (Test-Path $Cartella)) { [void](New-Item -ItemType Directory -Path $Cartella) }
    $simili = Leggi $conn @"
SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE
  FROM INFORMATION_SCHEMA.COLUMNS
 WHERE TABLE_NAME LIKE '%Fermat%' OR TABLE_NAME LIKE '%Localit%' OR TABLE_NAME LIKE '%Percors%'
    OR TABLE_NAME LIKE '%Polimetr%' OR TABLE_NAME LIKE '%Tratt%' OR TABLE_NAME LIKE '%Tariff%' OR TABLE_NAME LIKE '%Nod%'
 ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
"@
    $file = Join-Path $Cartella 'struttura.txt'
    $testo = New-Object System.Collections.Generic.List[string]
    $testo.Add('Cosa non torna:')
    foreach ($p in $problemi) { $testo.Add("  - $p") }
    $testo.Add('')
    $testo.Add('Le tabelle che sembrano della polimetrica, con le loro colonne (solo i nomi, nessun dato):')
    foreach ($r in $simili.Rows) { $testo.Add("  $($r.TABLE_SCHEMA).$($r.TABLE_NAME)  $($r.COLUMN_NAME)  ($($r.DATA_TYPE))") }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllLines($file, $testo.ToArray(), $utf8)
    Ferma ("La struttura del database non è quella attesa:`n  - " + ($problemi -join "`n  - ") +
      "`n`nHo scritto i nomi delle tabelle e delle colonne in:`n  $file`nMandalo a chi segue Cerbero: contiene solo nomi, nessun dato.")
  }
  function C([string]$t, [string]$c) { Q $colonna["$t|$c"] }

  # ── 2. I punti tariffari ──
  Write-Host 'Leggo i punti tariffari...'
  $F = 'TM_WFermate'; $L = 'TM_WLocalita'
  $punti = Leggi $conn @"
SELECT f.$(C $F 'Codice_linea') AS linea, f.$(C $F 'Identificativo') AS percorso, f.$(C $F 'Direzione') AS direzione,
       f.$(C $F 'Num_fermata') AS ordine, f.$(C $F 'Codice_localita') AS codice, l.$(C $L 'Nome_loc') AS nome,
       l.$(C $L 'Nodo_Riferimento') AS nodo, f.$(C $F 'Km_Progressivo') AS km
  FROM $($dove[$F]) f
  LEFT JOIN $($dove[$L]) l ON l.$(C $L 'Cod') = f.$(C $F 'Codice_localita')
 WHERE f.$(C $F 'Km_Progressivo') IS NOT NULL
 ORDER BY 1, 2, 3, 4
"@
  $righePunti = New-Object System.Collections.Generic.List[string]
  $visti = New-Object 'System.Collections.Generic.HashSet[string]'
  $doppiPunti = 0
  foreach ($r in $punti.Rows) {
    $chiave = ((Testo $r.linea).ToUpper(), (Testo $r.percorso), (Testo $r.direzione), (Testo $r.ordine)) -join "`t"
    if (-not $visti.Add($chiave)) { $doppiPunti++; continue }
    # il nodo di riferimento uguale alla località stessa: la località è un nodo, il campo resta vuoto
    $nodo = $r.nodo
    if ((Testo $nodo) -eq (Testo $r.codice)) { $nodo = $null }
    $righePunti.Add((@((Valore $r.linea), (Valore $r.percorso), (Valore $r.direzione), (Valore $r.ordine),
          (Valore $r.codice), (Valore $r.nome), (Valore $nodo), (Valore $r.km)) -join ','))
  }

  # ── 3. La polimetrica ──
  Write-Host 'Leggo la polimetrica...'
  $P = 'PercorsiGlobaleTeste'
  $polimetrica = Leggi $conn @"
SELECT $(C $P 'Concessione') AS linea, $(C $P 'IdentificativoPercorso') AS percorso, $(C $P 'DirezionePercorso') AS direzione,
       $(C $P 'locPartenza') AS da, $(C $P 'locDestinazione') AS a, $(C $P 'KmTratta') AS km,
       $(C $P 'CodTarBase') AS tariffario, $(C $P 'RigaTarBase') AS fascia, $(C $P 'ForzaturaUtente') AS forzata
  FROM $($dove[$P])
 ORDER BY 1, 2, 3, 4, 5
"@
  $righePolimetrica = New-Object System.Collections.Generic.List[string]
  $visti = New-Object 'System.Collections.Generic.HashSet[string]'
  $doppieRighe = 0
  foreach ($r in $polimetrica.Rows) {
    $chiave = ((Testo $r.linea).ToUpper(), (Testo $r.percorso), (Testo $r.direzione), (Testo $r.da), (Testo $r.a)) -join "`t"
    if (-not $visti.Add($chiave)) { $doppieRighe++; continue }
    $righePolimetrica.Add((@((Valore $r.linea), (Valore $r.percorso), (Valore $r.direzione), (Valore $r.da), (Valore $r.a),
          (Valore $r.km), (Valore $r.tariffario), (Valore $r.fascia), (Valore $r.forzata)) -join ','))
  }
} catch {
  Ferma "Lettura non riuscita: $((Causa $_.Exception).Message)"
} finally {
  $conn.Dispose()
}

if (-not $righePunti.Count) { Ferma 'Nessun punto tariffario con i km: non scrivo niente.' }
if (-not $righePolimetrica.Count) { Ferma 'La polimetrica è vuota: non scrivo niente.' }

if (-not (Test-Path $Cartella)) { [void](New-Item -ItemType Directory -Path $Cartella) }
$filePunti = Join-Path $Cartella 'punti.csv'
$fileRighe = Join-Path $Cartella 'polimetrica.csv'
Scrivi $filePunti @('linea', 'percorso', 'direzione', 'ordine', 'codice', 'nome', 'nodo', 'km') $righePunti
Scrivi $fileRighe @('linea', 'percorso', 'direzione', 'da', 'a', 'km', 'tariffario', 'fascia', 'forzata') $righePolimetrica

$it = [Globalization.CultureInfo]::GetCultureInfo('it-IT')
Write-Host ''
Write-Host 'Fatto.' -ForegroundColor Green
Write-Host ("  punti.csv        {0} punti tariffari" -f $righePunti.Count.ToString('N0', $it))
Write-Host ("  polimetrica.csv  {0} righe" -f $righePolimetrica.Count.ToString('N0', $it))
if ($doppiPunti -eq 1) { Write-Host '  1 punto ripetuto (stessa linea, percorso, direzione e ordine): tenuto il primo' -ForegroundColor Yellow }
elseif ($doppiPunti) { Write-Host "  $doppiPunti punti ripetuti (stessa linea, percorso, direzione e ordine): tenuto il primo di ognuno" -ForegroundColor Yellow }
if ($doppieRighe -eq 1) { Write-Host '  1 riga ripetuta (stessa coppia di nodi nello stesso percorso): tenuta la prima' -ForegroundColor Yellow }
elseif ($doppieRighe) { Write-Host "  $doppieRighe righe ripetute (stessa coppia di nodi nello stesso percorso): tenuta la prima di ognuna" -ForegroundColor Yellow }
Write-Host ''
Write-Host "I file sono in: $Cartella"
Write-Host 'Ora in Cerbero: Polimetriche > apri una fotografia > «Polimetrica della bigliettazione»;'
Write-Host 'in «Punti tariffari» scegli punti.csv, in «Polimetrica» scegli polimetrica.csv, poi «Carica».'
if ($env:OS -eq 'Windows_NT' -and -not $SenzaPausa) { Invoke-Item $Cartella }
Pausa
