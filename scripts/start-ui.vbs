' ============================================================
' xianyu-stakeout - start-ui.vbs
' Double-click: starts the local web console (hidden) and opens
' your default browser at http://localhost:3000
' (Keep this file ASCII-only: VBScript does not handle UTF-8.)
' ============================================================
Option Explicit

Dim fso, sh, rootDir, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

rootDir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

' 1) Node.js present?
code = sh.Run("cmd /c node -v >nul 2>&1", 0, True)
If code <> 0 Then
  MsgBox "Node.js not found. Please install Node.js 20 or newer from https://nodejs.org , then run this again.", 48, "xianyu-stakeout"
  WScript.Quit 1
End If

' 2) First run: install dependencies silently (one-time)
If Not fso.FolderExists(rootDir & "\node_modules") Then
  If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
  code = sh.Run("cmd /c cd /d """ & rootDir & """ && npm install --no-audit --no-fund >> logs\install.log 2>&1", 0, True)
  If code <> 0 Then
    MsgBox "npm install failed. See logs\install.log for details.", 48, "xianyu-stakeout"
    WScript.Quit 1
  End If
End If

' 3) Start web console hidden (already-running instance exits itself, safe to double-click again)
If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
sh.Run "cmd /c cd /d """ & rootDir & """ && node src\ui-server.js >> logs\ui-server.log 2>&1", 0, False

' 4) Open default browser
WScript.Sleep 1800
sh.Run "cmd /c start """" http://localhost:3000", 0, False
