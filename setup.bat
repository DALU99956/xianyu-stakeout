@echo off
REM ============================================================
REM  xianyu-stakeout - setup.bat (double-click me first)
REM  Interactive config wizard. ASCII-only output on purpose.
REM ============================================================
chcp 65001 >nul
title xianyu-stakeout setup
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [X] Node.js not found!
  echo      Please install Node.js 20+ from https://nodejs.org first,
  echo      then double-click setup.bat again.
  echo.
  pause
  exit /b 1
)

if not exist node_modules (
  echo  [i] First run - installing dependencies, please wait ...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo  [X] npm install failed. Check your network and retry.
    pause
    exit /b 1
  )
)

echo.
echo  ============================================
echo   xianyu-stakeout setup wizard
echo   Answer the questions. Enter = default.
echo  ============================================
node bin\cli.js setup

echo.
echo  Done! Next step:
echo    - double-click scripts\start-background.vbs  (silent background start)
echo    - optional: double-click scripts\install-autostart.bat  (start at boot)
echo.
pause
