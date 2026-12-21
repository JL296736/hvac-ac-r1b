@echo off
rem ============================================================================
rem  Remove the logon auto-start (task HVAC-AC-Server + kiosk flag).
rem  Does NOT stop the running service - use stop.bat for that.
rem  ASCII-only on purpose.
rem ============================================================================
setlocal
cd /d "%~dp0"

echo.
echo   Removing auto start...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0runtime\autostart.ps1" -Mode uninstall
echo.
pause
endlocal
