# Stops the Household Manager tray icon and its server. Your data in Data\ and Backups\ is not touched.
$stopped = 0
try {
  $procs = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    ($_.Name -eq 'powershell.exe' -or $_.Name -eq 'pwsh.exe') -and $_.CommandLine -and
    ($_.CommandLine -like '*HouseholdManager-Tray.ps1*' -or $_.CommandLine -like '*HouseholdManager-Server.ps1*')
  }
  # stop the tray first so it does not restart anything, then the server
  $ordered = @($procs | Where-Object { $_.CommandLine -like '*HouseholdManager-Tray.ps1*' }) + @($procs | Where-Object { $_.CommandLine -notlike '*HouseholdManager-Tray.ps1*' })
  foreach ($p in $ordered) {
    if ($p -and $p.ProcessId -ne $PID) {
      try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $stopped++; Write-Host ('Stopped PID ' + $p.ProcessId) } catch { }
    }
  }
} catch { Write-Host ('Could not list processes: ' + $_.Exception.Message) }
if ($stopped -eq 0) { Write-Host 'Household Manager was not running.' } else { Write-Host 'The Household Manager server and tray icon are stopped.' }
Start-Sleep -Seconds 2
