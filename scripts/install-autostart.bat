@echo off
REM ============================================================
REM  xianyu-stakeout - install-autostart.bat (double-click once)
REM  Adds a shortcut to the Windows Startup folder so the
REM  monitor starts silently every time Windows boots.
REM ============================================================
setlocal
set "VBS=%~dp0start-background.vbs"
set "ROOT=%~dp0.."
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\xianyu-stakeout.lnk"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut('%LNK%'); $sc.TargetPath = 'C:\Windows\System32\wscript.exe'; $sc.Arguments = '\"%VBS%\"'; $sc.WorkingDirectory = '%ROOT%'; $sc.Save()"

if exist "%LNK%" (
  echo  [OK] Autostart installed.
  echo       Shortcut: %LNK%
  echo       The monitor will start silently at next Windows boot.
) else (
  echo  [X] Failed to create shortcut.
)
echo.
pause
