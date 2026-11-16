@echo off
REM xianyu-stakeout - setup.bat (double-click me first)
REM Finds Node via PATH, then WorkBuddy's managed install (versions\current).
chcp 65001 >nul
setlocal EnableDelayedExpansion
title xianyu-stakeout setup
cd /d "%~dp0"

set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 (
  set "NODE_EXE=node"
) else (
  set "VDIR=%USERPROFILE%\.workbuddy\binaries\node\versions"
  if exist "%VDIR%\current" (
    set /p VER=<"%VDIR%\current"
    call :TRY "%VDIR%\!VER!\node.exe"
  )
  if not defined NODE_EXE (
    for /f "delims=" %%N in ('dir /b /s "!VDIR!\node.exe" 2^>nul') do set "NODE_EXE=%%N"
  )
)

if not defined NODE_EXE (
  echo.
  echo  [X] Node.js not found! Install Node.js 20+ from https://nodejs.org first.
  echo.
  pause
  exit /b 1
)

echo  Using Node: %NODE_EXE%

if not exist node_modules (
  echo  [i] First run - installing dependencies, please wait ...
  for %%A in ("!NODE_EXE!") do set "NPM_CMD=%%~dpAnpm.cmd"
  if exist "!NPM_CMD!" (
    call "!NPM_CMD!" install --no-audit --no-fund
  ) else (
    call npm install --no-audit --no-fund
  )
  if errorlevel 1 (
    echo  [X] npm install failed. Check your network and retry.
    pause
    exit /b 1
  )
)

echo.
echo  ============================================
echo   xianyu-stakeout setup wizard
echo  ============================================
"!NODE_EXE!" bin\cli.js setup

echo.
echo  Done! Next step:
echo    - double-click desktop "xianyu-stakeout-console" for the web UI
echo    - or "xianyu-stakeout-background monitor" for silent mode
echo.
pause
exit /b 0

:TRY
if exist "%~1" set "NODE_EXE=%~1"
exit /b 0
