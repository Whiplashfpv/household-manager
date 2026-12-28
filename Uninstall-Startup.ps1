# Removes the Household Manager startup shortcut, stops its server, and turns off its Tailscale link (port 8443 only).
# Pantry data in Data\ and Backups\ is kept.
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host 'Removing Household Manager from Windows startup and turning off its Tailscale link (port 8443).'
Write-Host 'Your pantry data in the Data and Backups folders is NOT deleted.'
$s = Join-Path ([Environment]::GetFolderPath('Startup')) 'Household Manager Server.lnk'
if (Test-Path $s) { Remove-Item $s; Write-Host 'Removed startup shortcut.' } else { Write-Host 'Startup shortcut not found.' }
try {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { ($_.CommandLine -like '*HouseholdManager-Server.ps1*' -or $_.CommandLine -like '*HouseholdManager-Tray.ps1*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host 'Stopped the Household Manager server.' }
} catch { }
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path $ts)) { $c = Get-Command tailscale -ErrorAction SilentlyContinue; if ($c) { $ts = $c.Source } }
if (Test-Path $ts) { & $ts serve --https=8443 off }
Write-Host ''
Write-Host 'Done. You can now delete this folder if you want. Other Tailscale links are not affected.'
Read-Host 'Press Enter to close'
