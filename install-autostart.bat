@echo off
rem ============================================================================
rem  AC subsystem - auto start at Windows logon.
rem  Installs / removes:
rem    * a Task Scheduler entry "HVAC-AC-Server" that starts the watchdog
rem      (runtime\launcher.vbs) at logon, and
rem    * optionally a kiosk flag so the dashboard opens fullscreen (Edge).
rem  Run this again after moving the project to another folder / machine.
rem  ASCII-only on purpose: batch files with non-ASCII text can get garbled.
rem ============================================================================
setlocal
cd /d "%~dp0"

set "PS=powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0runtime\autostart.ps1""

if not exist "runtime\node-win-x64\node.exe" goto NONODE
if not exist "runtime\launcher.vbs" goto NOVBS
if not exist "runtime\autostart.ps1" goto NOPS1

:menu
cls
echo ================================================================
echo    AC subsystem  -  auto start at Windows logon
echo ================================================================
echo.
echo    Current state:
%PS% -Mode status
echo.
echo    [1] Enable  : background service + fullscreen dashboard (kiosk)
echo    [2] Enable  : background service only
echo    [3] Disable : remove auto start
echo    [0] Exit
echo.
choice /c 1230 /n /m "    Select 1-3, or 0 to exit: "
if errorlevel 4 goto END
if errorlevel 3 goto REMOVE
if errorlevel 2 goto SERVICEONLY
if errorlevel 1 goto WITHKIOSK

:WITHKIOSK
echo.
%PS% -Mode install
echo.
pause
goto menu

:SERVICEONLY
echo.
%PS% -Mode install-service
echo.
pause
goto menu

:REMOVE
echo.
%PS% -Mode uninstall
echo.
pause
goto menu

:NONODE
echo.
echo    [ERROR] Bundled Node runtime not found: runtime\node-win-x64\node.exe
echo    Keep the runtime folder next to this .bat file.
echo.
pause
goto END

:NOVBS
echo.
echo    [ERROR] runtime\launcher.vbs not found.
echo    The package is incomplete - re-extract the delivery zip.
echo.
pause
goto END

:NOPS1
echo.
echo    [ERROR] runtime\autostart.ps1 not found.
echo    The package is incomplete - re-extract the delivery zip.
echo.
pause
goto END

:END
endlocal
