@echo off
rem Starts the Household Manager server hidden, with its icon in the system tray (hidden icons arrow).
start "" powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0HouseholdManager-Tray.ps1"
