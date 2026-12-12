<#
.SYNOPSIS
  Il connettore della bigliettazione per Cerbero: la polimetrica si aggiorna
  da Cerbero, senza file.

.DESCRIPTION
  Gira su un computer dell'azienda che vede il database della bigliettazione
  regionale. Ogni 15 secondi chiede a Cerbero se c'è da fare qualcosa; quando
  in Cerbero qualcuno preme «Aggiorna dalla bigliettazione», legge le tre
  tabelle della polimetrica e manda a Cerbero i due file, compressi.

  Fa solo letture, e sempre le stesse due, scritte qui sotto: Cerbero non
  manda mai comandi al database. Solo rete e tariffe: nessun dato di persone.

  La prima volta: tasto destro sul file > «Esegui con PowerShell». Se in
  Cerbero non si sono scritti server e database, li chiede (quelli di SQL
  Server Management Studio); poi prova a leggere e si installa: parte da solo,
  nascosto, a ogni accesso a Windows di questo utente.

  Nessuna password resta in questo file. Se SQL Server vuole utente e
  password, la password si scrive in una finestra di Windows, oppure la scrive
  Cerbero qui sotto quando si scarica il connettore; alla prima installazione
  riuscita esce da questo file e si salva protetta da Windows (DPAPI): la può
  leggere solo questo utente, su questo computer. Lo stesso per la chiave di
  Cerbero.

  Le impostazioni e il diario stanno in
  %LOCALAPPDATA%\Cerbero\Connettore bigliettazione.

.PARAMETER Servizio
  Il servizio continuo, nascosto: lo lancia l'attività pianificata.

.PARAMETER UnaVolta
  Con -Servizio: chiede una volta sola a Cerbero, fa quello che c'è da fare ed esce.

.PARAMETER Disinstalla
  Toglie l'avvio automatico e le impostazioni salvate su questo computer.

.EXAMPLE
  .\connettore-bigliettazione.ps1 -Server SERVER\ISTANZA -Database NOME_DEL_DATABASE
