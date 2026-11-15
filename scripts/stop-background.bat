@echo off
REM ============================================================
REM  xianyu-stakeout - stop-background.bat
REM  Stops the background monitor (reads PID from data\watch.lock)
REM ============================================================
setlocal
set "ROOT=%~dp0.."
set "LOCK=%ROOT%\data\watch.lock"

if not exist "%LOCK%" (
  echo  [i] Monitor is not running.
  pause
  exit /b 0
)

set /p PID=<"%LOCK%"
taskkill /PID %PID% /F >nul 2>nul
if errorlevel 1 (
  echo  [i] Process %PID% not found - removing stale lock.
) else (
  echo  [OK] Monitor stopped ^(PID %PID%^).
)
del "%LOCK%" >nul 2>nul
echo.
pause
