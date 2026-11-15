' ============================================================
' xianyu-stakeout - start-background.vbs
' Double-click: starts the monitor in the background, NO window.
' (Keep this file ASCII-only: VBScript does not handle UTF-8.)
' ============================================================
Option Explicit

Dim fso, sh, rootDir, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

' Root = parent of scripts/
rootDir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

' 1) Node.js present?
code = sh.Run("cmd /c node -v >nul 2>&1", 0, True)
If code <> 0 Then
  MsgBox "Node.js not found. Please install Node.js 20 or newer from https://nodejs.org , then run this again.", 48, "xianyu-stakeout"
  WScript.Quit 1
End If

' 2) First run: install dependencies silently (one-time, ~1 min)
If Not fso.FolderExists(rootDir & "\node_modules") Then
  If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
  code = sh.Run("cmd /c cd /d """ & rootDir & """ && npm install --no-audit --no-fund >> logs\install.log 2>&1", 0, True)
  If code <> 0 Then
    MsgBox "npm install failed. See logs\install.log for details.", 48, "xianyu-stakeout"
    WScript.Quit 1
  End If
End If

' 3) Launch scheduler hidden (window style 0). Scheduler has a
'    single-instance lock, so double-launching is safe.
If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
sh.Run "cmd /c cd /d """ & rootDir & """ && node bin\cli.js watch >> logs\background.log 2>&1", 0, False
