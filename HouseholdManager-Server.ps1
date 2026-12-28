# Household Manager - home PC server
# Serves the app on http://localhost:8788 and keeps the pantry list in Data\pantry.json.
# Every save also writes Backups\pantry-latest.json and a daily Backups\pantry-YYYY-MM-DD.json.
# Tailscale (https port 8443) makes it reachable from the phones.
# Written for Windows PowerShell 5.1 (no PowerShell 7-only syntax).
param([int]$Port = 8788)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir = [System.IO.Path]::GetFullPath((Join-Path $Root 'app'))
$DataDir = Join-Path $Root 'Data'
$DataFile = Join-Path $DataDir 'pantry.json'
$BackupDir = Join-Path $Root 'Backups'
$LogFile = Join-Path $Root 'server.log'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

function Write-Log([string]$m) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  try { Add-Content -Path $LogFile -Value $line } catch { }
  Write-Host $line
}

function Get-Now { return (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") }
# PowerShell 7 turns ISO date strings into DateTime when reading JSON; normalise back to ISO text
function ConvertTo-Stamp($v) {
  if ($null -eq $v) { return '' }
  if ($v -is [datetime]) { return $v.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") }
  return [string]$v
}
function New-Id { return [guid]::NewGuid().ToString('N').Substring(0, 12) }

# ---------- JSON helpers (hand-written writer so arrays never get unwrapped) ----------
function ConvertTo-JsonString([string]$s) {
  if ($null -eq $s) { return '""' }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  foreach ($ch in $s.ToCharArray()) {
    $c = [int]$ch
    if ($ch -eq '"') { [void]$sb.Append('\"') }
    elseif ($ch -eq '\') { [void]$sb.Append('\\') }
    elseif ($c -eq 8) { [void]$sb.Append('\b') }
    elseif ($c -eq 9) { [void]$sb.Append('\t') }
    elseif ($c -eq 10) { [void]$sb.Append('\n') }
    elseif ($c -eq 12) { [void]$sb.Append('\f') }
    elseif ($c -eq 13) { [void]$sb.Append('\r') }
    elseif ($c -lt 32) { [void]$sb.Append(('\u{0:x4}' -f $c)) }
    else { [void]$sb.Append($ch) }
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function ConvertTo-JsonNumber($n) {
  $d = [double]$n
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return 'null' }
  if ($d -eq [Math]::Floor($d) -and [Math]::Abs($d) -lt 1e15) { return ([long]$d).ToString([System.Globalization.CultureInfo]::InvariantCulture) }
  return $d.ToString('R', [System.Globalization.CultureInfo]::InvariantCulture)
}

function Get-Prop($obj, [string]$name) {
  if ($null -eq $obj) { return $null }
  if ($obj -is [System.Collections.IDictionary]) { if ($obj.Contains($name)) { return ,$obj[$name] } else { return $null } }
  $p = $obj.PSObject.Properties[$name]
  if ($null -eq $p) { return $null }
  return ,$p.Value
}
function Test-Prop($obj, [string]$name) {
  if ($null -eq $obj) { return $false }
  if ($obj -is [System.Collections.IDictionary]) { return $obj.Contains($name) }
  return ($null -ne $obj.PSObject.Properties[$name])
}

# ---------- item normalisation ----------
$Locations = @('Pantry', 'Freezer', 'Fridge', 'Spices', 'Other')
$Statuses = @('in_stock', 'low', 'out')

function ConvertTo-Text($v, [int]$max) {
  if ($null -eq $v) { return '' }
  $s = ([string]$v).Trim()
  if ($s.Length -gt $max) { $s = $s.Substring(0, $max) }
  return $s
}
function ConvertTo-NumberOrNull($v) {
  if ($null -eq $v) { return $null }
  if ($v -is [bool]) { return $null }
  if ($v -is [string]) {
    $t = $v.Trim()
    if ($t -eq '') { return $null }
    $d = 0.0
    if ([double]::TryParse($t, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { $v = $d } else { return $null }
  }
  try { $d = [double]$v } catch { return $null }
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return $null }
  return [Math]::Round($d, 3)
}
function ConvertTo-Quantity($v) {
  $d = ConvertTo-NumberOrNull $v
  if ($null -eq $d) { return $null }
  if ($d -lt 0) { $d = 0 }
  return $d
}
function ConvertTo-Location($v) {
  $s = ConvertTo-Text $v 40
  foreach ($l in $Locations) { if ($l -ieq $s) { return $l } }
  if ($s -ieq 'spice') { return 'Spices' }
  return 'Other'
}
function ConvertTo-Status($v) {
  $s = (ConvertTo-Text $v 20).ToLower()
  if ($Statuses -contains $s) { return $s }
  if ($s -eq 'have' -or $s -eq 'instock' -or $s -eq 'in stock') { return 'in_stock' }
  if ($s -eq 'need' -or $s -eq 'need/out' -or $s -eq 'out of stock') { return 'out' }
  return 'in_stock'
}

# Build a clean item record.
#  $src      = incoming fields
#  $existing = old record for updates (keeps id/createdAt; missing fields keep old values)
#  $keepId   = for full-list import: keep the incoming id/createdAt when given
function ConvertTo-Expiry($v) {
  # Optional expiration date: YYYY-MM-DD text, or '' when not set / not a real date
  if ($null -eq $v) { return '' }
  if ($v -is [datetime]) { return $v.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
  $s = ([string]$v).Trim()
  if ($s -eq '') { return '' }
  if ($s.Length -gt 10 -and $s -match '^(\d{4}-\d{2}-\d{2})T') { $s = $Matches[1] }
  $d = [datetime]::MinValue
  if ([datetime]::TryParseExact($s, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None, [ref]$d)) { return $d.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
  return ''
}

function New-ItemRecord($src, $existing, [bool]$keepId) {
  $now = Get-Now
  $rec = [ordered]@{}
  if ($null -ne $existing) { $rec['id'] = [string](Get-Prop $existing 'id') }
  elseif ($keepId -and (ConvertTo-Text (Get-Prop $src 'id') 64) -ne '') { $rec['id'] = ConvertTo-Text (Get-Prop $src 'id') 64 }
  else { $rec['id'] = New-Id }
  foreach ($f in @('name', 'quantity', 'unit', 'location', 'status', 'notes', 'expiresAt')) {
    if (Test-Prop $src $f) { $v = Get-Prop $src $f } elseif ($null -ne $existing) { $v = Get-Prop $existing $f } else { $v = $null }
    switch ($f) {
      'name'     { $rec['name'] = ConvertTo-Text $v 120 }
      'quantity' { $rec['quantity'] = ConvertTo-Quantity $v }
      'unit'     { $rec['unit'] = ConvertTo-Text $v 30 }
      'location' { $rec['location'] = ConvertTo-Location $v }
      'status'   { $rec['status'] = ConvertTo-Status $v }
      'notes'    { $rec['notes'] = ConvertTo-Text $v 500 }
      'expiresAt' { $rec['expiresAt'] = ConvertTo-Expiry $v }
    }
  }
  $created = $null
  if ($null -ne $existing) { $created = Get-Prop $existing 'createdAt' }
  elseif ($keepId) { $created = Get-Prop $src 'createdAt' }
  if ($created) { $rec['createdAt'] = ConvertTo-Stamp $created } else { $rec['createdAt'] = $now }
  $rec['updatedAt'] = $now
  return $rec
}

function Copy-ItemRecord($it) {
  $rec = [ordered]@{}
  foreach ($f in @('id', 'name', 'quantity', 'unit', 'location', 'status', 'notes', 'expiresAt', 'createdAt', 'updatedAt')) { $rec[$f] = Get-Prop $it $f }
  $rec['quantity'] = ConvertTo-Quantity $rec['quantity']
  $rec['expiresAt'] = ConvertTo-Expiry $rec['expiresAt']
  foreach ($f in @('id', 'name', 'unit', 'location', 'status', 'notes', 'createdAt', 'updatedAt')) { if ($null -eq $rec[$f]) { $rec[$f] = '' } elseif ($f -eq 'createdAt' -or $f -eq 'updatedAt') { $rec[$f] = ConvertTo-Stamp $rec[$f] } else { $rec[$f] = [string]$rec[$f] } }
  return $rec
}

function ConvertTo-ItemJson($it) {
  $q = Get-Prop $it 'quantity'
  if ($null -eq $q) { $qs = 'null' } else { $qs = ConvertTo-JsonNumber $q }
  $parts = @(
    ('"id":' + (ConvertTo-JsonString ([string](Get-Prop $it 'id')))),
    ('"name":' + (ConvertTo-JsonString ([string](Get-Prop $it 'name')))),
    ('"quantity":' + $qs),
    ('"unit":' + (ConvertTo-JsonString ([string](Get-Prop $it 'unit')))),
    ('"location":' + (ConvertTo-JsonString ([string](Get-Prop $it 'location')))),
    ('"status":' + (ConvertTo-JsonString ([string](Get-Prop $it 'status')))),
    ('"notes":' + (ConvertTo-JsonString ([string](Get-Prop $it 'notes')))),
    ('"expiresAt":' + (ConvertTo-JsonString (ConvertTo-Expiry (Get-Prop $it 'expiresAt')))),
    ('"createdAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $it 'createdAt')))),
    ('"updatedAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $it 'updatedAt'))))
  )
  return '{' + ($parts -join ',') + '}'
}

function ConvertTo-ItemsJsonArray($items) {
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($it in @($items)) { if ($null -ne $it) { $list.Add((ConvertTo-ItemJson $it)) } }
  return '[' + ($list -join ',') + ']'
}

function ConvertTo-StringArrayJson($arr) {
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($x in $arr) { if ($null -ne $x) { $list.Add((ConvertTo-JsonString ([string]$x))) } }
  return '[' + ($list -join ',') + ']'
}

function ConvertTo-SettingsJson($settings) {
  $m = Get-Prop $settings 'members'
  if ($null -eq $m) { $m = @() }
  $cm = Get-Prop $settings 'cheerMessages'
  if ($null -eq $cm) { $cm = New-DefaultCheerMap }
  return '{"units":' + (ConvertTo-StringArrayJson (Get-Prop $settings 'units')) + ',"sizeUnits":' + (ConvertTo-StringArrayJson (Get-Prop $settings 'sizeUnits')) + ',"members":' + (ConvertTo-StringArrayJson $m) + ',"cheerMessages":' + (ConvertTo-CheerMapJson $cm) + '}'
}

# Clean a list of unit names: trimmed, max 30 chars, no duplicates (case-insensitive), max 100 entries
function ConvertTo-UnitList($v) {
  $list = New-Object System.Collections.Generic.List[string]
  if ($null -ne $v) {
    foreach ($x in $v) {
      if ($null -eq $x -or $x -is [System.Array]) { continue }
      $t = ConvertTo-Text $x 30
      if ($t -eq '' -or $t -eq '__custom__') { continue }
      $dup = $false
      foreach ($e in $list) { if ($e -ieq $t) { $dup = $true; break } }
      if (-not $dup -and $list.Count -lt 100) { $list.Add($t) }
    }
  }
  return ,$list
}

function ConvertTo-Bool($v) {
  if ($v -is [bool]) { return $v }
  if ($null -eq $v) { return $false }
  $t = ([string]$v).Trim().ToLower()
  return ($t -eq 'true' -or $t -eq '1' -or $t -eq 'yes')
}

function New-ShoppingRecord($src, $existing, [bool]$keepId) {
  $now = Get-Now
  $rec = [ordered]@{}
  if ($null -ne $existing) { $rec['id'] = [string](Get-Prop $existing 'id') }
  elseif ($keepId -and (ConvertTo-Text (Get-Prop $src 'id') 64) -ne '') { $rec['id'] = ConvertTo-Text (Get-Prop $src 'id') 64 }
  else { $rec['id'] = New-Id }
  foreach ($f in @('name', 'qty', 'notes', 'pantryItemId', 'checked')) {
    if (Test-Prop $src $f) { $v = Get-Prop $src $f } elseif ($null -ne $existing) { $v = Get-Prop $existing $f } else { $v = $null }
    switch ($f) {
      'name'         { $rec['name'] = ConvertTo-Text $v 120 }
      'qty'          { if ($v -is [double] -or $v -is [int] -or $v -is [long] -or $v -is [decimal]) { $rec['qty'] = ConvertTo-JsonNumber $v } else { $rec['qty'] = ConvertTo-Text $v 60 } }
      'notes'        { $rec['notes'] = ConvertTo-Text $v 500 }
      'pantryItemId' { $rec['pantryItemId'] = ConvertTo-Text $v 64 }
      'checked'      { $rec['checked'] = ConvertTo-Bool $v }
    }
  }
  $created = $null
  if ($null -ne $existing) { $created = Get-Prop $existing 'createdAt' } elseif ($keepId) { $created = Get-Prop $src 'createdAt' }
  if ($created) { $rec['createdAt'] = ConvertTo-Stamp $created } else { $rec['createdAt'] = $now }
  $rec['updatedAt'] = $now
  return $rec
}

function Copy-ShoppingRecord($it) {
  $rec = New-ShoppingRecord $it $null $true
  $u = Get-Prop $it 'updatedAt'
  if ($u) { $rec['updatedAt'] = ConvertTo-Stamp $u }
  return $rec
}

function ConvertTo-ShoppingJson($it) {
  $parts = @(
    ('"id":' + (ConvertTo-JsonString ([string](Get-Prop $it 'id')))),
    ('"name":' + (ConvertTo-JsonString ([string](Get-Prop $it 'name')))),
    ('"qty":' + (ConvertTo-JsonString ([string](Get-Prop $it 'qty')))),
    ('"notes":' + (ConvertTo-JsonString ([string](Get-Prop $it 'notes')))),
    ('"pantryItemId":' + (ConvertTo-JsonString ([string](Get-Prop $it 'pantryItemId')))),
    ('"checked":' + $(if (ConvertTo-Bool (Get-Prop $it 'checked')) { 'true' } else { 'false' })),
    ('"createdAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $it 'createdAt')))),
    ('"updatedAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $it 'updatedAt'))))
  )
  return '{' + ($parts -join ',') + '}'
}

function ConvertTo-ShoppingArrayJson($list) {
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($it in $list) { if ($null -ne $it) { $out.Add((ConvertTo-ShoppingJson $it)) } }
  return '[' + ($out -join ',') + ']'
}

function Get-ShoppingList($state) {
  $list = New-Object System.Collections.Generic.List[object]
  $raw = Get-Prop $state 'shoppingList'
  if ($null -ne $raw) { foreach ($x in $raw) { if ($null -ne $x) { $list.Add((Copy-ShoppingRecord $x)) } } }
  return ,$list
}

function ConvertTo-DateOnly($v) {
  # YYYY-MM-DD text or ''
  if ($null -eq $v) { return '' }
  if ($v -is [datetime]) { return $v.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
  $t = ([string]$v).Trim()
  if ($t -eq '') { return '' }
  if ($t.Length -gt 10) { $t = $t.Substring(0, 10) }
  $d = [datetime]::MinValue
  if ([datetime]::TryParseExact($t, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None, [ref]$d)) { return $d.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
  return ''
}
function Get-Today { return (Get-Date).ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
function Get-NextDue([string]$from, [string]$freq) {
  $d = [datetime]::ParseExact($from, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)
  switch ($freq) {
    'daily'    { $d = $d.AddDays(1) }
    'every2'   { $d = $d.AddDays(2) }
    'every3'   { $d = $d.AddDays(3) }
    'weekly'   { $d = $d.AddDays(7) }
    'biweekly' { $d = $d.AddDays(14) }
    'monthly'  { $d = $d.AddMonths(1) }
    default    { return '' }
  }
  return $d.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)
}
$Frequencies = @('once', 'daily', 'every2', 'every3', 'weekly', 'biweekly', 'monthly')
function ConvertTo-Frequency($v) {
  $t = (ConvertTo-Text $v 20).ToLower()
  if ($Frequencies -contains $t) { return $t }
  if ($t -eq 'one-time' -or $t -eq 'onetime') { return 'once' }
  return 'once'
}

function New-ChoreRecord($src, $existing, [bool]$keepId) {
  $now = Get-Now
  $rec = [ordered]@{}
  if ($null -ne $existing) { $rec['id'] = [string](Get-Prop $existing 'id') }
  elseif ($keepId -and (ConvertTo-Text (Get-Prop $src 'id') 64) -ne '') { $rec['id'] = ConvertTo-Text (Get-Prop $src 'id') 64 }
  else { $rec['id'] = New-Id }
  foreach ($f in @('name', 'room', 'category', 'frequency', 'assignedTo', 'notes', 'completed', 'lastDoneAt', 'nextDueAt', 'prevLastDoneAt', 'prevNextDueAt', 'prevCompleted', 'points', 'awardedTo', 'awardedPoints', 'awardedXp', 'estimatedMinutes')) {
    if (Test-Prop $src $f) { $v = Get-Prop $src $f } elseif ($null -ne $existing) { $v = Get-Prop $existing $f } else { $v = $null }
    switch ($f) {
      'name'          { $rec['name'] = ConvertTo-Text $v 120 }
      'room'          { $rec['room'] = ConvertTo-Text $v 40 }
      'category'      { $rec['category'] = ConvertTo-Text $v 40 }
      'frequency'     { $rec['frequency'] = ConvertTo-Frequency $v }
      'assignedTo'    { $a = ConvertTo-Text $v 40; if ($a -ieq 'anyone') { $a = '' }; $rec['assignedTo'] = $a }
      'notes'         { $rec['notes'] = ConvertTo-Text $v 500 }
      'completed'     { $rec['completed'] = ConvertTo-Bool $v }
      'prevCompleted' { $rec['prevCompleted'] = ConvertTo-Bool $v }
      'points'        { $rec['points'] = ConvertTo-Points $v 10 }
      'awardedTo'     { $rec['awardedTo'] = ConvertTo-Text $v 40 }
      'awardedPoints' { $rec['awardedPoints'] = ConvertTo-Points $v 0 }
      'awardedXp'     { $rec['awardedXp'] = ConvertTo-Points $v 0 }
      'estimatedMinutes' { $rec['estimatedMinutes'] = ConvertTo-Points $v 0 }
      default         { $rec[$f] = ConvertTo-DateOnly $v }
    }
  }
  if ($rec['room'] -eq '') { $rec['room'] = 'Whole House' }
  # v8: estimated time drives base points/XP (1 per minute)
  $em = 0
  if (Test-Prop $src 'estimatedMinutes') { $em = ConvertTo-Points (Get-Prop $src 'estimatedMinutes') 0 }
  elseif ($null -ne $existing -and (ConvertTo-Points (Get-Prop $existing 'estimatedMinutes') 0) -gt 0) { $em = ConvertTo-Points (Get-Prop $existing 'estimatedMinutes') 0 }
  elseif ($null -ne $existing -or $keepId) {
    # older chore without estimatedMinutes: migrate from its points
    $op = $null
    if ($null -ne $existing) { $op = Get-Prop $existing 'points' } else { $op = Get-Prop $src 'points' }
    $opn = ConvertTo-Points $op 10
    if ($opn -gt 0) { $em = $opn } else { $em = 10 }
  }
  elseif (Test-Prop $src 'points') { $em = ConvertTo-Points (Get-Prop $src 'points') 15 }
  if ($em -le 0) { $em = 15 }
  if ($em -gt 1440) { $em = 1440 }
  $rec['estimatedMinutes'] = $em
  $rec['points'] = $em
  if ($rec['frequency'] -eq 'once') { $rec['nextDueAt'] = '' }
  elseif ($null -eq $existing -and $rec['nextDueAt'] -eq '') { $rec['nextDueAt'] = Get-Today }
  if (-not (Test-Prop $rec 'hasPrev')) { }
  if ($null -ne $existing -and -not (Test-Prop $src 'hasPrev') -and $null -eq (Get-Prop $existing 'hasPrev')) { }
  $hp = $null
  if (Test-Prop $src 'hasPrev') { $hp = Get-Prop $src 'hasPrev' } elseif ($null -ne $existing) { $hp = Get-Prop $existing 'hasPrev' }
  $rec['hasPrev'] = ConvertTo-Bool $hp
  $created = $null
  if ($null -ne $existing) { $created = Get-Prop $existing 'createdAt' } elseif ($keepId) { $created = Get-Prop $src 'createdAt' }
  if ($created) { $rec['createdAt'] = ConvertTo-Stamp $created } else { $rec['createdAt'] = $now }
  # v9: per-chore streak (missing in older files -> empty)
  $csSrc = $null
  if (Test-Prop $src 'choreStreak') { $csSrc = Get-Prop $src 'choreStreak' } elseif ($null -ne $existing) { $csSrc = Get-Prop $existing 'choreStreak' }
  $rec['choreStreak'] = New-ChoreStreak $csSrc
  $psSrc = $null
  if (Test-Prop $src 'prevChoreStreak') { $psSrc = Get-Prop $src 'prevChoreStreak' } elseif ($null -ne $existing) { $psSrc = Get-Prop $existing 'prevChoreStreak' }
  $rec['prevChoreStreak'] = New-ChoreStreak $psSrc
  $hps = $null
  if (Test-Prop $src 'hasPrevChoreStreak') { $hps = Get-Prop $src 'hasPrevChoreStreak' } elseif ($null -ne $existing) { $hps = Get-Prop $existing 'hasPrevChoreStreak' }
  $rec['hasPrevChoreStreak'] = ConvertTo-Bool $hps
  $rec['updatedAt'] = $now
  return $rec
}
function Copy-ChoreRecord($it) {
  $rec = New-ChoreRecord $it $null $true
  $u = Get-Prop $it 'updatedAt'
  if ($u) { $rec['updatedAt'] = ConvertTo-Stamp $u }
  return $rec
}
function ConvertTo-ChoreJson($c) {
  $parts = @(
    ('"id":' + (ConvertTo-JsonString ([string](Get-Prop $c 'id')))),
    ('"name":' + (ConvertTo-JsonString ([string](Get-Prop $c 'name')))),
    ('"room":' + (ConvertTo-JsonString ([string](Get-Prop $c 'room')))),
    ('"category":' + (ConvertTo-JsonString ([string](Get-Prop $c 'category')))),
    ('"frequency":' + (ConvertTo-JsonString ([string](Get-Prop $c 'frequency')))),
    ('"assignedTo":' + (ConvertTo-JsonString ([string](Get-Prop $c 'assignedTo')))),
    ('"points":' + [string](ConvertTo-Points (Get-Prop $c 'points') 10)),
    ('"estimatedMinutes":' + [string](ConvertTo-Points (Get-Prop $c 'estimatedMinutes') (ConvertTo-Points (Get-Prop $c 'points') 10))),
    ('"awardedTo":' + (ConvertTo-JsonString ([string](Get-Prop $c 'awardedTo')))),
    ('"awardedPoints":' + [string](ConvertTo-Points (Get-Prop $c 'awardedPoints') 0)),
    ('"awardedXp":' + [string](ConvertTo-Points (Get-Prop $c 'awardedXp') 0)),
    ('"notes":' + (ConvertTo-JsonString ([string](Get-Prop $c 'notes')))),
    ('"completed":' + $(if (ConvertTo-Bool (Get-Prop $c 'completed')) { 'true' } else { 'false' })),
    ('"lastDoneAt":' + (ConvertTo-JsonString (ConvertTo-DateOnly (Get-Prop $c 'lastDoneAt')))),
    ('"nextDueAt":' + (ConvertTo-JsonString (ConvertTo-DateOnly (Get-Prop $c 'nextDueAt')))),
    ('"hasPrev":' + $(if (ConvertTo-Bool (Get-Prop $c 'hasPrev')) { 'true' } else { 'false' })),
    ('"prevLastDoneAt":' + (ConvertTo-JsonString (ConvertTo-DateOnly (Get-Prop $c 'prevLastDoneAt')))),
    ('"prevNextDueAt":' + (ConvertTo-JsonString (ConvertTo-DateOnly (Get-Prop $c 'prevNextDueAt')))),
    ('"prevCompleted":' + $(if (ConvertTo-Bool (Get-Prop $c 'prevCompleted')) { 'true' } else { 'false' })),
    ('"choreStreak":' + (ConvertTo-ChoreStreakJson (Get-Prop $c 'choreStreak'))),
    ('"prevChoreStreak":' + (ConvertTo-ChoreStreakJson (Get-Prop $c 'prevChoreStreak'))),
    ('"hasPrevChoreStreak":' + $(if (ConvertTo-Bool (Get-Prop $c 'hasPrevChoreStreak')) { 'true' } else { 'false' })),
    ('"createdAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $c 'createdAt')))),
    ('"updatedAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $c 'updatedAt'))))
  )
  return '{' + ($parts -join ',') + '}'
}
function ConvertTo-ChoresArrayJson($list) {
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($c in $list) { if ($null -ne $c) { $out.Add((ConvertTo-ChoreJson $c)) } }
  return '[' + ($out -join ',') + ']'
}
function Get-ChoresList($state) {
  $list = New-Object System.Collections.Generic.List[object]
  $raw = Get-Prop $state 'chores'
  if ($null -ne $raw) { foreach ($x in $raw) { if ($null -ne $x) { $list.Add((Copy-ChoreRecord $x)) } } }
  return ,$list
}

function ConvertTo-Money($v) {
  $d = ConvertTo-NumberOrNull $v
  if ($null -eq $d) { return 0 }
  if ($d -lt 0) { $d = 0 }
  return [Math]::Round([double]$d, 2)
}
function ConvertTo-Choice($v, $allowed, [string]$fallback) {
  $t = ConvertTo-Text $v 30
  foreach ($a in $allowed) { if ($a -ieq $t) { return $a } }
  return $fallback
}
function New-ProjectRecord($src, $existing, [bool]$keepId) {
  $now = Get-Now
  $rec = [ordered]@{}
  if ($null -ne $existing) { $rec['id'] = [string](Get-Prop $existing 'id') }
  elseif ($keepId -and (ConvertTo-Text (Get-Prop $src 'id') 64) -ne '') { $rec['id'] = ConvertTo-Text (Get-Prop $src 'id') 64 }
  else { $rec['id'] = New-Id }
  foreach ($f in @('name', 'room', 'assignedTo', 'status', 'priority', 'estimatedCost', 'savedAmount', 'targetDate', 'notes')) {
    if (Test-Prop $src $f) { $v = Get-Prop $src $f } elseif ($null -ne $existing) { $v = Get-Prop $existing $f } else { $v = $null }
    switch ($f) {
      'name'          { $rec['name'] = ConvertTo-Text $v 120 }
      'room'          { $rec['room'] = ConvertTo-Text $v 40 }
      'assignedTo'    { $a = ConvertTo-Text $v 40; if ($a -ieq 'anyone') { $a = '' }; $rec['assignedTo'] = $a }
      'status'        { $rec['status'] = ConvertTo-Choice $v @('Planned', 'Saving Up', 'In Progress', 'Done') 'Planned' }
      'priority'      { $rec['priority'] = ConvertTo-Choice $v @('Low', 'Medium', 'High') 'Medium' }
      'estimatedCost' { $rec['estimatedCost'] = ConvertTo-Money $v }
      'savedAmount'   { $rec['savedAmount'] = ConvertTo-Money $v }
      'targetDate'    { $rec['targetDate'] = ConvertTo-DateOnly $v }
      'notes'         { $rec['notes'] = ConvertTo-Text $v 2000 }
    }
  }
  if ($rec['room'] -eq '') { $rec['room'] = 'Whole House' }
  $created = $null
  if ($null -ne $existing) { $created = Get-Prop $existing 'createdAt' } elseif ($keepId) { $created = Get-Prop $src 'createdAt' }
  if ($created) { $rec['createdAt'] = ConvertTo-Stamp $created } else { $rec['createdAt'] = $now }
  $rec['updatedAt'] = $now
  return $rec
}
function Copy-ProjectRecord($it) {
  $rec = New-ProjectRecord $it $null $true
  $u = Get-Prop $it 'updatedAt'
  if ($u) { $rec['updatedAt'] = ConvertTo-Stamp $u }
  return $rec
}
function ConvertTo-ProjectJson($c) {
  $parts = @(
    ('"id":' + (ConvertTo-JsonString ([string](Get-Prop $c 'id')))),
    ('"name":' + (ConvertTo-JsonString ([string](Get-Prop $c 'name')))),
    ('"room":' + (ConvertTo-JsonString ([string](Get-Prop $c 'room')))),
    ('"assignedTo":' + (ConvertTo-JsonString ([string](Get-Prop $c 'assignedTo')))),
    ('"status":' + (ConvertTo-JsonString ([string](Get-Prop $c 'status')))),
    ('"priority":' + (ConvertTo-JsonString ([string](Get-Prop $c 'priority')))),
    ('"estimatedCost":' + (ConvertTo-JsonNumber (ConvertTo-Money (Get-Prop $c 'estimatedCost')))),
    ('"savedAmount":' + (ConvertTo-JsonNumber (ConvertTo-Money (Get-Prop $c 'savedAmount')))),
    ('"targetDate":' + (ConvertTo-JsonString (ConvertTo-DateOnly (Get-Prop $c 'targetDate')))),
    ('"notes":' + (ConvertTo-JsonString ([string](Get-Prop $c 'notes')))),
    ('"createdAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $c 'createdAt')))),
    ('"updatedAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $c 'updatedAt'))))
  )
  return '{' + ($parts -join ',') + '}'
}
function ConvertTo-ProjectsArrayJson($list) {
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($c in $list) { if ($null -ne $c) { $out.Add((ConvertTo-ProjectJson $c)) } }
  return '[' + ($out -join ',') + ']'
}
function Get-ProjectsList($state) {
  $list = New-Object System.Collections.Generic.List[object]
  $raw = Get-Prop $state 'projects'
  if ($null -ne $raw) { foreach ($x in $raw) { if ($null -ne $x) { $list.Add((Copy-ProjectRecord $x)) } } }
  return ,$list
}

function ConvertTo-PantryJson($state) {
  $j = '{"updatedAt":' + (ConvertTo-JsonString ([string](Get-Prop $state 'updatedAt'))) + ',"items":' + (ConvertTo-ItemsJsonArray (Get-Prop $state 'items'))
  $settings = Get-Prop $state 'settings'
  if ($null -ne $settings) { $j += ',"settings":' + (ConvertTo-SettingsJson $settings) }
  $j += ',"shoppingList":' + (ConvertTo-ShoppingArrayJson (Get-Prop $state 'shoppingList'))
  $j += ',"chores":' + (ConvertTo-ChoresArrayJson (Get-Prop $state 'chores'))
  $j += ',"projects":' + (ConvertTo-ProjectsArrayJson (Get-Prop $state 'projects'))
  $j += ',"recipes":' + (ConvertTo-RecipesArrayJson (Get-Prop $state 'recipes'))
  $j += ',' + (ConvertTo-RewardsStateJson $state)
  return $j + '}'
}

# ---------- v7: points, rewards, completion messages ----------
function ConvertTo-Points($v, [int]$default) {
  if ($null -eq $v -or $v -is [System.Array]) { return $default }
  $d = 0.0
  $t = ([string]$v).Trim()
  if ($t -eq '') { return $default }
  if (-not [double]::TryParse($t, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { return $default }
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return $default }
  $n = [int][Math]::Round($d)
  if ($n -lt 0) { $n = 0 }
  if ($n -gt 1000000) { $n = 1000000 }
  return $n
}
function Get-DictEntries($obj) {
  $out = New-Object System.Collections.Generic.List[object]
  if ($null -eq $obj -or $obj -is [System.Array] -or $obj -is [string]) { return ,$out }
  if ($obj -is [System.Collections.IDictionary]) { foreach ($k in @($obj.Keys)) { $out.Add(@([string]$k, $obj[$k])) } }
  else { foreach ($pp in $obj.PSObject.Properties) { $out.Add(@([string]$pp.Name, $pp.Value)) } }
  return ,$out
}
function Get-MemberPoints($state) {
  $mp = [ordered]@{}
  foreach ($e in (Get-DictEntries (Get-Prop $state 'memberPoints'))) {
    $k = ConvertTo-Text $e[0] 40
    if ($k -ne '' -and -not $mp.Contains($k)) { $mp[$k] = ConvertTo-Points $e[1] 0 }
  }
  return $mp
}
function ConvertTo-MemberPointsJson($mp) {
  $parts = New-Object System.Collections.Generic.List[string]
  if ($null -ne $mp) { foreach ($k in @($mp.Keys)) { $parts.Add((ConvertTo-JsonString ([string]$k)) + ':' + [string][int]$mp[$k]) } }
  return '{' + ($parts -join ',') + '}'
}
# Adds delta (may be negative) to a member's balance, matched case-insensitively; never below 0. Returns the new balance.
function Add-MemberPoints($state, [string]$member, [int]$delta) {
  $mp = Get-MemberPoints $state
  $key = $null
  foreach ($k in @($mp.Keys)) { if ($k -ieq $member) { $key = $k; break } }
  if ($null -eq $key) { $key = $member; $mp[$key] = 0 }
  $n = [int]$mp[$key] + $delta
  if ($n -lt 0) { $n = 0 }
  $mp[$key] = $n
  $state['memberPoints'] = $mp
  return $n
}
function Get-MemberBalance($state, [string]$member) {
  $mp = Get-MemberPoints $state
  foreach ($k in @($mp.Keys)) { if ($k -ieq $member) { return [int]$mp[$k] } }
  return 0
}
function New-RewardRecord($src, $existing) {
  $rec = [ordered]@{}
  if ($null -ne $existing) { $rec['id'] = [string](Get-Prop $existing 'id') }
  elseif ((ConvertTo-Text (Get-Prop $src 'id') 64) -ne '') { $rec['id'] = ConvertTo-Text (Get-Prop $src 'id') 64 }
  else { $rec['id'] = New-Id }
  foreach ($f in @('name', 'cost', 'note')) {
    if (Test-Prop $src $f) { $v = Get-Prop $src $f } elseif ($null -ne $existing) { $v = Get-Prop $existing $f } else { $v = $null }
    if ($f -eq 'name') { $rec['name'] = ConvertTo-Text $v 120 }
    elseif ($f -eq 'cost') { $rec['cost'] = ConvertTo-Points $v 0 }
    else { $rec['note'] = ConvertTo-Text $v 300 }
  }
  $c = $null
  if ($null -ne $existing) { $c = Get-Prop $existing 'createdAt' } else { $c = Get-Prop $src 'createdAt' }
  if ($c) { $rec['createdAt'] = ConvertTo-Stamp $c } else { $rec['createdAt'] = Get-Now }
  return $rec
}
function ConvertTo-RewardJson($r) {
  return '{"id":' + (ConvertTo-JsonString ([string](Get-Prop $r 'id'))) + ',"name":' + (ConvertTo-JsonString ([string](Get-Prop $r 'name'))) + ',"cost":' + [string](ConvertTo-Points (Get-Prop $r 'cost') 0) + ',"note":' + (ConvertTo-JsonString ([string](Get-Prop $r 'note'))) + ',"createdAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $r 'createdAt'))) + '}'
}
function Get-RewardsList($state) {
  $list = New-Object System.Collections.Generic.List[object]
  $raw = Get-Prop $state 'rewards'
  if ($null -ne $raw) { foreach ($x in $raw) { if ($null -ne $x) { $r = New-RewardRecord $x $null; if ($r['name'] -ne '') { $list.Add($r) } } } }
  return ,$list
}
function ConvertTo-RewardsArrayJson($list) {
  $out = New-Object System.Collections.Generic.List[string]
  if ($null -ne $list) { foreach ($r in $list) { if ($null -ne $r) { $out.Add((ConvertTo-RewardJson $r)) } } }
  return '[' + ($out -join ',') + ']'
}
function New-RedemptionRecord($src) {
  $rec = [ordered]@{}
  $id = ConvertTo-Text (Get-Prop $src 'id') 64
  if ($id -eq '') { $id = New-Id }
  $rec['id'] = $id
  $rec['rewardName'] = ConvertTo-Text (Get-Prop $src 'rewardName') 120
  $rec['member'] = ConvertTo-Text (Get-Prop $src 'member') 40
  $rec['cost'] = ConvertTo-Points (Get-Prop $src 'cost') 0
  $rec['redeemedAt'] = ConvertTo-Stamp (Get-Prop $src 'redeemedAt')
  return $rec
}
function Get-RewardHistory($state) {
  $list = New-Object System.Collections.Generic.List[object]
  $raw = Get-Prop $state 'rewardHistory'
  if ($null -ne $raw) { foreach ($x in $raw) { if ($null -ne $x) { $list.Add((New-RedemptionRecord $x)) } } }
  return ,$list
}
function ConvertTo-HistoryArrayJson($list) {
  $out = New-Object System.Collections.Generic.List[string]
  if ($null -ne $list) {
    foreach ($h in $list) {
      if ($null -eq $h) { continue }
      $out.Add('{"id":' + (ConvertTo-JsonString ([string](Get-Prop $h 'id'))) + ',"rewardName":' + (ConvertTo-JsonString ([string](Get-Prop $h 'rewardName'))) + ',"member":' + (ConvertTo-JsonString ([string](Get-Prop $h 'member'))) + ',"cost":' + [string](ConvertTo-Points (Get-Prop $h 'cost') 0) + ',"redeemedAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $h 'redeemedAt'))) + '}')
    }
  }
  return '[' + ($out -join ',') + ']'
}
function ConvertTo-CheerMap($v) {
  $map = [ordered]@{}
  foreach ($e in (Get-DictEntries $v)) {
    $k = ConvertTo-Text $e[0] 40
    if ($k -eq '' -or $map.Contains($k)) { continue }
    $msgs = New-Object System.Collections.Generic.List[string]
    $val = $e[1]
    if ($null -ne $val) {
      if ($val -isnot [System.Array]) { $val = @($val) }
      foreach ($m in $val) {
        if ($null -eq $m -or $m -is [System.Array]) { continue }
        $t = ConvertTo-Text $m 200
        if ($t -ne '' -and $msgs.Count -lt 50) { $msgs.Add($t) }
      }
    }
    $map[$k] = $msgs.ToArray()
  }
  return $map
}
function New-DefaultCheerMap {
  $m = [ordered]@{}
  return $m
}
function ConvertTo-CheerMapJson($map) {
  $parts = New-Object System.Collections.Generic.List[string]
  if ($null -ne $map) { foreach ($k in @($map.Keys)) { $parts.Add((ConvertTo-JsonString ([string]$k)) + ':' + (ConvertTo-StringArrayJson $map[$k])) } }
  return '{' + ($parts -join ',') + '}'
}
function ConvertTo-RewardsStateJson($st) {
  return '"memberPoints":' + (ConvertTo-MemberPointsJson (Get-MemberPoints $st)) + ',' + (ConvertTo-XpStateJson $st) + ',"rewards":' + (ConvertTo-RewardsArrayJson (Get-RewardsList $st)) + ',"rewardHistory":' + (ConvertTo-HistoryArrayJson (Get-RewardHistory $st))
}

# ---------- v8: XP, levels, streaks ----------
function Get-LevelFromXp([int]$xp) {
  $L = 1
  while ($L -lt 1000) {
    $n = $L + 1
    if ($xp -ge (50 * ($n - 1) * $n)) { $L = $n } else { break }
  }
  return $L
}
function Get-LevelStartXp([int]$L) { if ($L -le 1) { return 0 }; return 50 * ($L - 1) * $L }
function Get-LevelTitle([int]$L) {
  switch ($L) {
    1 { return 'Rookie' } 2 { return 'Helper' } 3 { return 'Steady Hand' } 4 { return 'House Pro' }
    5 { return 'Chore Champ' } 6 { return 'Home Hero' } 7 { return 'House Legend' } 8 { return 'Master' }
    default { return 'Grandmaster' }
  }
}
function Get-PointsMultiplier([int]$level) { return 1.0 + [Math]::Min(0.50, ($level - 1) * 0.05) }
function Get-StreakMultiplier([int]$count) {
  if ($count -le 1) { return 1.0 }
  $m = 1.0 + 0.1 * ($count - 1)
  if ($m -gt 1.5) { $m = 1.5 }
  return [Math]::Round($m, 2)
}
function ConvertTo-MultJson($m) { return ([double]$m).ToString('0.0#', [System.Globalization.CultureInfo]::InvariantCulture) }
function Get-MemberXp($state) {
  $mp = [ordered]@{}
  foreach ($e in (Get-DictEntries (Get-Prop $state 'memberXp'))) {
    $k = ConvertTo-Text $e[0] 40
    if ($k -ne '' -and -not $mp.Contains($k)) { $mp[$k] = ConvertTo-Points $e[1] 0 }
  }
  return $mp
}
function Get-XpOf($state, [string]$member) {
  $mp = Get-MemberXp $state
  foreach ($k in @($mp.Keys)) { if ($k -ieq $member) { return [int]$mp[$k] } }
  return 0
}
function Add-MemberXp($state, [string]$member, [int]$delta) {
  $mp = Get-MemberXp $state
  $key = $null
  foreach ($k in @($mp.Keys)) { if ($k -ieq $member) { $key = $k; break } }
  if ($null -eq $key) { $key = $member; $mp[$key] = 0 }
  $n = [int]$mp[$key] + $delta
  if ($n -lt 0) { $n = 0 }
  $mp[$key] = $n
  $state['memberXp'] = $mp
  return $n
}
function Get-MemberStreaks($state) {
  $ms = [ordered]@{}
  foreach ($e in (Get-DictEntries (Get-Prop $state 'memberStreaks'))) {
    $k = ConvertTo-Text $e[0] 40
    if ($k -eq '' -or $ms.Contains($k)) { continue }
    $ms[$k] = [ordered]@{ count = (ConvertTo-Points (Get-Prop $e[1] 'count') 0); lastDate = (ConvertTo-DateOnly (Get-Prop $e[1] 'lastDate')) }
  }
  return $ms
}
function ConvertTo-StreaksJson($ms) {
  $parts = New-Object System.Collections.Generic.List[string]
  if ($null -ne $ms) { foreach ($k in @($ms.Keys)) { $parts.Add((ConvertTo-JsonString ([string]$k)) + ':{"count":' + [string][int]$ms[$k]['count'] + ',"lastDate":' + (ConvertTo-JsonString ([string]$ms[$k]['lastDate'])) + '}') } }
  return '{' + ($parts -join ',') + '}'
}
function Get-StreakOf($state, [string]$member) {
  $ms = Get-MemberStreaks $state
  foreach ($k in @($ms.Keys)) { if ($k -ieq $member) { return $ms[$k] } }
  return [ordered]@{ count = 0; lastDate = '' }
}
function Set-StreakOf($state, [string]$member, [int]$count, [string]$lastDate) {
  $ms = Get-MemberStreaks $state
  $key = $null
  foreach ($k in @($ms.Keys)) { if ($k -ieq $member) { $key = $k; break } }
  if ($null -eq $key) { $key = $member }
  $ms[$key] = [ordered]@{ count = $count; lastDate = $lastDate }
  $state['memberStreaks'] = $ms
}
function Get-PrevDay([string]$ymd) {
  try { return ([datetime]::ParseExact($ymd, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)).AddDays(-1).ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) } catch { return '' }
}
# Streak the member would have when completing a chore on $today (without saving).
function Get-StreakForDay($state, [string]$member, [string]$today) {
  $s = Get-StreakOf $state $member
  $cnt = [int]$s['count']; $last = [string]$s['lastDate']
  if ($last -eq $today -and $cnt -ge 1) { return $cnt }
  if ($last -ne '' -and $last -eq (Get-PrevDay $today)) { return $cnt + 1 }
  if ($last -ne '' -and $last -gt $today -and $cnt -ge 1) { return $cnt }
  return 1
}
# Current active streak for display: 0 if the last completion was before yesterday.
function Get-ActiveStreak($state, [string]$member, [string]$today) {
  $s = Get-StreakOf $state $member
  $last = [string]$s['lastDate']
  if ($last -eq '' -or [int]$s['count'] -lt 1) { return 0 }
  if ($last -eq $today -or $last -eq (Get-PrevDay $today) -or $last -gt $today) { return [int]$s['count'] }
  return 0
}
function ConvertTo-LevelsJson($st) {
  $today = Get-Today
  $names = New-Object System.Collections.Generic.List[string]
  $settings = Get-Prop $st 'settings'
  $mem = $null; if ($null -ne $settings) { $mem = Get-Prop $settings 'members' }
  if ($null -eq $mem) { $mem = @() }
  foreach ($m in $mem) { $t = ConvertTo-Text $m 40; if ($t -ne '' -and -not ($names | Where-Object { $_ -ieq $t })) { $names.Add($t) } }
  foreach ($src in @((Get-MemberXp $st), (Get-MemberPoints $st), (Get-MemberStreaks $st))) { foreach ($k in @($src.Keys)) { if (-not ($names | Where-Object { $_ -ieq $k })) { $names.Add([string]$k) } } }
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($m in $names) {
    $xp = Get-XpOf $st $m
    $lvl = Get-LevelFromXp $xp
    $stk = Get-ActiveStreak $st $m $today
    $mult = Get-StreakMultiplier ([Math]::Max(1, $stk))
    $parts.Add((ConvertTo-JsonString $m) + ':{"xp":' + [string]$xp + ',"level":' + [string]$lvl + ',"title":' + (ConvertTo-JsonString (Get-LevelTitle $lvl)) + ',"levelStartXp":' + [string](Get-LevelStartXp $lvl) + ',"nextLevelXp":' + [string](Get-LevelStartXp ($lvl + 1)) + ',"pointsMultiplier":' + (ConvertTo-MultJson (Get-PointsMultiplier $lvl)) + ',"streak":' + [string]$stk + ',"xpMultiplier":' + (ConvertTo-MultJson $mult) + '}')
  }
  return '{' + ($parts -join ',') + '}'
}
function ConvertTo-XpStateJson($st) {
  return '"memberXp":' + (ConvertTo-MemberPointsJson (Get-MemberXp $st)) + ',"memberStreaks":' + (ConvertTo-StreaksJson (Get-MemberStreaks $st)) + ',"levels":' + (ConvertTo-LevelsJson $st)
}

# ---------- v9: per-chore repetition streaks (one active holder per chore) ----------
function Test-HighRep([string]$freq) { return ($freq -eq 'daily' -or $freq -eq 'every2' -or $freq -eq 'every3') }
function Get-ChoreGraceDays([string]$freq) {
  switch ($freq) { 'daily' { return 1 } 'every2' { return 2 } 'every3' { return 3 } default { return 0 } }
}
function New-ChoreStreak($src) {
  $o = [ordered]@{ member = ''; count = 0; lastDate = '' }
  if ($null -ne $src -and $src -isnot [System.Array] -and $src -isnot [string]) {
    $o['member'] = ConvertTo-Text (Get-Prop $src 'member') 40
    $o['count'] = ConvertTo-Points (Get-Prop $src 'count') 0
    $o['lastDate'] = ConvertTo-DateOnly (Get-Prop $src 'lastDate')
  }
  if ($o['member'] -eq '' -or $o['count'] -le 0) { $o['member'] = ''; $o['count'] = 0 }
  return $o
}
function Copy-ChoreStreak($o) { return [ordered]@{ member = [string]$o['member']; count = [int]$o['count']; lastDate = [string]$o['lastDate'] } }
function ConvertTo-ChoreStreakJson($o) {
  if ($null -eq $o) { $o = New-ChoreStreak $null }
  return '{"member":' + (ConvertTo-JsonString ([string]$o['member'])) + ',"count":' + [string][int]$o['count'] + ',"lastDate":' + (ConvertTo-JsonString ([string]$o['lastDate'])) + '}'
}
function Get-DayDiff([string]$from, [string]$to) {
  try {
    $a = [datetime]::ParseExact($from, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)
    $b = [datetime]::ParseExact($to, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)
    return [int]($b - $a).TotalDays
  } catch { return 99999 }
}
function Get-ChoreStreakBonus([int]$count) {
  if ($count -le 1) { return 0.0 }
  $b = 0.10 * ($count - 1)
  if ($b -gt 0.50) { $b = 0.50 }
  return [Math]::Round($b, 2)
}

# ---------- v16: recipes ----------
$RecipeCategories = @('Dinner', 'Breakfast', 'Lunch', 'Dessert', 'Baking', 'Side', 'Snack', 'Drink', 'Other')
function ConvertTo-RecipeIngredients($v) {
  $out = New-Object System.Collections.Generic.List[object]
  if ($null -eq $v) { return ,$out }
  $arr = @()
  if ($v -is [System.Array]) { $arr = $v } else { $arr = @($v) }
  foreach ($x in $arr) {
    if ($null -eq $x) { continue }
    $name = ''; $amount = ''; $linkId = ''
    if ($x -is [string]) { $name = ConvertTo-Text $x 120 }
    else {
      $name = ConvertTo-Text (Get-Prop $x 'name') 120
      $amount = ConvertTo-Text (Get-Prop $x 'amount') 60
      $linkId = ConvertTo-Text (Get-Prop $x 'pantryItemId') 64
    }
    if ($name -eq '') { continue }
    $out.Add([ordered]@{ name = $name; amount = $amount; pantryItemId = $linkId })
    if ($out.Count -ge 200) { break }
  }
  return ,$out
}
function New-RecipeRecord($src, $existing, [bool]$keepId) {
  $now = Get-Now
  $rec = [ordered]@{}
  if ($null -ne $existing) { $rec['id'] = [string](Get-Prop $existing 'id') }
  elseif ($keepId -and (ConvertTo-Text (Get-Prop $src 'id') 64) -ne '') { $rec['id'] = ConvertTo-Text (Get-Prop $src 'id') 64 }
  else { $rec['id'] = New-Id }
  foreach ($f in @('name', 'category', 'servings', 'prepTime', 'cookTime', 'directions', 'notes')) {
    if (Test-Prop $src $f) { $v = Get-Prop $src $f } elseif ($null -ne $existing) { $v = Get-Prop $existing $f } else { $v = $null }
    switch ($f) {
      'name'       { $rec['name'] = ConvertTo-Text $v 120 }
      'category'   { $c = ConvertTo-Text $v 40; if ($c -ne '') { $c = ConvertTo-Choice $c $RecipeCategories $c }; $rec['category'] = $c }
      'servings'   { $rec['servings'] = ConvertTo-Text $v 30 }
      'prepTime'   { $rec['prepTime'] = ConvertTo-Text $v 30 }
      'cookTime'   { $rec['cookTime'] = ConvertTo-Text $v 30 }
      'directions' { $rec['directions'] = ConvertTo-Text $v 8000 }
      'notes'      { $rec['notes'] = ConvertTo-Text $v 2000 }
    }
  }
  $ing = $null
  if (Test-Prop $src 'ingredients') { $ing = Get-Prop $src 'ingredients' } elseif ($null -ne $existing) { $ing = Get-Prop $existing 'ingredients' }
  $rec['ingredients'] = (ConvertTo-RecipeIngredients $ing).ToArray()
  $created = $null
  if ($null -ne $existing) { $created = Get-Prop $existing 'createdAt' } elseif ($keepId) { $created = Get-Prop $src 'createdAt' }
  if ($created) { $rec['createdAt'] = ConvertTo-Stamp $created } else { $rec['createdAt'] = $now }
  $rec['updatedAt'] = $now
  return $rec
}
function Copy-RecipeRecord($it) {
  $rec = New-RecipeRecord $it $null $true
  $u = Get-Prop $it 'updatedAt'
  if ($u) { $rec['updatedAt'] = ConvertTo-Stamp $u }
  return $rec
}
function ConvertTo-RecipeJson($c) {
  $ings = New-Object System.Collections.Generic.List[string]
  $raw = Get-Prop $c 'ingredients'
  if ($null -ne $raw) {
    foreach ($g in $raw) {
      if ($null -eq $g) { continue }
      $ings.Add('{"name":' + (ConvertTo-JsonString ([string](Get-Prop $g 'name'))) + ',"amount":' + (ConvertTo-JsonString ([string](Get-Prop $g 'amount'))) + ',"pantryItemId":' + (ConvertTo-JsonString ([string](Get-Prop $g 'pantryItemId'))) + '}')
    }
  }
  $parts = @(
    ('"id":' + (ConvertTo-JsonString ([string](Get-Prop $c 'id')))),
    ('"name":' + (ConvertTo-JsonString ([string](Get-Prop $c 'name')))),
    ('"category":' + (ConvertTo-JsonString ([string](Get-Prop $c 'category')))),
    ('"servings":' + (ConvertTo-JsonString ([string](Get-Prop $c 'servings')))),
    ('"prepTime":' + (ConvertTo-JsonString ([string](Get-Prop $c 'prepTime')))),
    ('"cookTime":' + (ConvertTo-JsonString ([string](Get-Prop $c 'cookTime')))),
    ('"ingredients":[' + ($ings -join ',') + ']'),
    ('"directions":' + (ConvertTo-JsonString ([string](Get-Prop $c 'directions')))),
    ('"notes":' + (ConvertTo-JsonString ([string](Get-Prop $c 'notes')))),
    ('"createdAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $c 'createdAt')))),
    ('"updatedAt":' + (ConvertTo-JsonString (ConvertTo-Stamp (Get-Prop $c 'updatedAt'))))
  )
  return '{' + ($parts -join ',') + '}'
}
function ConvertTo-RecipesArrayJson($list) {
  $parts = New-Object System.Collections.Generic.List[string]
  if ($null -ne $list) { foreach ($c in $list) { if ($null -ne $c) { $parts.Add((ConvertTo-RecipeJson $c)) } } }
  return '[' + ($parts -join ',') + ']'
}
function Get-RecipesList($state) {
  $list = New-Object System.Collections.Generic.List[object]
  $raw = Get-Prop $state 'recipes'
  if ($null -ne $raw) { foreach ($x in $raw) { if ($null -ne $x) { $list.Add($x) } } }
  return ,$list
}

# ---------- storage ----------
function New-SeedState {
  # Fresh installs start empty: no sample inventory, no household members, no messages.
  $now = Get-Now
  $items = New-Object System.Collections.Generic.List[object]
  # No settings block, so the app keeps its built-in unit lists; household members default to none.
  return [ordered]@{ updatedAt = $now; items = $items.ToArray() }
}

function Read-Pantry {
  for ($try = 0; $try -lt 5; $try++) {
    try {
      $text = [System.IO.File]::ReadAllText($DataFile, [System.Text.Encoding]::UTF8)
      if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
      $obj = $text | ConvertFrom-Json
      $items = New-Object System.Collections.Generic.List[object]
      $raw = Get-Prop $obj 'items'
      if ($null -ne $raw) { foreach ($it in $raw) { if ($null -ne $it) { $items.Add($it) } } }
      $u = Get-Prop $obj 'updatedAt'
      $st = [ordered]@{ updatedAt = (ConvertTo-Stamp $u); items = $items.ToArray() }
      # Optional settings (custom unit lists). Older files without it stay valid.
      $rawS = Get-Prop $obj 'settings'
      if ($null -ne $rawS) {
        $ms = $null
        if (Test-Prop $rawS 'members') { $ms = ConvertTo-UnitList (Get-Prop $rawS 'members') } else { $ms = New-Object System.Collections.Generic.List[string] }
        $cm = $null
        if (Test-Prop $rawS 'cheerMessages') { $cm = ConvertTo-CheerMap (Get-Prop $rawS 'cheerMessages') } else { $cm = New-DefaultCheerMap }
        $st['settings'] = [ordered]@{ units = (ConvertTo-UnitList (Get-Prop $rawS 'units')); sizeUnits = (ConvertTo-UnitList (Get-Prop $rawS 'sizeUnits')); members = $ms; cheerMessages = $cm }
      }
      # Shopping list (missing in older files -> empty)
      $shop = New-Object System.Collections.Generic.List[object]
      $rawL = Get-Prop $obj 'shoppingList'
      if ($null -ne $rawL) { foreach ($x in $rawL) { if ($null -ne $x) { $shop.Add((Copy-ShoppingRecord $x)) } } }
      $st['shoppingList'] = $shop.ToArray()
      # Chores (missing in older files -> empty)
      $ch = New-Object System.Collections.Generic.List[object]
      $rawC = Get-Prop $obj 'chores'
      if ($null -ne $rawC) { foreach ($x in $rawC) { if ($null -ne $x) { $ch.Add((Copy-ChoreRecord $x)) } } }
      $st['chores'] = $ch.ToArray()
      # Projects (missing in older files -> empty)
      $pj = New-Object System.Collections.Generic.List[object]
      $rawP = Get-Prop $obj 'projects'
      if ($null -ne $rawP) { foreach ($x in $rawP) { if ($null -ne $x) { $pj.Add((Copy-ProjectRecord $x)) } } }
      $st['projects'] = $pj.ToArray()
      # v16: recipes (missing in older files -> empty)
      $rc = New-Object System.Collections.Generic.List[object]
      $rawR = Get-Prop $obj 'recipes'
      if ($null -ne $rawR) { foreach ($x in $rawR) { if ($null -ne $x) { $rc.Add((Copy-RecipeRecord $x)) } } }
      $st['recipes'] = $rc.ToArray()
      # v7: points & rewards (missing in older files -> defaults)
      $st['memberPoints'] = Get-MemberPoints $obj
      $st['rewards'] = (Get-RewardsList $obj).ToArray()
      $st['rewardHistory'] = (Get-RewardHistory $obj).ToArray()
      # v8: XP & streaks (missing in older files -> defaults)
      $st['memberXp'] = Get-MemberXp $obj
      $st['memberStreaks'] = Get-MemberStreaks $obj
      return $st
    } catch {
      Start-Sleep -Milliseconds 100
    }
  }
  throw "Could not read $DataFile"
}

function Write-AllTextAtomic([string]$path, [string]$text) {
  $tmp = $path + '.tmp'
  [System.IO.File]::WriteAllText($tmp, $text, $Utf8NoBom)
  if (Test-Path -LiteralPath $path) {
    try { [System.IO.File]::Replace($tmp, $path, [NullString]::Value) }
    catch { Move-Item -LiteralPath $tmp -Destination $path -Force }
  } else {
    Move-Item -LiteralPath $tmp -Destination $path -Force
  }
}

function Save-Pantry($state) {
  $state['updatedAt'] = Get-Now
  $json = ConvertTo-PantryJson $state
  Write-AllTextAtomic $DataFile $json
  try {
    # Local backups on this PC only
    $latest = Join-Path $BackupDir 'pantry-latest.json'
    $daily = Join-Path $BackupDir ('pantry-' + (Get-Date -Format 'yyyy-MM-dd') + '.json')
    Write-AllTextAtomic $latest $json
    Write-AllTextAtomic $daily $json
  } catch {
    Write-Log "Backup copy failed: $($_.Exception.Message)"
  }
}

if (-not (Test-Path -LiteralPath $DataFile)) {
  Save-Pantry (New-SeedState)
  Write-Log "Created $DataFile with an empty household"
} elseif (-not (Test-Path -LiteralPath (Join-Path $BackupDir 'pantry-latest.json'))) {
  try { $s0 = Read-Pantry; $j0 = ConvertTo-PantryJson $s0; Write-AllTextAtomic (Join-Path $BackupDir 'pantry-latest.json') $j0 } catch { }
}

# ---------- HTTP ----------
$Mime = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'application/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8';
  '.json' = 'application/json; charset=utf-8'; '.webmanifest' = 'application/manifest+json'; '.png' = 'image/png'; '.svg' = 'image/svg+xml'; '.ico' = 'image/x-icon'; '.txt' = 'text/plain; charset=utf-8' }

function Send-Response($stream, [int]$code, [string]$status, [string]$ctype, [byte[]]$body, [bool]$headOnly) {
  if ($null -eq $body) { $body = New-Object byte[] 0 }
  $hdr = "HTTP/1.1 $code $status" + [char]13 + [char]10 + "Content-Type: $ctype" + [char]13 + [char]10 + "Content-Length: $($body.Length)" + [char]13 + [char]10 + "Cache-Control: no-cache" + [char]13 + [char]10 + "Connection: close" + [char]13 + [char]10 + [char]13 + [char]10
  $hb = [System.Text.Encoding]::ASCII.GetBytes($hdr)
  $stream.Write($hb, 0, $hb.Length)
  if (-not $headOnly -and $body.Length -gt 0) { $stream.Write($body, 0, $body.Length) }
  $stream.Flush()
}
function Send-Text($stream, [int]$code, [string]$status, [string]$ctype, [string]$text) {
  Send-Response $stream $code $status $ctype ([System.Text.Encoding]::UTF8.GetBytes($text)) $false
}
function Send-Json($stream, [int]$code, [string]$status, [string]$json) {
  Send-Text $stream $code $status 'application/json; charset=utf-8' $json
}
function Send-Error($stream, [int]$code, [string]$status, [string]$msg) {
  Send-Json $stream $code $status ('{"ok":false,"error":' + (ConvertTo-JsonString $msg) + '}')
}

function Read-JsonBody([byte[]]$bytes) {
  if ($null -eq $bytes -or $bytes.Length -eq 0) { throw 'empty body' }
  $text = [System.Text.Encoding]::UTF8.GetString($bytes)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  if ($text.Trim() -eq '') { throw 'empty body' }
  $obj = $text | ConvertFrom-Json
  if ($null -eq $obj) { throw 'empty body' }
  return ,$obj
}

try {
  $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
  $listener.Start()
} catch {
  Write-Log "Could not start on port $Port (is the server already running?): $($_.Exception.Message)"
  exit 1
}
Write-Log "Household Manager server running on http://localhost:$Port - data in $DataFile - backups in $BackupDir"

$CRLF2 = ([string][char]13) + [char]10 + [char]13 + [char]10

while ($true) {
  $client = $listener.AcceptTcpClient()
  $stream = $null
  try {
    $client.ReceiveTimeout = 15000
    $client.SendTimeout = 15000
    $stream = $client.GetStream()
    $buf = New-Object byte[] 65536
    $ms = New-Object System.IO.MemoryStream
    $headerEnd = -1
    while ($headerEnd -lt 0) {
      $n = $stream.Read($buf, 0, $buf.Length)
      if ($n -le 0) { break }
      $ms.Write($buf, 0, $n)
      $headerEnd = [System.Text.Encoding]::ASCII.GetString($ms.GetBuffer(), 0, [int]$ms.Length).IndexOf($CRLF2)
      if ($headerEnd -lt 0 -and $ms.Length -gt 65536) { break }
    }
    if ($headerEnd -lt 0) { $client.Close(); continue }
    $headText = [System.Text.Encoding]::ASCII.GetString($ms.GetBuffer(), 0, $headerEnd)
    $lines = $headText -split ([string][char]13 + [char]10)
    $parts = $lines[0] -split ' '
    if ($parts.Count -lt 2) { $client.Close(); continue }
    $method = $parts[0].ToUpper()
    $rawPath = ($parts[1] -split '\?')[0]
    # Unescape each segment separately so an encoded slash inside an id can't change the path shape
    $segs = @()
    if ($rawPath.Trim('/') -ne '') { $segs = @($rawPath.Trim('/').Split('/') | ForEach-Object { [System.Uri]::UnescapeDataString($_) }) }
    $len = 0
    foreach ($l in $lines) { if ($l -match '^(?i)content-length:\s*(\d+)') { $len = [long]$Matches[1] } }
    if ($len -gt 10MB) { Send-Error $stream 413 'Payload Too Large' 'body too large'; $client.Close(); continue }

    # Read the body fully - headers and body can arrive in separate TCP packets
    $bodyStart = $headerEnd + 4
    $have = $ms.Length - $bodyStart
    $body = New-Object System.IO.MemoryStream
    if ($have -gt 0) { $body.Write($ms.GetBuffer(), $bodyStart, [int]$have) }
    while ($body.Length -lt $len) {
      $n = $stream.Read($buf, 0, [int][Math]::Min($buf.Length, $len - $body.Length))
      if ($n -le 0) { break }
      $body.Write($buf, 0, $n)
    }
    $bodyBytes = $body.ToArray()
    if ($bodyBytes.Length -gt $len -and $len -ge 0) {
      $cut = New-Object byte[] ([int]$len)
      [Array]::Copy($bodyBytes, $cut, [int]$len)
      $bodyBytes = $cut
    }
    $bodyShort = ($bodyBytes.Length -lt $len)
    $headOnly = ($method -eq 'HEAD')
    $isApi = ($segs.Count -ge 1 -and $segs[0] -eq 'api')

    if (-not $isApi) {
      if ($method -eq 'GET' -or $method -eq 'HEAD') {
        $rel = ($segs -join '/')
        if ($rel -eq '') { $rel = 'index.html' }
        $full = $null
        try { $full = [System.IO.Path]::GetFullPath((Join-Path $AppDir ($rel -replace '/', [System.IO.Path]::DirectorySeparatorChar))) } catch { $full = $null }
        if ($full -and $full.StartsWith($AppDir, [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $full -PathType Leaf)) {
          $ext = [System.IO.Path]::GetExtension($full).ToLower()
          $ct = $Mime[$ext]; if (-not $ct) { $ct = 'application/octet-stream' }
          Send-Response $stream 200 'OK' $ct ([System.IO.File]::ReadAllBytes($full)) $headOnly
        } else {
          Send-Response $stream 404 'Not Found' 'text/plain' ([System.Text.Encoding]::UTF8.GetBytes('Not found')) $headOnly
        }
      } else {
        Send-Error $stream 405 'Method Not Allowed' 'method not allowed'
      }
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'ping' -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
      $st = Read-Pantry
      $items = @(foreach ($q in (Get-Prop $st 'items')) { $q })
      $low = 0; $out = 0
      foreach ($it in $items) { $s = [string](Get-Prop $it 'status'); if ($s -eq 'low') { $low++ } elseif ($s -eq 'out') { $out++ } }
      $json = '{"ok":true,"app":"household-manager","itemCount":' + $items.Count + ',"lowCount":' + $low + ',"outCount":' + $out + ',"updatedAt":' + (ConvertTo-JsonString ([string](Get-Prop $st 'updatedAt'))) + '}'
      Send-Response $stream 200 'OK' 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($json)) $headOnly
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'pantry' -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
      $st = Read-Pantry
      Send-Response $stream 200 'OK' 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes((ConvertTo-PantryJson $st))) $headOnly
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'pantry' -and ($method -eq 'POST' -or $method -eq 'PUT')) {
      # Full-list save / import: replaces the whole list
      if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
      else {
        $in = $null
        try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
        $rawItems = $null; $hasList = $false
        if ($in -is [System.Array]) { $rawItems = $in; $hasList = $true }
        elseif ($null -ne $in -and (Test-Prop $in 'items')) { $rawItems = Get-Prop $in 'items'; $hasList = $true }
        if (-not $hasList) {
          Send-Error $stream 400 'Bad Request' 'expected {"items":[...]}'
        } else {
          $list = New-Object System.Collections.Generic.List[object]
          $seen = @{}
          foreach ($src in $rawItems) {
            if ($null -eq $src) { continue }
            $rec = New-ItemRecord $src $null $true
            if ($seen.ContainsKey($rec['id'])) { $rec['id'] = New-Id }
            $seen[$rec['id']] = $true
            if ($rec['name'] -ne '') { $list.Add($rec) }
          }
          $st = [ordered]@{ updatedAt = ''; items = $list.ToArray() }
          $prev = Read-Pantry
          if ($in -isnot [System.Array] -and (Test-Prop $in 'settings') -and $null -ne (Get-Prop $in 'settings')) {
            $inS = Get-Prop $in 'settings'
            $ms = $null
            if (Test-Prop $inS 'members') { $ms = ConvertTo-UnitList (Get-Prop $inS 'members') }
            elseif ($null -ne (Get-Prop $prev 'settings') -and $null -ne (Get-Prop (Get-Prop $prev 'settings') 'members')) { $ms = Get-Prop (Get-Prop $prev 'settings') 'members' }
            else { $ms = New-Object System.Collections.Generic.List[string] }
            $st['settings'] = [ordered]@{ units = (ConvertTo-UnitList (Get-Prop $inS 'units')); sizeUnits = (ConvertTo-UnitList (Get-Prop $inS 'sizeUnits')); members = $ms }
          } elseif ($null -ne (Get-Prop $prev 'settings')) { $st['settings'] = Get-Prop $prev 'settings' }
          if ($in -isnot [System.Array] -and (Test-Prop $in 'shoppingList') -and $null -ne (Get-Prop $in 'shoppingList')) {
            $sl = New-Object System.Collections.Generic.List[object]
            $seenS = @{}
            foreach ($x in (Get-Prop $in 'shoppingList')) {
              if ($null -eq $x) { continue }
              $r2 = New-ShoppingRecord $x $null $true
              if ($seenS.ContainsKey($r2['id'])) { $r2['id'] = New-Id }
              $seenS[$r2['id']] = $true
              if ($r2['name'] -ne '') { $sl.Add($r2) }
            }
            $st['shoppingList'] = $sl.ToArray()
          } else { $st['shoppingList'] = (Get-ShoppingList $prev).ToArray() }
          if ($in -isnot [System.Array] -and (Test-Prop $in 'chores') -and $null -ne (Get-Prop $in 'chores')) {
            $cl = New-Object System.Collections.Generic.List[object]
            $seenC = @{}
            foreach ($x in (Get-Prop $in 'chores')) {
              if ($null -eq $x) { continue }
              $r3 = New-ChoreRecord $x $null $true
              if ($seenC.ContainsKey($r3['id'])) { $r3['id'] = New-Id }
              $seenC[$r3['id']] = $true
              if ($r3['name'] -ne '') { $cl.Add($r3) }
            }
            $st['chores'] = $cl.ToArray()
          } else { $st['chores'] = (Get-ChoresList $prev).ToArray() }
          if ($in -isnot [System.Array] -and (Test-Prop $in 'projects') -and $null -ne (Get-Prop $in 'projects')) {
            $pl = New-Object System.Collections.Generic.List[object]
            $seenP = @{}
            foreach ($x in (Get-Prop $in 'projects')) {
              if ($null -eq $x) { continue }
              $r4 = New-ProjectRecord $x $null $true
              if ($seenP.ContainsKey($r4['id'])) { $r4['id'] = New-Id }
              $seenP[$r4['id']] = $true
              if ($r4['name'] -ne '') { $pl.Add($r4) }
            }
            $st['projects'] = $pl.ToArray()
          } else { $st['projects'] = (Get-ProjectsList $prev).ToArray() }
          if ($null -ne $st['settings'] -and $null -eq (Get-Prop $st['settings'] 'cheerMessages')) {
            $pc = $null
            if ($in -isnot [System.Array] -and $null -ne (Get-Prop $in 'settings') -and (Test-Prop (Get-Prop $in 'settings') 'cheerMessages')) { $pc = ConvertTo-CheerMap (Get-Prop (Get-Prop $in 'settings') 'cheerMessages') }
            elseif ($null -ne (Get-Prop $prev 'settings') -and $null -ne (Get-Prop (Get-Prop $prev 'settings') 'cheerMessages')) { $pc = Get-Prop (Get-Prop $prev 'settings') 'cheerMessages' }
            else { $pc = New-DefaultCheerMap }
            $st['settings']['cheerMessages'] = $pc
          }
          if ($in -isnot [System.Array] -and (Test-Prop $in 'recipes') -and $null -ne (Get-Prop $in 'recipes')) {
            $rl = New-Object System.Collections.Generic.List[object]
            $seenR = @{}
            foreach ($x in (Get-Prop $in 'recipes')) {
              if ($null -eq $x) { continue }
              $r5 = Copy-RecipeRecord $x
              if ($seenR.ContainsKey($r5['id'])) { $r5['id'] = New-Id }
              $seenR[$r5['id']] = $true
              if ($r5['name'] -ne '') { $rl.Add($r5) }
            }
            $st['recipes'] = $rl.ToArray()
          } else { $st['recipes'] = (Get-RecipesList $prev).ToArray() }
          foreach ($rk in @('memberPoints', 'rewards', 'rewardHistory', 'memberXp', 'memberStreaks')) {
            if ($in -isnot [System.Array] -and (Test-Prop $in $rk) -and $null -ne (Get-Prop $in $rk)) {
              if ($rk -eq 'memberPoints') { $tmp = [ordered]@{ memberPoints = (Get-Prop $in $rk) }; $st[$rk] = Get-MemberPoints $tmp }
              elseif ($rk -eq 'memberXp') { $tmp = [ordered]@{ memberXp = (Get-Prop $in $rk) }; $st[$rk] = Get-MemberXp $tmp }
              elseif ($rk -eq 'memberStreaks') { $tmp = [ordered]@{ memberStreaks = (Get-Prop $in $rk) }; $st[$rk] = Get-MemberStreaks $tmp }
              elseif ($rk -eq 'rewards') { $st[$rk] = (Get-RewardsList $in).ToArray() }
              else { $st[$rk] = (Get-RewardHistory $in).ToArray() }
            } else { $st[$rk] = Get-Prop $prev $rk }
          }
          Save-Pantry $st
          Send-Json $stream 200 'OK' (ConvertTo-PantryJson $st)
          Write-Log ('Full list saved ({0} items)' -f $list.Count)
        }
      }
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'settings' -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
      $st = Read-Pantry
      $settings = Get-Prop $st 'settings'
      if ($null -eq $settings) { $dm = New-Object System.Collections.Generic.List[string]; $settings = [ordered]@{ units = (New-Object System.Collections.Generic.List[string]); sizeUnits = (New-Object System.Collections.Generic.List[string]); members = $dm; cheerMessages = (New-DefaultCheerMap) } }
      Send-Json $stream 200 'OK' (ConvertTo-SettingsJson $settings)
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'settings' -and ($method -eq 'PUT' -or $method -eq 'POST')) {
      # { units: [...], sizeUnits: [...] } - a missing list keeps the current one; reset:true removes custom settings
      if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
      else {
        $in = $null
        try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
        if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected {"units":[...],"sizeUnits":[...]}' }
        else {
          $st = Read-Pantry
          if ((Get-Prop $in 'reset') -eq $true) {
            if ($st.Contains('settings')) { $st.Remove('settings') }
          } else {
            $cur = Get-Prop $st 'settings'
            $units = $null; $sizes = $null
            if ($null -ne $cur) { $units = Get-Prop $cur 'units'; $sizes = Get-Prop $cur 'sizeUnits' }
            if (Test-Prop $in 'units') { $units = ConvertTo-UnitList (Get-Prop $in 'units') }
            if (Test-Prop $in 'sizeUnits') { $sizes = ConvertTo-UnitList (Get-Prop $in 'sizeUnits') }
            $members = $null
            if ($null -ne $cur -and $null -ne (Get-Prop $cur 'members')) { $members = Get-Prop $cur 'members' } else { $members = New-Object System.Collections.Generic.List[string] }
            if (Test-Prop $in 'members') { $members = ConvertTo-UnitList (Get-Prop $in 'members') }
            $cheer = $null
            if (Test-Prop $in 'cheerMessages') { $cheer = ConvertTo-CheerMap (Get-Prop $in 'cheerMessages') }
            elseif ($null -ne $cur -and $null -ne (Get-Prop $cur 'cheerMessages')) { $cheer = Get-Prop $cur 'cheerMessages' }
            else { $cheer = New-DefaultCheerMap }
            $st['settings'] = [ordered]@{ units = (ConvertTo-UnitList $units); sizeUnits = (ConvertTo-UnitList $sizes); members = $members; cheerMessages = $cheer }
          }
          Save-Pantry $st
          $settings = Get-Prop $st 'settings'
          if ($null -eq $settings) { $dm = New-Object System.Collections.Generic.List[string]; $settings = [ordered]@{ units = (New-Object System.Collections.Generic.List[string]); sizeUnits = (New-Object System.Collections.Generic.List[string]); members = $dm; cheerMessages = (New-DefaultCheerMap) } }
          Send-Json $stream 200 'OK' ('{"ok":true,"settings":' + (ConvertTo-SettingsJson $settings) + '}')
          Write-Log 'Settings saved'
        }
      }
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'points' -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
      $st = Read-Pantry
      Send-Json $stream 200 'OK' ('{"memberPoints":' + (ConvertTo-MemberPointsJson (Get-MemberPoints $st)) + ',' + (ConvertTo-XpStateJson $st) + '}')
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'points' -and ($method -eq 'PUT' -or $method -eq 'POST')) {
      # { "member": "Alex", "points": 25 }  or  { "memberPoints": { "Alex": 25 } }  - sets balances
      if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
      else {
        $in = $null
        try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
        if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected {"member":...,"points":...}' }
        else {
          $st = Read-Pantry
          $mp = Get-MemberPoints $st
          if (Test-Prop $in 'memberPoints') {
            foreach ($e in (Get-DictEntries (Get-Prop $in 'memberPoints'))) {
              $k = ConvertTo-Text $e[0] 40
              if ($k -eq '') { continue }
              $key = $k
              foreach ($x in @($mp.Keys)) { if ($x -ieq $k) { $key = $x; break } }
              $mp[$key] = ConvertTo-Points $e[1] 0
            }
          }
          $mem = ConvertTo-Text (Get-Prop $in 'member') 40
          if ($mem -ne '' -and (Test-Prop $in 'points')) {
            $key = $mem
            foreach ($x in @($mp.Keys)) { if ($x -ieq $mem) { $key = $x; break } }
            $mp[$key] = ConvertTo-Points (Get-Prop $in 'points') 0
          }
          $st['memberPoints'] = $mp
          if (Test-Prop $in 'memberXp') {
            $mx = Get-MemberXp $st
            foreach ($e in (Get-DictEntries (Get-Prop $in 'memberXp'))) {
              $k = ConvertTo-Text $e[0] 40
              if ($k -eq '') { continue }
              $key = $k
              foreach ($x in @($mx.Keys)) { if ($x -ieq $k) { $key = $x; break } }
              $mx[$key] = ConvertTo-Points $e[1] 0
            }
            $st['memberXp'] = $mx
          }
          Save-Pantry $st
          Send-Json $stream 200 'OK' ('{"ok":true,"memberPoints":' + (ConvertTo-MemberPointsJson $mp) + ',' + (ConvertTo-XpStateJson $st) + '}')
        }
      }
    }
    elseif ($segs.Count -ge 2 -and $segs[1] -eq 'rewards') {
      # GET/POST /api/rewards | PUT/DELETE /api/rewards/<id> | POST /api/rewards/<id>/redeem { member }
      if ($segs.Count -eq 2 -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
        $st = Read-Pantry
        Send-Json $stream 200 'OK' ('{' + (ConvertTo-RewardsStateJson $st) + '}')
      }
      elseif ($segs.Count -eq 2 -and $method -eq 'POST') {
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON reward' }
          else {
            $rec = New-RewardRecord $in $null
            $rec['id'] = New-Id
            if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name is required' }
            else {
              $st = Read-Pantry
              $list = Get-RewardsList $st
              $list.Add($rec)
              $st['rewards'] = $list.ToArray()
              Save-Pantry $st
              Send-Json $stream 201 'Created' (ConvertTo-RewardJson $rec)
              Write-Log ('Reward added: ' + $rec['name'])
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and ($method -eq 'PUT' -or $method -eq 'PATCH' -or $method -eq 'POST')) {
        $id = $segs[2]
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON reward' }
          else {
            $st = Read-Pantry
            $list = Get-RewardsList $st
            $idx = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ([string]$list[$i]['id'] -ceq $id) { $idx = $i; break } }
            if ($idx -lt 0) { Send-Error $stream 404 'Not Found' 'reward not found' }
            else {
              $rec = New-RewardRecord $in $list[$idx]
              if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name cannot be empty' }
              else {
                $list[$idx] = $rec
                $st['rewards'] = $list.ToArray()
                Save-Pantry $st
                Send-Json $stream 200 'OK' (ConvertTo-RewardJson $rec)
              }
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $method -eq 'DELETE') {
        $id = $segs[2]
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $found = $false
        foreach ($r in (Get-RewardsList $st)) { if ([string]$r['id'] -ceq $id) { $found = $true } else { $keep.Add($r) } }
        if (-not $found) { Send-Error $stream 404 'Not Found' 'reward not found' }
        else {
          $st['rewards'] = $keep.ToArray()
          Save-Pantry $st
          Send-Json $stream 200 'OK' '{"ok":true}'
          Write-Log 'Reward deleted'
        }
      }
      elseif ($segs.Count -eq 4 -and $segs[3] -eq 'redeem' -and $method -eq 'POST') {
        $id = $segs[2]
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          $mem = ConvertTo-Text (Get-Prop $in 'member') 40
          if ($mem -eq '' -or $mem -ieq 'anyone') { Send-Error $stream 400 'Bad Request' 'member is required' }
          else {
            $st = Read-Pantry
            $rw = $null
            foreach ($r in (Get-RewardsList $st)) { if ([string]$r['id'] -ceq $id) { $rw = $r; break } }
            if ($null -eq $rw) { Send-Error $stream 404 'Not Found' 'reward not found' }
            else {
              $cost = ConvertTo-Points $rw['cost'] 0
              $bal = Get-MemberBalance $st $mem
              if ($bal -lt $cost) { Send-Error $stream 400 'Bad Request' ($mem + ' needs ' + $cost + ' points but has ' + $bal) }
              else {
                $newBal = Add-MemberPoints $st $mem (-1 * $cost)
                $hist = Get-RewardHistory $st
                $entry = New-RedemptionRecord ([ordered]@{ id = (New-Id); rewardName = $rw['name']; member = $mem; cost = $cost; redeemedAt = (Get-Now) })
                $hist.Insert(0, $entry)
                while ($hist.Count -gt 50) { $hist.RemoveAt($hist.Count - 1) }
                $st['rewardHistory'] = $hist.ToArray()
                Save-Pantry $st
                Send-Json $stream 200 'OK' ('{"ok":true,"member":' + (ConvertTo-JsonString $mem) + ',"balance":' + [string]$newBal + ',"redemption":{"id":' + (ConvertTo-JsonString $entry['id']) + ',"rewardName":' + (ConvertTo-JsonString $entry['rewardName']) + ',"member":' + (ConvertTo-JsonString $mem) + ',"cost":' + [string]$cost + ',"redeemedAt":' + (ConvertTo-JsonString $entry['redeemedAt']) + '},' + (ConvertTo-RewardsStateJson $st) + '}')
                Write-Log ('Reward redeemed: ' + $rw['name'] + ' by ' + $mem)
              }
            }
          }
        }
      }
      else { Send-Error $stream 404 'Not Found' 'unknown endpoint' }
    }
    elseif ($segs.Count -ge 2 -and $segs[1] -eq 'projects') {
      # GET/POST /api/projects | PUT/DELETE /api/projects/<id>
      if ($segs.Count -eq 2 -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
        $st = Read-Pantry
        Send-Json $stream 200 'OK' ('{"updatedAt":' + (ConvertTo-JsonString ([string](Get-Prop $st 'updatedAt'))) + ',"projects":' + (ConvertTo-ProjectsArrayJson (Get-Prop $st 'projects')) + '}')
      }
      elseif ($segs.Count -eq 2 -and $method -eq 'POST') {
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON project' }
          else {
            $rec = New-ProjectRecord $in $null $false
            if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name is required' }
            else {
              $st = Read-Pantry
              $list = Get-ProjectsList $st
              $list.Add($rec)
              $st['projects'] = $list.ToArray()
              Save-Pantry $st
              Send-Json $stream 201 'Created' (ConvertTo-ProjectJson $rec)
              Write-Log ('Project added: ' + $rec['name'])
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and ($method -eq 'PUT' -or $method -eq 'PATCH' -or $method -eq 'POST')) {
        $id = $segs[2]
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON project' }
          else {
            $st = Read-Pantry
            $list = Get-ProjectsList $st
            $idx = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ([string]$list[$i]['id'] -ceq $id) { $idx = $i; break } }
            if ($idx -lt 0) { Send-Error $stream 404 'Not Found' 'project not found' }
            else {
              $rec = New-ProjectRecord $in $list[$idx] $false
              if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name cannot be empty' }
              else {
                $list[$idx] = $rec
                $st['projects'] = $list.ToArray()
                Save-Pantry $st
                Send-Json $stream 200 'OK' (ConvertTo-ProjectJson $rec)
              }
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $method -eq 'DELETE') {
        $id = $segs[2]
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $found = $false
        foreach ($c in (Get-ProjectsList $st)) { if ([string]$c['id'] -ceq $id) { $found = $true } else { $keep.Add($c) } }
        if (-not $found) { Send-Error $stream 404 'Not Found' 'project not found' }
        else {
          $st['projects'] = $keep.ToArray()
          Save-Pantry $st
          Send-Json $stream 200 'OK' '{"ok":true}'
          Write-Log 'Project deleted'
        }
      }
      else { Send-Error $stream 404 'Not Found' 'unknown endpoint' }
    }
    elseif ($segs.Count -ge 2 -and $segs[1] -eq 'chores') {
      # GET/POST /api/chores | POST /api/chores/clear-completed | PUT/DELETE /api/chores/<id>
      # PUT may include "action": "done" | "undo" | "uncomplete"
      if ($segs.Count -eq 2 -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
        $st = Read-Pantry
        Send-Json $stream 200 'OK' ('{"updatedAt":' + (ConvertTo-JsonString ([string](Get-Prop $st 'updatedAt'))) + ',"chores":' + (ConvertTo-ChoresArrayJson (Get-Prop $st 'chores')) + '}')
      }
      elseif ($segs.Count -eq 2 -and $method -eq 'POST') {
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON chore' }
          else {
            $rec = New-ChoreRecord $in $null $false
            $rec['completed'] = $false
            if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name is required' }
            else {
              $st = Read-Pantry
              $list = Get-ChoresList $st
              $list.Add($rec)
              $st['chores'] = $list.ToArray()
              Save-Pantry $st
              Send-Json $stream 201 'Created' (ConvertTo-ChoreJson $rec)
              Write-Log ('Chore added: ' + $rec['name'])
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $segs[2] -eq 'clear-completed' -and $method -eq 'POST') {
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $removed = 0
        foreach ($c in (Get-ChoresList $st)) { if ($c['frequency'] -eq 'once' -and $c['completed']) { $removed++ } else { $keep.Add($c) } }
        if ($removed -gt 0) { $st['chores'] = $keep.ToArray(); Save-Pantry $st }
        Send-Json $stream 200 'OK' ('{"ok":true,"removed":' + $removed + ',"chores":' + (ConvertTo-ChoresArrayJson $keep.ToArray()) + '}')
      }
      elseif ($segs.Count -eq 3 -and ($method -eq 'PUT' -or $method -eq 'PATCH' -or $method -eq 'POST')) {
        $id = $segs[2]
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON chore' }
          else {
            $st = Read-Pantry
            $list = Get-ChoresList $st
            $idx = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ([string]$list[$i]['id'] -ceq $id) { $idx = $i; break } }
            if ($idx -lt 0) { Send-Error $stream 404 'Not Found' 'chore not found' }
            else {
              $old = $list[$idx]
              $action = (ConvertTo-Text (Get-Prop $in 'action') 20).ToLower()
              $today = ConvertTo-DateOnly (Get-Prop $in 'today')
              if ($today -eq '') { $today = Get-Today }
              $award = $null  # @{ member; points; delta; balance } reported back to the app
              $reject = $false
              if ($action -eq 'done') {
                $rec = Copy-ChoreRecord $old
                $wasDone = $false
                if ($old['frequency'] -eq 'once') { $wasDone = [bool]$old['completed'] } else { $wasDone = ([string]$old['lastDoneAt'] -eq $today) }
                if ($wasDone) { $reject = $true; Send-Error $stream 409 'Conflict' 'chore is already marked done' }
                else {
                  $rec['prevLastDoneAt'] = $old['lastDoneAt']; $rec['prevNextDueAt'] = $old['nextDueAt']; $rec['prevCompleted'] = $old['completed']; $rec['hasPrev'] = $true
                  $rec['prevChoreStreak'] = Copy-ChoreStreak (New-ChoreStreak $old['choreStreak']); $rec['hasPrevChoreStreak'] = $true
                  $rec['lastDoneAt'] = $today
                  if ($rec['frequency'] -eq 'once') { $rec['completed'] = $true }
                  else { $rec['nextDueAt'] = Get-NextDue $today $rec['frequency'] }
                  $rec['updatedAt'] = Get-Now
                  $who = [string]$old['assignedTo']
                  # v10: a device with a selected user sends completedBy; whoever did it gets the credit,
                  # even when the chore was assigned to someone else (stepping in).
                  $by = ConvertTo-Text (Get-Prop $in 'completedBy') 40
                  if ($by -ieq 'anyone') { $by = '' }
                  if ($by -ne '') { $who = $by }
                  elseif ($who -ieq 'anyone') { $who = '' }
                  $base = ConvertTo-Points $old['estimatedMinutes'] (ConvertTo-Points $old['points'] 10)
                  # v8: a recurring chore finished on an earlier day keeps those earlier earnings;
                  # only take back an award that belongs to this same completion (e.g. a one-time chore
                  # moved back to To Do without clearing its award), so nothing is double-counted.
                  $sameCompletion = $false
                  if ([string]$old['awardedTo'] -ne '') {
                    if ($old['frequency'] -eq 'once') { $sameCompletion = $true } else { $sameCompletion = ([string]$old['lastDoneAt'] -eq $today) }
                  }
                  if ($sameCompletion) {
                    [void](Add-MemberPoints $st ([string]$old['awardedTo']) (-1 * (ConvertTo-Points $old['awardedPoints'] 0)))
                    [void](Add-MemberXp $st ([string]$old['awardedTo']) (-1 * (ConvertTo-Points $old['awardedXp'] 0)))
                  }
                  $rec['awardedTo'] = ''; $rec['awardedPoints'] = 0; $rec['awardedXp'] = 0
                  if ($who -ne '') {
                    $xpBefore = Get-XpOf $st $who
                    $oldLevel = Get-LevelFromXp $xpBefore
                    $streak = Get-StreakForDay $st $who $today
                    $xpMult = Get-StreakMultiplier $streak
                    # v9: per-chore repetition streak bonus (daily / every 2 / every 3 days only)
                    $eligible = Test-HighRep ([string]$old['frequency'])
                    $prevCS = New-ChoreStreak $old['choreStreak']
                    $csCount = 0; $csBonus = 0.0; $broken = $null
                    if ($eligible) {
                      $newCS = [ordered]@{ member = $who; count = 1; lastDate = $today }
                      if ([string]$prevCS['member'] -ne '' -and ([string]$prevCS['member'] -ine $who)) {
                        if ([int]$prevCS['count'] -ge 2) { $broken = @{ member = [string]$prevCS['member']; count = [int]$prevCS['count'] } }
                      } elseif ([string]$prevCS['member'] -ine '' -and [string]$prevCS['lastDate'] -ne '') {
                        $dd = Get-DayDiff ([string]$prevCS['lastDate']) $today
                        $grace = Get-ChoreGraceDays ([string]$old['frequency'])
                        if ($dd -eq 0) { $newCS['count'] = [Math]::Max(1, [int]$prevCS['count']) }
                        elseif ($dd -ge 1 -and $dd -le $grace) { $newCS['count'] = [int]$prevCS['count'] + 1 }
                      }
                      $rec['choreStreak'] = $newCS
                      $csCount = [int]$newCS['count']
                      $csBonus = Get-ChoreStreakBonus $csCount
                    }
                    $totalMult = [Math]::Round([double]$xpMult + [double]$csBonus, 2)
                    $ptsMult = Get-PointsMultiplier $oldLevel
                    $pts = [int][Math]::Round($base * $ptsMult)
                    $xp = [int][Math]::Round($base * $totalMult)
                    if ($base -gt 0 -and $xp -lt 1) { $xp = 1 }
                    $bal = Add-MemberPoints $st $who $pts
                    $newXp = Add-MemberXp $st $who $xp
                    Set-StreakOf $st $who $streak $today
                    $newLevel = Get-LevelFromXp $newXp
                    $rec['awardedTo'] = $who; $rec['awardedPoints'] = $pts; $rec['awardedXp'] = $xp
                    $award = @{ member = $who; points = $pts; delta = $pts; balance = $bal; xp = $xp; xpDelta = $xp; base = $base; xpMultiplier = $xpMult; ptsMultiplier = $ptsMult; newXp = $newXp; oldLevel = $oldLevel; newLevel = $newLevel; leveledUp = ($newLevel -gt $oldLevel); streak = $streak; choreStreak = $csCount; choreStreakBonus = $csBonus; highRepEligible = $eligible; memberStreakMult = $xpMult; broken = $broken }
                  } elseif ($sameCompletion) {
                    $award = @{ member = [string]$old['awardedTo']; points = 0; delta = 0; balance = (Get-MemberBalance $st ([string]$old['awardedTo'])) }
                  }
                }
              } elseif ($action -eq 'undo' -or $action -eq 'uncomplete') {
                $rec = Copy-ChoreRecord $old
                if ($action -eq 'undo') {
                  if ($old['hasPrev']) {
                    $rec['lastDoneAt'] = $old['prevLastDoneAt']; $rec['nextDueAt'] = $old['prevNextDueAt']; $rec['completed'] = $old['prevCompleted']
                  }
                  $rec['hasPrev'] = $false; $rec['prevLastDoneAt'] = ''; $rec['prevNextDueAt'] = ''; $rec['prevCompleted'] = $false
                  if ($old['hasPrevChoreStreak']) { $rec['choreStreak'] = Copy-ChoreStreak (New-ChoreStreak $old['prevChoreStreak']) }
                } else {
                  $rec['completed'] = $false
                  if ($old['hasPrevChoreStreak']) { $rec['choreStreak'] = Copy-ChoreStreak (New-ChoreStreak $old['prevChoreStreak']) }
                }
                $rec['hasPrevChoreStreak'] = $false; $rec['prevChoreStreak'] = New-ChoreStreak $null
                $rec['updatedAt'] = Get-Now
                if ([string]$old['awardedTo'] -ne '') {
                  $ap = ConvertTo-Points $old['awardedPoints'] 0
                  $ax = ConvertTo-Points $old['awardedXp'] 0
                  $bal = Add-MemberPoints $st ([string]$old['awardedTo']) (-1 * $ap)
                  $nx = Add-MemberXp $st ([string]$old['awardedTo']) (-1 * $ax)
                  $award = @{ member = [string]$old['awardedTo']; points = $ap; delta = -$ap; balance = $bal; xp = $ax; xpDelta = -$ax; newXp = $nx; newLevel = (Get-LevelFromXp $nx) }
                }
                $rec['awardedTo'] = ''; $rec['awardedPoints'] = 0; $rec['awardedXp'] = 0
              } else {
                $rec = New-ChoreRecord $in $old $false
                # editing a chore never changes who earned points for it
                $rec['awardedTo'] = [string]$old['awardedTo']; $rec['awardedPoints'] = ConvertTo-Points $old['awardedPoints'] 0; $rec['awardedXp'] = ConvertTo-Points $old['awardedXp'] 0
              }
              if ($reject) { }
              elseif ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name cannot be empty' }
              else {
                $list[$idx] = $rec
                $st['chores'] = $list.ToArray()
                Save-Pantry $st
                $cj = ConvertTo-ChoreJson $rec
                if ($null -ne $award) {
                  $cjBase = $cj.Substring(0, $cj.Length - 1)
                  $cj = $cjBase + ',"award":{"member":' + (ConvertTo-JsonString ([string]$award.member)) + ',"points":' + [string][int]$award.points + ',"delta":' + [string][int]$award.delta + ',"balance":' + [string][int]$award.balance
                  if ($award.ContainsKey('newXp')) {
                    $cj2 = ',"xp":' + [string][int]$award.xp + ',"xpDelta":' + [string][int]$award.xpDelta + ',"newXp":' + [string][int]$award.newXp + ',"newLevel":' + [string][int]$award.newLevel
                    if ($award.ContainsKey('base')) {
                      $tot = [Math]::Round([double]$award.xpMultiplier + [double]$award.choreStreakBonus, 2)
                      $cj2 += ',"basePoints":' + [string][int]$award.base + ',"xpMultiplier":' + (ConvertTo-MultJson $tot) + ',"memberStreakMultiplier":' + (ConvertTo-MultJson $award.memberStreakMult) + ',"choreStreak":' + [string][int]$award.choreStreak + ',"choreStreakBonus":' + (ConvertTo-MultJson $award.choreStreakBonus) + ',"highRepEligible":' + $(if ($award.highRepEligible) { 'true' } else { 'false' }) + ',"brokenStreak":' + $(if ($null -ne $award.broken) { '{"member":' + (ConvertTo-JsonString ([string]$award.broken.member)) + ',"count":' + [string][int]$award.broken.count + '}' } else { 'null' }) + ',"ptsMultiplier":' + (ConvertTo-MultJson $award.ptsMultiplier) + ',"oldLevel":' + [string][int]$award.oldLevel + ',"leveledUp":' + $(if ($award.leveledUp) { 'true' } else { 'false' }) + ',"streak":' + [string][int]$award.streak + ',"levelTitle":' + (ConvertTo-JsonString (Get-LevelTitle ([int]$award.newLevel)))
                    }
                    $awardJson = $cj2
                  } else { $awardJson = '' }
                  $cj = $cjBase + ',"award":{"member":' + (ConvertTo-JsonString ([string]$award.member)) + ',"points":' + [string][int]$award.points + ',"delta":' + [string][int]$award.delta + ',"balance":' + [string][int]$award.balance + $awardJson + '},"memberPoints":' + (ConvertTo-MemberPointsJson (Get-MemberPoints $st)) + ',' + (ConvertTo-XpStateJson $st) + '}'
                }
                Send-Json $stream 200 'OK' $cj
              }
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $method -eq 'DELETE') {
        $id = $segs[2]
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $found = $false
        foreach ($c in (Get-ChoresList $st)) { if ([string]$c['id'] -ceq $id) { $found = $true } else { $keep.Add($c) } }
        if (-not $found) { Send-Error $stream 404 'Not Found' 'chore not found' }
        else {
          $st['chores'] = $keep.ToArray()
          Save-Pantry $st
          Send-Json $stream 200 'OK' '{"ok":true}'
          Write-Log 'Chore deleted'
        }
      }
      else { Send-Error $stream 404 'Not Found' 'unknown endpoint' }
    }
    elseif ($segs.Count -ge 2 -and $segs[1] -eq 'recipes') {
      # GET/POST /api/recipes | PUT/DELETE /api/recipes/<id>
      if ($segs.Count -eq 2 -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
        $st = Read-Pantry
        Send-Json $stream 200 'OK' ('{"updatedAt":' + (ConvertTo-JsonString ([string](Get-Prop $st 'updatedAt'))) + ',"recipes":' + (ConvertTo-RecipesArrayJson (Get-Prop $st 'recipes')) + '}')
      }
      elseif ($segs.Count -eq 2 -and $method -eq 'POST') {
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON recipe' }
          else {
            $rec = New-RecipeRecord $in $null $false
            if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name is required' }
            else {
              $st = Read-Pantry
              $list = Get-RecipesList $st
              $list.Add($rec)
              $st['recipes'] = $list.ToArray()
              Save-Pantry $st
              Send-Json $stream 201 'Created' (ConvertTo-RecipeJson $rec)
              Write-Log ('Recipe added: ' + $rec['name'])
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and ($method -eq 'PUT' -or $method -eq 'PATCH' -or $method -eq 'POST')) {
        $id = $segs[2]
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON recipe' }
          else {
            $st = Read-Pantry
            $list = Get-RecipesList $st
            $idx = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ([string]$list[$i]['id'] -ceq $id) { $idx = $i; break } }
            if ($idx -lt 0) { Send-Error $stream 404 'Not Found' 'recipe not found' }
            else {
              $rec = New-RecipeRecord $in $list[$idx] $false
              if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name cannot be empty' }
              else {
                $list[$idx] = $rec
                $st['recipes'] = $list.ToArray()
                Save-Pantry $st
                Send-Json $stream 200 'OK' (ConvertTo-RecipeJson $rec)
              }
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $method -eq 'DELETE') {
        $id = $segs[2]
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $found = $false
        foreach ($c in (Get-RecipesList $st)) { if ([string]$c['id'] -ceq $id) { $found = $true } else { $keep.Add($c) } }
        if (-not $found) { Send-Error $stream 404 'Not Found' 'recipe not found' }
        else {
          $st['recipes'] = $keep.ToArray()
          Save-Pantry $st
          Send-Json $stream 200 'OK' '{"ok":true}'
          Write-Log 'Recipe deleted'
        }
      }
      else { Send-Error $stream 404 'Not Found' 'unknown endpoint' }
    }
    elseif ($segs.Count -ge 2 -and $segs[1] -eq 'shopping') {
      # GET /api/shopping | POST /api/shopping | POST /api/shopping/clear-checked | PUT/DELETE /api/shopping/<id>
      if ($segs.Count -eq 2 -and ($method -eq 'GET' -or $method -eq 'HEAD')) {
        $st = Read-Pantry
        Send-Json $stream 200 'OK' ('{"updatedAt":' + (ConvertTo-JsonString ([string](Get-Prop $st 'updatedAt'))) + ',"shoppingList":' + (ConvertTo-ShoppingArrayJson (Get-Prop $st 'shoppingList')) + '}')
      }
      elseif ($segs.Count -eq 2 -and $method -eq 'POST') {
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON shopping item' }
          else {
            $rec = New-ShoppingRecord $in $null $false
            $rec['checked'] = $false
            $st = Read-Pantry
            if ($rec['name'] -eq '' -and $rec['pantryItemId'] -ne '') {
              foreach ($pit in (Get-Prop $st 'items')) { if ([string](Get-Prop $pit 'id') -ceq $rec['pantryItemId']) { $rec['name'] = ConvertTo-Text (Get-Prop $pit 'name') 120; break } }
            }
            if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name is required' }
            else {
              $list = Get-ShoppingList $st
              $dup = $null; $reopened = $null
              foreach ($x in $list) {
                $same = $false
                if ($rec['pantryItemId'] -ne '' -and [string]$x['pantryItemId'] -ceq $rec['pantryItemId']) { $same = $true }
                elseif (([string]$x['name']).Trim() -ieq $rec['name']) { $same = $true }
                if ($same) { if (-not $x['checked']) { $dup = $x; break } elseif ($null -eq $reopened) { $reopened = $x } }
              }
              if ($null -ne $dup) {
                Send-Json $stream 200 'OK' ('{"ok":true,"duplicate":true,"reopened":false,"item":' + (ConvertTo-ShoppingJson $dup) + '}')
              } elseif ($null -ne $reopened) {
                $reopened['checked'] = $false
                $reopened['updatedAt'] = Get-Now
                if ($rec['qty'] -ne '') { $reopened['qty'] = $rec['qty'] }
                $st['shoppingList'] = $list.ToArray()
                Save-Pantry $st
                Send-Json $stream 200 'OK' ('{"ok":true,"duplicate":false,"reopened":true,"item":' + (ConvertTo-ShoppingJson $reopened) + '}')
                Write-Log ('Shopping: re-added ' + $reopened['name'])
              } else {
                $list.Add($rec)
                $st['shoppingList'] = $list.ToArray()
                Save-Pantry $st
                Send-Json $stream 201 'Created' ('{"ok":true,"duplicate":false,"reopened":false,"item":' + (ConvertTo-ShoppingJson $rec) + '}')
                Write-Log ('Shopping: added ' + $rec['name'])
              }
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $segs[2] -eq 'clear-checked' -and $method -eq 'POST') {
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $removed = 0
        foreach ($x in (Get-ShoppingList $st)) { if ($x['checked']) { $removed++ } else { $keep.Add($x) } }
        if ($removed -gt 0) { $st['shoppingList'] = $keep.ToArray(); Save-Pantry $st }
        Send-Json $stream 200 'OK' ('{"ok":true,"removed":' + $removed + ',"shoppingList":' + (ConvertTo-ShoppingArrayJson $keep.ToArray()) + '}')
      }
      elseif ($segs.Count -eq 3 -and ($method -eq 'PUT' -or $method -eq 'PATCH' -or $method -eq 'POST')) {
        $id = $segs[2]
        if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
        else {
          $in = $null
          try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
          if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON shopping item' }
          else {
            $st = Read-Pantry
            $list = Get-ShoppingList $st
            $idx = -1
            for ($i = 0; $i -lt $list.Count; $i++) { if ([string]$list[$i]['id'] -ceq $id) { $idx = $i; break } }
            if ($idx -lt 0) { Send-Error $stream 404 'Not Found' 'shopping item not found' }
            else {
              $rec = New-ShoppingRecord $in $list[$idx] $false
              if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name cannot be empty' }
              else {
                $list[$idx] = $rec
                $st['shoppingList'] = $list.ToArray()
                Save-Pantry $st
                Send-Json $stream 200 'OK' (ConvertTo-ShoppingJson $rec)
              }
            }
          }
        }
      }
      elseif ($segs.Count -eq 3 -and $method -eq 'DELETE') {
        $id = $segs[2]
        $st = Read-Pantry
        $keep = New-Object System.Collections.Generic.List[object]
        $found = $false
        foreach ($x in (Get-ShoppingList $st)) { if ([string]$x['id'] -ceq $id) { $found = $true } else { $keep.Add($x) } }
        if (-not $found) { Send-Error $stream 404 'Not Found' 'shopping item not found' }
        else {
          $st['shoppingList'] = $keep.ToArray()
          Save-Pantry $st
          Send-Json $stream 200 'OK' '{"ok":true}'
        }
      }
      else { Send-Error $stream 404 'Not Found' 'unknown endpoint' }
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'items' -and $method -eq 'POST') {
      if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
      else {
        $in = $null
        try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
        if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON item' }
        else {
          $rec = New-ItemRecord $in $null $false
          if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name is required' }
          else {
            $st = Read-Pantry
            $items = New-Object System.Collections.Generic.List[object]
            foreach ($it in (Get-Prop $st 'items')) { $items.Add($it) }
            $items.Add($rec)
            $st['items'] = $items.ToArray()
            Save-Pantry $st
            Send-Json $stream 201 'Created' (ConvertTo-ItemJson $rec)
            Write-Log ('Added: ' + $rec['name'])
          }
        }
      }
    }
    elseif ($segs.Count -eq 2 -and $segs[1] -eq 'adjust' -and $method -eq 'POST') {
      # Bulk adjust for receipts / recipes: { source, adjustments: [ { name, id?, delta, unit?, location?, notes? } ] }
      if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
      else {
        $in = $null
        try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
        if ($null -eq $in -or -not (Test-Prop $in 'adjustments')) { Send-Error $stream 400 'Bad Request' 'expected {"source":...,"adjustments":[...]}' }
        else {
          $source = ConvertTo-Text (Get-Prop $in 'source') 20
          if ($source -eq '') { $source = 'manual' }
          $st = Read-Pantry
          $items = New-Object System.Collections.Generic.List[object]
          foreach ($it in (Get-Prop $st 'items')) { $items.Add((Copy-ItemRecord $it)) }
          $updated = New-Object System.Collections.Generic.List[object]
          $created = New-Object System.Collections.Generic.List[object]
          $skipped = New-Object System.Collections.Generic.List[string]
          foreach ($adj in (Get-Prop $in 'adjustments')) {
            if ($null -eq $adj) { continue }
            $delta = ConvertTo-NumberOrNull (Get-Prop $adj 'delta')
            $name = ConvertTo-Text (Get-Prop $adj 'name') 120
            $aid = ConvertTo-Text (Get-Prop $adj 'id') 64
            if ($null -eq $delta) { $skipped.Add('{"name":' + (ConvertTo-JsonString $name) + ',"reason":"missing or invalid delta"}'); continue }
            $match = $null
            if ($aid -ne '') { foreach ($it in $items) { if ($it['id'] -ceq $aid) { $match = $it; break } } }
            if ($null -eq $match -and $name -ne '') {
              foreach ($it in $items) { if (([string]$it['name']).Trim() -ieq $name) { $match = $it; break } }
            }
            $now = Get-Now
            if ($null -ne $match) {
              $q = $match['quantity']
              if ($null -eq $q) { $q = 0 }
              $newQ = [Math]::Round(([double]$q + [double]$delta), 3)
              if ($newQ -lt 0) { $newQ = 0 }
              $match['quantity'] = $newQ
              if ($newQ -le 0) { $match['status'] = 'out' }
              elseif ($match['status'] -eq 'out') { $match['status'] = 'in_stock' }
              if ((ConvertTo-Text (Get-Prop $adj 'unit') 30) -ne '' -and [string]$match['unit'] -eq '') { $match['unit'] = ConvertTo-Text (Get-Prop $adj 'unit') 30 }
              if ((ConvertTo-Expiry (Get-Prop $adj 'expiresAt')) -ne '') { $match['expiresAt'] = ConvertTo-Expiry (Get-Prop $adj 'expiresAt') }
              $match['updatedAt'] = $now
              $updated.Add($match)
            }
            elseif ($delta -gt 0 -and $name -ne '') {
              $loc = 'Pantry'
              if ((ConvertTo-Text (Get-Prop $adj 'location') 40) -ne '') { $loc = ConvertTo-Location (Get-Prop $adj 'location') }
              $rec = [ordered]@{ id = (New-Id); name = $name; quantity = [Math]::Round([double]$delta, 3); unit = (ConvertTo-Text (Get-Prop $adj 'unit') 30); location = $loc; status = 'in_stock'; notes = (ConvertTo-Text (Get-Prop $adj 'notes') 500); expiresAt = (ConvertTo-Expiry (Get-Prop $adj 'expiresAt')); createdAt = $now; updatedAt = $now }
              $items.Add($rec)
              $created.Add($rec)
            }
            else {
              $skipped.Add('{"name":' + (ConvertTo-JsonString $name) + ',"reason":"not found and delta is not positive"}')
            }
          }
          $changed = ($updated.Count + $created.Count) -gt 0
          if ($changed) { $st['items'] = $items.ToArray(); Save-Pantry $st }
          $json = '{"ok":true,"source":' + (ConvertTo-JsonString $source) + ',"updated":' + (ConvertTo-ItemsJsonArray $updated.ToArray()) + ',"created":' + (ConvertTo-ItemsJsonArray $created.ToArray()) + ',"skipped":[' + ($skipped -join ',') + '],"itemCount":' + $items.Count + '}'
          Send-Json $stream 200 'OK' $json
          Write-Log ('Adjust ({0}): {1} updated, {2} created' -f $source, $updated.Count, $created.Count)
        }
      }
    }
    elseif ($segs.Count -eq 3 -and $segs[1] -eq 'items' -and ($method -eq 'PUT' -or $method -eq 'PATCH' -or $method -eq 'POST')) {
      $id = $segs[2]
      if ($bodyShort) { Send-Error $stream 400 'Bad Request' 'incomplete body' }
      else {
        $in = $null
        try { $in = Read-JsonBody $bodyBytes } catch { $in = $null }
        if ($null -eq $in -or $in -is [System.Array]) { Send-Error $stream 400 'Bad Request' 'expected a JSON item' }
        else {
          $st = Read-Pantry
          $items = @(foreach ($q in (Get-Prop $st 'items')) { $q })
          $idx = -1
          for ($i = 0; $i -lt $items.Count; $i++) { if ([string](Get-Prop $items[$i] 'id') -ceq $id) { $idx = $i; break } }
          if ($idx -lt 0) { Send-Error $stream 404 'Not Found' 'item not found' }
          else {
            $rec = New-ItemRecord $in $items[$idx] $false
            if ($rec['name'] -eq '') { Send-Error $stream 400 'Bad Request' 'name cannot be empty' }
            else {
              $items[$idx] = $rec
              $st['items'] = $items
              Save-Pantry $st
              Send-Json $stream 200 'OK' (ConvertTo-ItemJson $rec)
            }
          }
        }
      }
    }
    elseif ($segs.Count -eq 3 -and $segs[1] -eq 'items' -and $method -eq 'GET') {
      $id = $segs[2]
      $st = Read-Pantry
      $found = $null
      foreach ($it in (Get-Prop $st 'items')) { if ([string](Get-Prop $it 'id') -ceq $id) { $found = $it; break } }
      if ($null -eq $found) { Send-Error $stream 404 'Not Found' 'item not found' }
      else { Send-Json $stream 200 'OK' (ConvertTo-ItemJson $found) }
    }
    elseif ($segs.Count -eq 3 -and $segs[1] -eq 'items' -and $method -eq 'DELETE') {
      $id = $segs[2]
      $st = Read-Pantry
      $keep = New-Object System.Collections.Generic.List[object]
      $removed = $null
      foreach ($it in (Get-Prop $st 'items')) {
        if ([string](Get-Prop $it 'id') -ceq $id) { $removed = $it } else { $keep.Add($it) }
      }
      if ($null -eq $removed) { Send-Error $stream 404 'Not Found' 'item not found' }
      else {
        $st['items'] = $keep.ToArray()
        Save-Pantry $st
        Send-Json $stream 200 'OK' '{"ok":true}'
        Write-Log ('Deleted: ' + [string](Get-Prop $removed 'name'))
      }
    }
    else {
      Send-Error $stream 404 'Not Found' 'unknown endpoint'
    }
  } catch {
    Write-Log "Request error: $($_.Exception.Message)"
    try { if ($stream) { Send-Error $stream 500 'Internal Server Error' 'server error' } } catch { }
  } finally {
    try { $client.Close() } catch { }
  }
}
