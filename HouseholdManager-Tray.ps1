# Household Manager - system tray icon (Windows 11)
# Starts HouseholdManager-Server.ps1 hidden (if it is not already running), shows a house icon in the
# system tray with a hover tooltip, a left-click status popup, and a right-click menu
# (open, restart, stop). Written for Windows PowerShell 5.1 and PowerShell 7 on Windows.
# Run hidden:  powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File HouseholdManager-Tray.ps1
param([int]$Port = 8788)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerScript = Join-Path $Root 'HouseholdManager-Server.ps1'
$IconPath = Join-Path $Root 'household-manager.ico'
$TrayLog = Join-Path $Root 'tray.log'
$LocalUrl = "http://127.0.0.1:$Port/"
$PingUrl = "http://127.0.0.1:$Port/api/ping"
# Tailscale https link for this PC, looked up at runtime (Setup uses https port 8443). Empty if Tailscale is not installed.
$HttpsPort = 8443
function Get-TailscaleUrl {
  $ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (-not (Test-Path $ts)) { $c = Get-Command tailscale -ErrorAction SilentlyContinue; if ($c) { $ts = $c.Source } }
  if (-not $ts -or -not (Test-Path $ts)) { return '' }
  try {
    $st = (& $ts status --json 2>$null) | Out-String | ConvertFrom-Json
    $dns = ([string]$st.Self.DNSName).TrimEnd('.')
    if ($dns) { return "https://${dns}:$HttpsPort/" }
  } catch { }
  return ''
}
$TailscaleUrl = Get-TailscaleUrl
$NL = [string][char]10
$PowerShellExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path $PowerShellExe)) { $PowerShellExe = 'powershell.exe' }

function Write-TrayLog([string]$m) {
  try { Add-Content -Path $TrayLog -Value ('{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) } catch { }
}

# ---------- single instance ----------
$script:mutex = $null
$createdNew = $false
try {
  $script:mutex = New-Object System.Threading.Mutex($true, 'Global\HouseholdManagerTrayMutex', [ref]$createdNew)
} catch {
  try { $script:mutex = New-Object System.Threading.Mutex($true, 'Local\HouseholdManagerTrayMutex', [ref]$createdNew) } catch { $createdNew = $true }
}
if (-not $createdNew) { Write-TrayLog 'Tray icon is already running - exiting.'; exit 0 }

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()
} catch {
  Write-TrayLog ('Could not load Windows Forms: ' + $_.Exception.Message)
  exit 1
}

# ---------- helpers ----------
function Test-ServerUp {
  try {
    $req = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($PingUrl)
    $req.Timeout = 1500
    $req.ReadWriteTimeout = 1500
    $req.Proxy = $null
    $resp = $req.GetResponse()
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
    $body = $sr.ReadToEnd()
    $sr.Close(); $resp.Close()
    return ($body -match 'household-manager')
  } catch { return $false }
}

function Get-AppVersion {
  try {
    $sw = Join-Path $Root "app\sw.js"
    if (Test-Path $sw) {
      $txt = Get-Content -Path $sw -Raw -ErrorAction Stop
      if ($txt -match "household-manager-(v\d+(?:\.\d+)*)") { return $Matches[1] }
    }
  } catch { }
  return ""
}

# Windows Forms throws if NotifyIcon.Text is longer than 63 characters.
function Limit-Tip([string]$t) {
  if ($null -eq $t) { return '' }
  if ($t.Length -gt 63) { return $t.Substring(0, 63) }
  return $t
}

function Get-ServerProcesses {
  $list = @()
  try {
    $all = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
      ($_.Name -eq 'powershell.exe' -or $_.Name -eq 'pwsh.exe') -and $_.CommandLine -and
      $_.CommandLine -like '*HouseholdManager-Server.ps1*' -and $_.CommandLine -notlike '*HouseholdManager-Tray.ps1*'
    }
    if ($all) { $list = @($all) }
  } catch { }
  return ,$list
}

$script:child = $null
function Start-ServerProcess {
  if (-not (Test-Path $ServerScript)) { Write-TrayLog "Server script not found: $ServerScript"; return }
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $PowerShellExe
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ServerScript + '" -Port ' + $Port
    $psi.WorkingDirectory = $Root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $script:child = [System.Diagnostics.Process]::Start($psi)
    Write-TrayLog ('Started server (PID ' + $script:child.Id + ').')
  } catch { Write-TrayLog ('Could not start server: ' + $_.Exception.Message) }
}

function Stop-ServerProcess {
  if ($script:child -and -not $script:child.HasExited) {
    try { Stop-Process -Id $script:child.Id -Force -ErrorAction Stop; Write-TrayLog ('Stopped server (PID ' + $script:child.Id + ').') } catch { }
  }
  $script:child = $null
  foreach ($p in (Get-ServerProcesses)) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; Write-TrayLog ('Stopped server (PID ' + $p.ProcessId + ').') } catch { }
  }
  for ($i = 0; $i -lt 10 -and (Test-ServerUp); $i++) { Start-Sleep -Milliseconds 300 }
}

function Open-Url([string]$u) { try { Start-Process $u } catch { Write-TrayLog ('Could not open ' + $u) } }

