@echo off
rem ============================================================================
rem  Update helper (step 1): BACKUP data BEFORE replacing this package.
rem  Stops the service, then copies server\data (ALL runtime data: energy
rem  ledger / history / alarms / thresholds / layout / etc.) and
rem  server\config.json to a folder on the Desktop.
rem  ASCII-only on purpose (same reason as start.bat / stop.bat).
rem ============================================================================
setlocal
cd /d "%~dp0"

if not exist "server\data" (
  echo.
  echo   [ERROR] server\data not found. Put this file in the package root
  echo           (same level as start.bat) and try again.
  echo.
  pause
  exit /b 1
)

echo.
echo   Step 1/3: stopping the service...
call stop.bat <nul

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set TS=%%i
set "DEST=%USERPROFILE%\Desktop\hvac-ac-backup-%TS%"

echo.
echo   Step 2/3: backing up to:
echo     %DEST%
if not exist "%DEST%\server" mkdir "%DEST%\server"
robocopy "server\data" "%DEST%\server\data" /E /NFL /NDL /NJH /NJS >nul
if errorlevel 8 (
  echo   [ERROR] failed to copy server\data
  pause
  exit /b 1
)
copy /y "server\config.json" "%DEST%\server\config.json" >nul
if errorlevel 1 (
  echo   [ERROR] failed to copy server\config.json
  pause
  exit /b 1
)

echo.
echo   Step 3/3: done.
echo.
echo   Backed up:
echo     - server\data        (energy ledger / history / alarms / settings / etc.)
echo     - server\config.json (PLC address, write switch, data source, etc.)
echo.
echo   NEXT: replace this folder with the new package, then run
echo         update-restore.bat inside the NEW package and point it to:
echo     %DEST%
echo.
pause
endlocal
