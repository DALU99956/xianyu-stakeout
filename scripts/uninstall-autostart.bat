@echo off
REM ============================================================
REM  xianyu-stakeout - uninstall-autostart.bat
REM  Removes the startup shortcut. Does NOT stop the current run
REM  (use stop-background.bat for that).
REM ============================================================
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\xianyu-stakeout.lnk"

if exist "%LNK%" (
  del "%LNK%"
  echo  [OK] Autostart removed. The monitor will NOT start at boot anymore.
) else (
  echo  [i] Autostart was not installed, nothing to do.
)
echo.
pause