# ---------- tray icon ----------
$icon = $null
try { if (Test-Path $IconPath) { $icon = New-Object System.Drawing.Icon($IconPath) } } catch { $icon = $null }
if ($null -eq $icon) { $icon = [System.Drawing.SystemIcons]::Application }

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $icon
$notify.Text = Limit-Tip ("Household Manager - Starting..." + $NL + "Port $Port")
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miHeader = New-Object System.Windows.Forms.ToolStripMenuItem("Household Manager - Starting... (:$Port)")
$miHeader.Enabled = $false
$miHeader.Font = New-Object System.Drawing.Font($menu.Font, [System.Drawing.FontStyle]::Bold)
$miLocal = New-Object System.Windows.Forms.ToolStripMenuItem('Open in Browser (Local)')
$miTail = New-Object System.Windows.Forms.ToolStripMenuItem('Open via Tailscale')
$miFolder = New-Object System.Windows.Forms.ToolStripMenuItem('Open App Folder')
$miRestart = New-Object System.Windows.Forms.ToolStripMenuItem('Restart Server')
$miStop = New-Object System.Windows.Forms.ToolStripMenuItem('Stop Server && Exit')
[void]$menu.Items.Add($miHeader)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miLocal)
[void]$menu.Items.Add($miTail)
[void]$menu.Items.Add($miFolder)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miRestart)
[void]$menu.Items.Add($miStop)
$notify.ContextMenuStrip = $menu

$script:isUp = $false
$script:lastState = ''
function Update-Status {
  $up = Test-ServerUp
  $script:isUp = $up
  $ver = Get-AppVersion
  $label = if ($ver) { "Household Manager $ver" } else { "Household Manager" }
  if ($up) {
    $tip = "${label}: Running" + $NL + "Port $Port (Right-click for menu)"
    $head = "$label - Running (:$Port)"
  } else {
    $tip = "${label}: Not responding" + $NL + "Port $Port (Restart)"
    $head = "$label - Not responding (:$Port)"
  }
  try { $notify.Text = Limit-Tip $tip } catch { }
  $miHeader.Text = $head
  if ($script:lastState -ne [string]$up) { Write-TrayLog ('Server running: ' + $up); $script:lastState = [string]$up }
}

function Show-InfoPopup {
  Update-Status
  $ver = Get-AppVersion
  $title = if ($ver) { "Household Manager $ver" } else { "Household Manager" }
  if ($script:isUp) { $status = 'Running' } else { $status = 'Not responding (right-click > Restart Server)' }
  $tail = Get-TailscaleUrl
  if (-not $tail) { $tail = "(not set up - run Setup.bat)" }
  $body = "Status: $status" + $NL + "Local: $LocalUrl" + $NL + "Tailscale: $tail" + $NL + "Right-click icon to open, restart, or stop."
  try { $notify.ShowBalloonTip(6000, $title, $body, [System.Windows.Forms.ToolTipIcon]::Info) } catch { }
}

function Show-Balloon([string]$text) {
  try { $notify.ShowBalloonTip(3000, 'Household Manager', $text, [System.Windows.Forms.ToolTipIcon]::Info) } catch { }
}

# ---------- events ----------
$notify.add_MouseClick({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Show-InfoPopup }
})
$notify.add_DoubleClick({ Open-Url $LocalUrl })
$miLocal.add_Click({ Open-Url $LocalUrl })
$miTail.add_Click({
  $u = Get-TailscaleUrl
  if ($u) { $script:TailscaleUrl = $u; Open-Url $u } else { Show-Balloon 'No Tailscale address found. Install and sign in to Tailscale, then run Setup.bat.' }
})
$miFolder.add_Click({ try { Start-Process 'explorer.exe' -ArgumentList ('"' + $Root + '"') } catch { } })

$miRestart.add_Click({
  $miHeader.Text = "Household Manager - Restarting... (:$Port)"
  try { $notify.Text = Limit-Tip ("Household Manager - Restarting..." + $NL + "Port $Port") } catch { }
  Stop-ServerProcess
  Start-ServerProcess
  for ($i = 0; $i -lt 20 -and -not (Test-ServerUp); $i++) { Start-Sleep -Milliseconds 500 }
  Update-Status
  if ($script:isUp) { Show-Balloon 'Household Manager server restarted.' } else { Show-Balloon 'The server did not come back. Check server.log in the app folder.' }
})

$miStop.add_Click({
  Stop-ServerProcess
  [System.Windows.Forms.Application]::Exit()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({ Update-Status })

# ---------- start ----------
Write-TrayLog 'Tray starting.'
if (Test-ServerUp) {
  Write-TrayLog 'Server already running - attaching to it.'
} else {
  Start-ServerProcess
  for ($i = 0; $i -lt 20 -and -not (Test-ServerUp); $i++) { Start-Sleep -Milliseconds 500 }
}
Update-Status
$timer.Start()

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $timer.Stop()
  $notify.Visible = $false
  $notify.Dispose()
  $menu.Dispose()
  if ($null -ne $icon) { try { $icon.Dispose() } catch { } }
  if ($script:mutex) { try { $script:mutex.ReleaseMutex() } catch { }; try { $script:mutex.Dispose() } catch { } }
  Write-TrayLog 'Tray exited.'
}
