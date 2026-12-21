@echo off
rem ============================================================================
rem  Breeze Cooling - AC Subsystem : resident start
rem  Starts the backend HIDDEN (no console window) under a watchdog that
rem  auto-restarts it if it crashes. The only way to stop it is stop.bat.
rem  (ASCII-only on purpose: batch files with non-ASCII text can get garbled.)
rem ============================================================================
setlocal
cd /d "%~dp0"

set "NODE_EXE=%~dp0runtime\node-win-x64\node.exe"
set "ENTRY=%~dp0server\src\index.js"

if not exist "%NODE_EXE%" goto NONODE
if not exist "%ENTRY%" goto NOENTRY
if not exist "%~dp0dist\index.html" goto NODIST

rem --- refuse to start twice (service or watchdog already alive) ---
powershell -NoProfile -Command "$n=@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server*src*index.js*' }); $w=@(Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" | Where-Object { $_.CommandLine -like '*launcher.vbs*' }); if($n.Count -gt 0){ Write-Host ('  Service is already resident (PID ' + $n[0].ProcessId + '). Run stop.bat first.'); exit 1 } elseif($w.Count -gt 0){ Write-Host ('  Watchdog already running (PID ' + $w[0].ProcessId + '), service is starting/being watched. Run stop.bat first.'); exit 1 }"
if errorlevel 1 (
    echo.
    pause
    goto END
)

echo.
echo   Starting resident service (hidden window, auto-restart watchdog)...
echo     URL  : http://127.0.0.1:8080/
echo     Logs : server\logs\
echo     Stop : double-click stop.bat
echo.

start "" wscript.exe //nologo "%~dp0runtime\launcher.vbs" "%~dp0"

ping -n 5 127.0.0.1 >nul
powershell -NoProfile -Command "$p=@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server*src*index.js*' }); if($p.Count -gt 0){ Write-Host ('  Service is UP and resident (PID ' + $p[0].ProcessId + ').'); exit 0 } else { Write-Host '  [ERROR] Service failed to start. Check server\logs\.'; exit 1 }"
if errorlevel 1 (
    echo.
    pause
    goto END
)
echo.
echo   You can close this window now. The service keeps running.
echo.
pause
goto END

:NONODE
echo.
echo   [ERROR] Bundled Node runtime not found:
echo     %NODE_EXE%
echo   Keep the runtime folder next to this .bat file.
echo.
pause
goto END

:NOENTRY
echo.
echo   [ERROR] Backend entry not found:
echo     %ENTRY%
echo.
pause
goto END

:NODIST
echo.
echo   [ERROR] Frontend build output not found: dist\index.html
echo   Run "npm run build" in the project root first.
echo.
pause
goto END

:END
endlocal