#>
[CmdletBinding()]
param(
  [switch]$Servizio,
  [switch]$UnaVolta,
  [switch]$Disinstalla,
  [string]$Server,
  [string]$Database,
  [ValidateSet('Windows', 'Sql')][string]$Accesso,
  [System.Management.Automation.PSCredential]$Credenziale,
  [switch]$SenzaPausa
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$VERSIONE = '1.2'
# Li scrive Cerbero quando si scarica il connettore.
$INDIRIZZO = '__INDIRIZZO_DI_CERBERO__'
$CHIAVE = '__CHIAVE_DEL_CONNETTORE__'

# Il database della bigliettazione: li può scrivere Cerbero quando si scarica il
# connettore, o li si scrive qui con Blocco note. Vuoti, il connettore li chiede;
# senza utente entra con l'utente di Windows. La password, alla prima
# installazione riuscita, passa in un posto protetto da Windows e sparisce da qui.
$DB_SERVER = ''
$DB_NOME = ''
$DB_UTENTE = ''
$DB_PASSWORD = ''

$FORMATO_CHIAVE = '^cb_[A-Za-z0-9_-]{43}$'
$ATTIVITA = 'Cerbero - connettore della bigliettazione'
$CARTELLA = Join-Path (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Cerbero') 'Connettore bigliettazione'
$IMPOSTAZIONI = Join-Path $CARTELLA 'impostazioni.json'
$COPIA = Join-Path $CARTELLA 'connettore-bigliettazione.ps1'
$DIARIO = Join-Path $CARTELLA 'diario.txt'
$UTF8 = New-Object System.Text.UTF8Encoding($false)
$UTF8_BOM = New-Object System.Text.UTF8Encoding($true)
$SU_WINDOWS = $env:OS -eq 'Windows_NT'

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

# Le intestazioni dei due file, come le legge Cerbero.
$INTESTAZIONE_PUNTI = @('linea', 'percorso', 'direzione', 'ordine', 'codice', 'nome', 'nodo', 'km')
$INTESTAZIONE_RIGHE = @('linea', 'percorso', 'direzione', 'da', 'a', 'km', 'tariffario', 'fascia', 'forzata')

# ── Strumenti ──────────────────────────────────────────────────────────────

function Pausa {
  if (-not $SenzaPausa -and -not $Servizio) { [void](Read-Host "`nPremi Invio per chiudere") }
}

# Una riga nel diario (mai chiavi o password). Oltre 1 MB si ricomincia, tenendo il vecchio.
function Annota([string]$testo) {
  try {
    if (-not (Test-Path $CARTELLA)) { [void](New-Item -ItemType Directory -Path $CARTELLA -Force) }
    if ((Test-Path $DIARIO) -and (Get-Item $DIARIO).Length -gt 1MB) { Move-Item $DIARIO (Join-Path $CARTELLA 'diario.vecchio.txt') -Force }
    $riga = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + ($testo -replace '\s+', ' ')
    [System.IO.File]::AppendAllText($DIARIO, $riga + [Environment]::NewLine, $UTF8)
  } catch { }
}

function Ferma([string]$messaggio) {
  Annota $messaggio
  Write-Host "`n$messaggio" -ForegroundColor Red
  Pausa
  exit 1
}

# Una proprietà di un oggetto letto dal JSON, o $null se non c'è.
function Campo($oggetto, [string]$nome) {
  if ($null -eq $oggetto) { return $null }
  $p = $oggetto.PSObject.Properties[$nome]
  if ($p) { return $p.Value } else { return $null }
}

# Un testo protetto da Windows (DPAPI): solo questo utente, su questo computer, lo rilegge.
function Proteggi([System.Security.SecureString]$segreto) { ConvertFrom-SecureString $segreto }
function Proteggi-Testo([string]$testo) { Proteggi (ConvertTo-SecureString $testo -AsPlainText -Force) }
function Sproteggi([string]$protetto) { ConvertTo-SecureString $protetto }
function Testo-Di([System.Security.SecureString]$segreto) {
  (New-Object System.Net.NetworkCredential('', $segreto)).Password
}

# L'errore vero, senza gli involucri che PowerShell mette attorno alle eccezioni di .NET.
function Causa([System.Exception]$e) {
  while ($e.InnerException -and -not ($e -is [System.Data.SqlClient.SqlException]) -and -not ($e -is [System.Net.WebException])) { $e = $e.InnerException }
  return $e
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

function Testo($v) {
  if ($null -eq $v -or $v -is [DBNull]) { return '' }
  return ([string]$v).Trim()
}

# Un testo come stringa JSON.
function Json([string]$s) {
  $t = $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
  $t = [regex]::Replace($t, '[\x00-\x1F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
  return '"' + $t + '"'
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

# ── Le impostazioni ────────────────────────────────────────────────────────

function Impostazioni {
  if (-not (Test-Path $IMPOSTAZIONI)) { return $null }
  return ([System.IO.File]::ReadAllText($IMPOSTAZIONI, $UTF8) | ConvertFrom-Json)
}

function Salva-Impostazioni($valori) {
  if (-not (Test-Path $CARTELLA)) { [void](New-Item -ItemType Directory -Path $CARTELLA -Force) }
  [System.IO.File]::WriteAllText($IMPOSTAZIONI, ($valori | ConvertTo-Json), $UTF8)
}

# ── Il database della bigliettazione ───────────────────────────────────────

function Connessione($imp) {
  $b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
  $b['Data Source'] = Campo $imp 'server'
  $b['Initial Catalog'] = Campo $imp 'database'
  $b['Application Name'] = 'Cerbero - connettore della bigliettazione'
  $b['ApplicationIntent'] = 'ReadOnly'
  $b['Connect Timeout'] = 20
  $conn = New-Object System.Data.SqlClient.SqlConnection
  if ((Campo $imp 'accesso') -eq 'Sql') {
    $b['Integrated Security'] = $false
    $parola = Sproteggi (Campo $imp 'passwordProtetta')
    $parola.MakeReadOnly()
    $conn.ConnectionString = $b.ConnectionString
    $conn.Credential = New-Object System.Data.SqlClient.SqlCredential((Campo $imp 'utente'), $parola)
  } else {
    $b['Integrated Security'] = $true
    $conn.ConnectionString = $b.ConnectionString
  }
  return $conn
}

# Il motivo per cui non ci si collega, detto in modo che si capisca.
function Perche-Non-Collega($e, $imp) {
  $m = $e.Message
  if ($e -is [System.Data.SqlClient.SqlException]) {
    switch ($e.Number) {
      18456 { return "Accesso al database negato: controlla utente e password, oppure rilancia il connettore e scegli l'altro tipo di accesso. ($m)" }
      4060 { return "Il database «$(Campo $imp 'database')» non si apre con questo utente, o non si chiama così. ($m)" }
    }
  }
  return "Non riesco a collegarmi al server «$(Campo $imp 'server')». ($m)"
}

# Legge la polimetrica: i due file come testo, oppure i problemi della struttura.
function Leggi-Polimetrica([System.Data.SqlClient.SqlConnection]$conn) {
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
  if ($problemi.Count) { return [pscustomobject]@{ Problemi = $problemi } }
  function C([string]$t, [string]$c) { Q $colonna["$t|$c"] }

  # ── 2. I punti tariffari ──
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
  $filePunti = New-Object System.Text.StringBuilder
  [void]$filePunti.Append($INTESTAZIONE_PUNTI -join ',').Append("`n")
  $visti = New-Object 'System.Collections.Generic.HashSet[string]'
  $quantiPunti = 0
  foreach ($r in $punti.Rows) {
    $chiave = ((Testo $r.linea).ToUpper(), (Testo $r.percorso), (Testo $r.direzione), (Testo $r.ordine)) -join "`t"
    if (-not $visti.Add($chiave)) { continue }
    # il nodo di riferimento uguale alla località stessa: la località è un nodo, il campo resta vuoto
    $nodo = $r.nodo
    if ((Testo $nodo) -eq (Testo $r.codice)) { $nodo = $null }
    [void]$filePunti.Append((@((Valore $r.linea), (Valore $r.percorso), (Valore $r.direzione), (Valore $r.ordine),
          (Valore $r.codice), (Valore $r.nome), (Valore $nodo), (Valore $r.km)) -join ',')).Append("`n")
    $quantiPunti++
  }

  # ── 3. La polimetrica ──
  $P = 'PercorsiGlobaleTeste'
  $polimetrica = Leggi $conn @"
SELECT $(C $P 'Concessione') AS linea, $(C $P 'IdentificativoPercorso') AS percorso, $(C $P 'DirezionePercorso') AS direzione,
       $(C $P 'locPartenza') AS da, $(C $P 'locDestinazione') AS a, $(C $P 'KmTratta') AS km,
       $(C $P 'CodTarBase') AS tariffario, $(C $P 'RigaTarBase') AS fascia, $(C $P 'ForzaturaUtente') AS forzata
  FROM $($dove[$P])
 ORDER BY 1, 2, 3, 4, 5
"@
  $fileRighe = New-Object System.Text.StringBuilder
  [void]$fileRighe.Append($INTESTAZIONE_RIGHE -join ',').Append("`n")
  $visti = New-Object 'System.Collections.Generic.HashSet[string]'
  $quanteRighe = 0
  foreach ($r in $polimetrica.Rows) {
    $chiave = ((Testo $r.linea).ToUpper(), (Testo $r.percorso), (Testo $r.direzione), (Testo $r.da), (Testo $r.a)) -join "`t"
    if (-not $visti.Add($chiave)) { continue }
    [void]$fileRighe.Append((@((Valore $r.linea), (Valore $r.percorso), (Valore $r.direzione), (Valore $r.da), (Valore $r.a),
          (Valore $r.km), (Valore $r.tariffario), (Valore $r.fascia), (Valore $r.forzata)) -join ',')).Append("`n")
    $quanteRighe++
  }
  return [pscustomobject]@{ Problemi = $null; Punti = $filePunti.ToString(); Polimetrica = $fileRighe.ToString(); QuantiPunti = $quantiPunti; QuanteRighe = $quanteRighe }
}

# Le tabelle che sembrano della polimetrica, con le colonne (solo i nomi), per chi segue Cerbero.
function Scrivi-Struttura([System.Data.SqlClient.SqlConnection]$conn, $problemi) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  if (-not $desktop) { $desktop = (Get-Location).Path }
  $dir = Join-Path $desktop 'Polimetrica per Cerbero'
  if (-not (Test-Path $dir)) { [void](New-Item -ItemType Directory -Path $dir) }
  $simili = Leggi $conn @"
SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE
  FROM INFORMATION_SCHEMA.COLUMNS
 WHERE TABLE_NAME LIKE '%Fermat%' OR TABLE_NAME LIKE '%Localit%' OR TABLE_NAME LIKE '%Percors%'
    OR TABLE_NAME LIKE '%Polimetr%' OR TABLE_NAME LIKE '%Tratt%' OR TABLE_NAME LIKE '%Tariff%' OR TABLE_NAME LIKE '%Nod%'
 ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
"@
  $file = Join-Path $dir 'struttura.txt'
  $testo = New-Object System.Collections.Generic.List[string]
  $testo.Add('Cosa non torna:')
  foreach ($p in $problemi) { $testo.Add("  - $p") }
  $testo.Add('')
  $testo.Add('Le tabelle che sembrano della polimetrica, con le loro colonne (solo i nomi, nessun dato):')
  foreach ($r in $simili.Rows) { $testo.Add("  $($r.TABLE_SCHEMA).$($r.TABLE_NAME)  $($r.COLUMN_NAME)  ($($r.DATA_TYPE))") }
  [System.IO.File]::WriteAllLines($file, $testo.ToArray(), $UTF8)
  return $file
}

# ── Cerbero ────────────────────────────────────────────────────────────────

# Una richiesta a Cerbero, con la chiave. Il corpo, se c'è, parte compresso.
function Chiama([string]$metodo, [string]$percorso, [string]$corpo) {
  $req = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($script:base + $percorso)
  $req.Method = $metodo
  $req.AllowAutoRedirect = $false   # la chiave non va mai a un altro indirizzo
  $req.UserAgent = "Cerbero-connettore-bigliettazione/$VERSIONE"
  $req.Accept = 'application/json'
  $req.Headers.Add('Authorization', 'Bearer ' + $script:chiave)
  $req.Headers.Add('X-Agent-Host', [Environment]::MachineName)
  $req.Headers.Add('X-Agent-Version', $VERSIONE)
  $proxy = [System.Net.WebRequest]::GetSystemWebProxy()
  $proxy.Credentials = [System.Net.CredentialCache]::DefaultCredentials
  $req.Proxy = $proxy
  if ($corpo) {
    $req.Timeout = 600000
    $req.ReadWriteTimeout = 600000
    $ms = New-Object System.IO.MemoryStream
    $gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionMode]::Compress)
    $byte = $UTF8.GetBytes($corpo)
    $gz.Write($byte, 0, $byte.Length)
    $gz.Dispose()
    $compresso = $ms.ToArray()
    $req.ContentType = 'application/json; charset=utf-8'
    $req.Headers.Add('Content-Encoding', 'gzip')
    $req.ContentLength = $compresso.Length
    $flusso = $req.GetRequestStream()
    try { $flusso.Write($compresso, 0, $compresso.Length) } finally { $flusso.Dispose() }
  } else {
    $req.Timeout = 30000
    $req.ReadWriteTimeout = 30000
  }
  $risposta = $null
  try { $risposta = $req.GetResponse() }
  catch {
    $e = Causa $_.Exception
    if ($e -is [System.Net.WebException] -and $e.Response) { $risposta = $e.Response } else { throw }
  }
  try {
    $lettore = New-Object System.IO.StreamReader($risposta.GetResponseStream(), $UTF8)
    $testo = $lettore.ReadToEnd()
    return [pscustomobject]@{ Stato = [int]$risposta.StatusCode; Testo = $testo }
  } finally { $risposta.Dispose() }
}

# Il messaggio d'errore di una risposta di Cerbero.
function Errore-Di($r) {
  try { $m = Campo ($r.Testo | ConvertFrom-Json) 'error' } catch { $m = $null }
  if ($m) { return [string]$m }
  return "Cerbero ha risposto $($r.Stato)"
}

# Fa l'aggiornamento chiesto da Cerbero: legge e manda i due file, o l'errore.
function Lavora([string]$id, $imp) {
  Annota 'Cerbero chiede la polimetrica: leggo la bigliettazione'
  $esito = $null
  $conn = Connessione $imp
  try {
    try { $conn.Open() } catch { throw (New-Object System.Exception (Perche-Non-Collega (Causa $_.Exception) $imp)) }
    $letta = Leggi-Polimetrica $conn
    if ($letta.Problemi) {
      $esito = 'La struttura del database non è quella attesa: ' + ($letta.Problemi -join '; ') +
        '. Lancia il connettore a mano (tasto destro > Esegui con PowerShell): scrive sul Desktop l''elenco delle tabelle da mandare a chi segue Cerbero'
    } elseif (-not $letta.QuantiPunti) {
      $esito = 'Nessun punto tariffario con i km nella bigliettazione'
    } elseif (-not $letta.QuanteRighe) {
      $esito = 'La polimetrica della bigliettazione è vuota'
    }
  } catch {
    $esito = (Causa $_.Exception).Message
  } finally {
    $conn.Dispose()
  }
  if ($esito) {
    if ($esito.Length -gt 1000) { $esito = $esito.Substring(0, 1000) }
    Annota "Lettura non riuscita: $esito"
    $r = Chiama 'POST' '/risultato' ('{"id":' + (Json $id) + ',"errore":' + (Json $esito) + '}')
    if ($r.Stato -ne 200) { Annota "Cerbero non ha preso l'errore: $(Errore-Di $r)" }
    return $false
  }
  Annota "Letti $($letta.QuantiPunti) punti tariffari e $($letta.QuanteRighe) righe: li mando a Cerbero"
  $r = Chiama 'POST' '/risultato' ('{"id":' + (Json $id) + ',"punti":' + (Json $letta.Punti) + ',"polimetrica":' + (Json $letta.Polimetrica) + '}')
  if ($r.Stato -eq 200) { Annota 'Polimetrica caricata in Cerbero'; return $true }
  Annota "Cerbero non ha caricato la polimetrica: $(Errore-Di $r)"
  return $false
}

# Una domanda a Cerbero: quanti secondi aspettare prima della prossima.
$script:ultimo = ''
function Chiedi-Lavoro($imp) {
  $stato = ''
  $attesa = 15
  try {
    $r = Chiama 'GET' '/prossimo' $null
    switch ($r.Stato) {
      204 { $stato = 'in contatto con Cerbero' }
      200 {
        $stato = 'in contatto con Cerbero'
        $id = Campo ($r.Testo | ConvertFrom-Json) 'id'
        if ($id) { [void](Lavora ([string]$id) $imp); $attesa = 1 }
      }
      401 { $stato = 'la chiave non vale più: in Cerbero è stato tolto il connettore o creata una chiave nuova. Scarica di nuovo il connettore da Cerbero e lancialo'; $attesa = 300 }
      429 { $stato = 'troppe richieste: rallento'; $attesa = 60 }
      default { $stato = "Cerbero non risponde come dovrebbe: $(Errore-Di $r)"; $attesa = 60 }
    }
  } catch {
    $stato = "Cerbero non si raggiunge: $((Causa $_.Exception).Message)"
    $attesa = 30
  }
  # nel diario solo i cambi: un problema che dura una notte è una riga, non migliaia
  if ($stato -ne $script:ultimo) { Annota $stato; $script:ultimo = $stato }
  return $attesa
}

function Prepara-Cerbero($imp) {
  $indirizzo = $INDIRIZZO
  if ($indirizzo -like '__*') { $indirizzo = Campo $imp 'indirizzo' }
  if (-not $indirizzo) { Ferma 'Manca l''indirizzo di Cerbero: scarica il connettore da Cerbero (Polimetriche > Polimetrica della bigliettazione).' }
  # la chiave viaggia solo cifrata: https, tranne che verso questo stesso computer (per le prove)
  if ($indirizzo -notmatch '^https://' -and $indirizzo -notmatch '^http://(localhost|127\.0\.0\.1)(:\d+)?/?$') {
    Ferma "L'indirizzo di Cerbero deve cominciare con https:// ($indirizzo)"
  }
  $script:indirizzo = $indirizzo.TrimEnd('/')
  $script:base = $script:indirizzo + '/api/connettore-bigliettazione'
  if ($CHIAVE -match $FORMATO_CHIAVE) { $script:chiave = $CHIAVE }
  elseif (Campo $imp 'chiaveProtetta') { $script:chiave = Testo-Di (Sproteggi (Campo $imp 'chiaveProtetta')) }
  else { Ferma 'In questo file non c''è la chiave del connettore: scaricalo di nuovo da Cerbero (Polimetriche > Polimetrica della bigliettazione).' }
  [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
}

# ── Il servizio continuo, nascosto ─────────────────────────────────────────

if ($Servizio) {
  $imp = Impostazioni
  if (-not $imp) { Ferma 'Il connettore non è ancora configurato: lancialo a mano una volta (tasto destro > Esegui con PowerShell).' }
  Prepara-Cerbero $imp
  $nuovo = $false
  $unico = [System.Threading.Mutex]::new($true, 'Local\CerberoConnettoreBigliettazione', [ref]$nuovo)
  if (-not $nuovo) { Annota 'Il connettore è già acceso su questo computer: questa copia si chiude'; exit 0 }
  Annota "Connettore $VERSIONE acceso su $([Environment]::MachineName): $($script:indirizzo), database $(Campo $imp 'database') su $(Campo $imp 'server')"
  try {
    while ($true) {
      $attesa = Chiedi-Lavoro $imp
      if ($UnaVolta) { break }
      Start-Sleep -Seconds $attesa
    }
  } finally { $unico.ReleaseMutex() }
  exit 0
}

# ── Togliere il connettore da questo computer ──────────────────────────────

if ($Disinstalla) {
  if ($SU_WINDOWS -and (Get-ScheduledTask -TaskName $ATTIVITA -ErrorAction SilentlyContinue)) {
    Stop-ScheduledTask -TaskName $ATTIVITA -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $ATTIVITA -Confirm:$false
  }
  if (Test-Path $CARTELLA) { Remove-Item $CARTELLA -Recurse -Force }
  Write-Host 'Connettore tolto da questo computer.' -ForegroundColor Green
  Write-Host 'In Cerbero premi anche «Scollega», così la sua chiave smette di valere.'
  Pausa
  exit 0
}

# ── La prima volta (e ogni volta che lo si lancia a mano): configura e installa ──

Write-Host 'Connettore della bigliettazione per Cerbero' -ForegroundColor Cyan
Write-Host 'Fa solo letture: il database non viene modificato.'
Write-Host ''

$prima = Impostazioni
Prepara-Cerbero $prima

# I dati del database scritti nel file valgono più di quelli salvati: niente domande.
$tieni = $false
if ($DB_SERVER -and -not $Server) { $Server = $DB_SERVER }
if ($DB_NOME -and -not $Database) { $Database = $DB_NOME }
if ($DB_UTENTE -and -not $Credenziale) {
  if ($DB_PASSWORD) {
    $Credenziale = New-Object System.Management.Automation.PSCredential($DB_UTENTE, (ConvertTo-SecureString $DB_PASSWORD -AsPlainText -Force))
  } elseif ($prima -and (Campo $prima 'passwordProtetta') -and (Campo $prima 'utente') -eq $DB_UTENTE -and
            (Campo $prima 'server') -eq $Server -and (Campo $prima 'database') -eq $Database) {
    $tieni = $true   # stesso database e stesso utente già salvati, con la password protetta
  } else {
    $Credenziale = Get-Credential -UserName $DB_UTENTE -Message 'La password di SQL Server (resta protetta da Windows su questo computer)'
    if (-not $Credenziale) { Ferma 'Nessuna password: mi fermo.' }
  }
} elseif ($DB_SERVER -and $DB_NOME -and -not $Accesso -and -not $Credenziale) {
  $Accesso = 'Windows'
}

if ($prima -and -not $tieni -and -not $Server -and -not $Database) {
  $r = (Read-Host "Tengo il server «$(Campo $prima 'server')» e il database «$(Campo $prima 'database')»? (S/N)").Trim().ToUpper()
  $tieni = $r -ne 'N'
}
if ($tieni) {
  $imp = [ordered]@{ server = Campo $prima 'server'; database = Campo $prima 'database'; accesso = Campo $prima 'accesso'; utente = Campo $prima 'utente'; passwordProtetta = Campo $prima 'passwordProtetta' }
} else {
  if (-not $Server) { $Server = (Read-Host 'Nome del server SQL (come in Management Studio, es. SERVER\ISTANZA)').Trim() }
  if (-not $Database) { $Database = (Read-Host 'Nome del database della bigliettazione').Trim() }
  if (-not $Server -or -not $Database) { Ferma 'Servono il nome del server e quello del database.' }
  if ($Credenziale) { $Accesso = 'Sql' }
  if (-not $Accesso) {
    $r = (Read-Host 'In Management Studio entri con l''autenticazione di Windows? (S/N)').Trim().ToUpper()
    if ($r -eq 'N') { $Accesso = 'Sql' } else { $Accesso = 'Windows' }
  }
  $imp = [ordered]@{ server = $Server; database = $Database; accesso = $Accesso; utente = $null; passwordProtetta = $null }
  if ($Accesso -eq 'Sql') {
    if (-not $Credenziale) { $Credenziale = Get-Credential -Message 'Utente e password di SQL Server (la password resta protetta da Windows su questo computer)' }
    if (-not $Credenziale) { Ferma 'Nessun utente: mi fermo.' }
    $imp.utente = $Credenziale.UserName
    $imp.passwordProtetta = Proteggi $Credenziale.Password
    if (-not $SU_WINDOWS) { Write-Host 'Attenzione: fuori da Windows la password si salva senza la protezione di Windows.' -ForegroundColor Yellow }
  }
}

# Prova a leggere, prima di salvare niente.
Write-Host "Mi collego a $($imp.server), database $($imp.database)..."
$conn = Connessione ([pscustomobject]$imp)
try {
  try { $conn.Open() } catch { Ferma (Perche-Non-Collega (Causa $_.Exception) ([pscustomobject]$imp)) }
  Write-Host 'Provo a leggere la polimetrica...'
  try { $letta = Leggi-Polimetrica $conn } catch { Ferma "Lettura non riuscita: $((Causa $_.Exception).Message)" }
  if ($letta.Problemi) {
    $file = Scrivi-Struttura $conn $letta.Problemi
    Ferma ("La struttura del database non è quella attesa:`n  - " + ($letta.Problemi -join "`n  - ") +
      "`n`nHo scritto i nomi delle tabelle e delle colonne in:`n  $file`nMandalo a chi segue Cerbero: contiene solo nomi, nessun dato.")
  }
} finally { $conn.Dispose() }
$it = [Globalization.CultureInfo]::GetCultureInfo('it-IT')
Write-Host ("La lettura funziona: {0} punti tariffari e {1} righe di polimetrica." -f $letta.QuantiPunti.ToString('N0', $it), $letta.QuanteRighe.ToString('N0', $it)) -ForegroundColor Green

# Prova Cerbero: è anche il primo contatto, e se c'è già un aggiornamento chiesto lo fa.
Write-Host "Mi faccio sentire da Cerbero ($($script:indirizzo))..."
$attesa = Chiedi-Lavoro ([pscustomobject]$imp)
if ($script:ultimo -ne 'in contatto con Cerbero') { Ferma "Cerbero: $($script:ultimo)" }
Write-Host 'Cerbero mi vede.' -ForegroundColor Green

# Salva: la chiave e la password solo protette da Windows.
$imp.indirizzo = $script:indirizzo
$imp.chiaveProtetta = Proteggi-Testo $script:chiave
$imp.versione = $VERSIONE
Salva-Impostazioni $imp
Annota "Configurato a mano da $([Environment]::UserName): database $($imp.database) su $($imp.server)"

# Una copia senza chiave e senza password nella cartella del connettore: è quella che parte da sola.
$sorgente = [System.IO.File]::ReadAllText($PSCommandPath)
$pulito = $sorgente
if ($CHIAVE -match $FORMATO_CHIAVE) { $pulito = $pulito.Replace("'" + $CHIAVE + "'", "'__CHIAVE_SPOSTATA__'") }
if ($DB_PASSWORD) { $pulito = [regex]::Replace($pulito, '(?m)^\$DB_PASSWORD = .*?(?=\r?$)', { param($m) '$DB_PASSWORD = ' + "''" }) }
[System.IO.File]::WriteAllText($COPIA, $pulito, $UTF8_BOM)
if ($pulito -ne $sorgente -and (Resolve-Path $PSCommandPath).Path -ne (Resolve-Path $COPIA).Path) {
  # e la chiave e la password escono anche dal file scaricato
  try { [System.IO.File]::WriteAllText($PSCommandPath, $pulito, $UTF8_BOM) }
  catch { Write-Host "Non riesco a togliere la chiave e la password dal file scaricato: cancellalo tu ($PSCommandPath)." -ForegroundColor Yellow }
}

if ($SU_WINDOWS) {
  try {
    $chi = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    if (Get-ScheduledTask -TaskName $ATTIVITA -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $ATTIVITA -ErrorAction SilentlyContinue }
    $azione = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $COPIA + '" -Servizio')
    $quando = New-ScheduledTaskTrigger -AtLogOn -User $chi
    $regole = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    $principale = New-ScheduledTaskPrincipal -UserId $chi -LogonType Interactive -RunLevel Limited
    [void](Register-ScheduledTask -TaskName $ATTIVITA -Action $azione -Trigger $quando -Settings $regole -Principal $principale -Force)
    Start-ScheduledTask -TaskName $ATTIVITA
  } catch {
    Ferma ("Non riesco a farlo partire da solo: $((Causa $_.Exception).Message)`n" +
      "Chiedi all'informatica di creare un'attività pianificata che all'accesso lanci:`n  powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$COPIA`" -Servizio")
  }
  Write-Host ''
  Write-Host 'Fatto: il connettore gira nascosto e riparte da solo a ogni accesso a Windows.' -ForegroundColor Green
} else {
  Write-Host ''
  Write-Host "Fatto. Qui l'avvio automatico non c'è: per tenerlo acceso lancia `"$COPIA`" -Servizio" -ForegroundColor Green
}
Write-Host 'In Cerbero, Polimetriche > Polimetrica della bigliettazione, ora lo vedi collegato:'
Write-Host 'col pulsante «Aggiorna dalla bigliettazione» la polimetrica arriva da sola.'
Write-Host "Il diario del connettore è in: $DIARIO"
Pausa
