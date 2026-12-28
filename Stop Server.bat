@echo off
rem Stops the Household Manager server and removes its system tray icon.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Stop Server.ps1"
