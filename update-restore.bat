@echo off
rem ============================================================================
rem  Update helper (step 2): RESTORE data AFTER installing the new package.
rem  Copies a backup made by update-backup.bat back into this package.
rem  ASCII-only on purpose (same reason as start.bat / stop.bat).
rem ============================================================================
setlocal
cd /d "%~dp0"

if not exist "start.bat" (
  echo.
  echo   [ERROR] Put this file in the NEW package root (same level as start.bat).
  echo.
  pause
  exit /b 1
)

echo.
echo   Paste the backup folder path (you can drag the desktop backup folder
echo   into this window), then press Enter.
set "SRC="
set /p "SRC=  Backup path: "
if "%SRC%"=="" (
  echo   [ERROR] no path given.
  pause
  exit /b 1
)
set SRC=%SRC:"=%
if not exist "%SRC%\server\data" (
  echo   [ERROR] not a valid backup: %SRC%\server\data missing.
  pause
  exit /b 1
)

echo.
echo   Restoring server\data and server\config.json ...
if not exist "server" mkdir "server"
robocopy "%SRC%\server\data" "server\data" /E /NFL /NDL /NJH /NJS >nul
if errorlevel 8 (
  echo   [ERROR] failed to restore server\data
  pause
  exit /b 1
)
copy /y "%SRC%\server\config.json" "server\config.json" >nul
if errorlevel 1 (
  echo   [ERROR] failed to restore server\config.json
  pause
  exit /b 1
)

echo.
echo   Done. Start the service with start.bat, then verify:
echo     1) Home page: PLC online, 8 motors show power/frequency (not --)
echo     2) Energy page: todayUse is NOT zero (continues the old ledger)
echo     3) Saving page: has numbers (if energy-baseline.json was filled)
echo     4) Settings page: data source / PLC address as before the update
echo     5) Group-control page: engine state as before (stopped by default
echo        after service restart - enable it manually if it was running)
echo.
pause
endlocal
