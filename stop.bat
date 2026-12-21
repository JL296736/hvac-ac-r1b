@echo off
rem ============================================================================
rem  Stop the resident backend service. This is the ONLY supported way:
rem  1. writes server\stop.flag  -> the auto-restart watchdog exits cleanly
rem  2. kills this project's node process (matched by command line, so other
rem     node apps on this machine are never touched)
rem  ASCII-only on purpose: batch files with non-ASCII text can get garbled.
rem ============================================================================
setlocal
cd /d "%~dp0"

type nul > "%~dp0server\stop.flag"

echo.
echo   Stopping service...
powershell -NoProfile -Command "$p=@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server*src*index.js*' }); if($p.Count -eq 0){ Write-Host '  Service is not running.' } else { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Write-Host ('  Stopped ' + $p.Count + ' process(es).') }"

rem give the watchdog a moment to notice the flag and exit
ping -n 5 127.0.0.1 >nul
powershell -NoProfile -Command "$w=@(Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" | Where-Object { $_.CommandLine -like '*launcher.vbs*' }); if($w.Count -gt 0){ $w | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Write-Host '  Watchdog closed.' } else { Write-Host '  Watchdog already exited.' }"

echo   Service stopped.
echo.
pause
endlocal
