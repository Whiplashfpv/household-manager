# One-time setup for Household Manager on the home PC. Safe to run again.
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Tray = Join-Path $Root 'HouseholdManager-Tray.ps1'   # tray icon host, starts the server hidden
$Port = 8788        # local port
$HttpsPort = 8443   # Tailscale https port (8443 leaves the default https port 443 free for other apps)
Write-Host ''
Write-Host '=== Household Manager - PC setup ===' -ForegroundColor Cyan

# 1. Start with Windows (hidden)
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'Household Manager Server.lnk'))
$lnk.TargetPath = (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe')
$lnk.Arguments = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File " + [char]34 + $Tray + [char]34
$lnk.WorkingDirectory = $Root
$lnk.WindowStyle = 7
$lnk.Save()
Write-Host '[ok] Server will start automatically when Windows starts (with its system tray icon).'

# 2. Folders + desktop shortcut to the Backups folder (all backups stay on this PC)
New-Item -ItemType Directory -Force -Path (Join-Path $Root 'Backups') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Root 'Data') | Out-Null
$d = $sh.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Household Manager Backups.lnk'))
$d.TargetPath = (Join-Path $Root 'Backups')
$d.Save()
Write-Host '[ok] "Household Manager Backups" shortcut added to the desktop.'

# 3. Start the server now if it is not running
$running = $false
try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://localhost:$Port/api/ping"; $running = ($r.Content -match 'household-manager') } catch { }
if (-not $running) {
  Start-Process -WindowStyle Hidden -FilePath $lnk.TargetPath -ArgumentList $lnk.Arguments -WorkingDirectory $Root
  for ($i = 0; $i -lt 6 -and -not $running; $i++) {
    Start-Sleep -Seconds 2
    try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://localhost:$Port/api/ping"; $running = ($r.Content -match 'household-manager') } catch { }
  }
}
if ($running) { Write-Host "[ok] Server is running at http://localhost:$Port" }
else { Write-Host '[!!] Server did not start. Check server.log in this folder.' -ForegroundColor Yellow }

# 4. Tailscale (optional): secure https link for phones on port 8443
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path $ts)) { $c = Get-Command tailscale -ErrorAction SilentlyContinue; if ($c) { $ts = $c.Source } }
if (-not (Test-Path $ts)) {
  Write-Host '[!!] Tailscale is not installed. Install it from https://tailscale.com/download, sign in, then run Setup again.' -ForegroundColor Yellow
} else {
  Write-Host ''
  Write-Host 'Turning on the Tailscale https link on port 8443 (if it asks you to enable HTTPS, open the link it shows, click Enable, then run Setup again)...'
  & $ts serve --bg --https=$HttpsPort $Port
  $url = $null
  try { $st = (& $ts status --json) | Out-String | ConvertFrom-Json; $dns = $st.Self.DNSName.TrimEnd('.'); if ($dns) { $url = "https://${dns}:$HttpsPort/" } } catch { }
  Write-Host ''
  if ($url) {
    Write-Host "Your Household Manager link:  $url" -ForegroundColor Green
    try { Set-Clipboard -Value $url; Write-Host '(copied to the clipboard)' } catch { }
  } else {
    Write-Host "Your Household Manager link:  https://<this-pc-name>.<your-tailnet>.ts.net:$HttpsPort/" -ForegroundColor Green
    Write-Host '(Find the full name in the Tailscale app, or run "tailscale status" - it is the name ending in .ts.net)'
  }
  Write-Host 'Open that link on each phone (with Tailscale turned on), then Add to Home Screen.'
  Write-Host ''
  Write-Host 'Current Tailscale serve setup:'
  try { & $ts serve status } catch { }
}
Write-Host ''
Read-Host 'Press Enter to close'
