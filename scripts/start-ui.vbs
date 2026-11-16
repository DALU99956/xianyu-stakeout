' xianyu-stakeout - start-ui.vbs
' Double-click: starts the local web console (hidden) and opens the browser.
' Finds Node via PATH, then WorkBuddy's managed install (versions\current).
Option Explicit

Dim fso, sh, rootDir, nodeCmd, npmCmd, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

' Root = parent of scripts/ (portable across machines)
rootDir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
If Not fso.FolderExists(rootDir) Then
  MsgBox "Project folder not found: " & rootDir, 48, "xianyu-stakeout"
  WScript.Quit 1
End If

nodeCmd = FindNode()
If nodeCmd = "" Then
  MsgBox "Node.js not found. Install Node.js 20+ from https://nodejs.org", 48, "xianyu-stakeout"
  WScript.Quit 1
End If
If InStr(nodeCmd, "node.exe") > 0 Then
  npmCmd = """" & Replace(Replace(nodeCmd, """", ""), "node.exe", "npm.cmd") & """"
Else
  npmCmd = "npm"
End If

If Not fso.FolderExists(rootDir & "\node_modules") Then
  If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
  code = sh.Run("cmd /c cd /d """ & rootDir & """ && " & npmCmd & " install --no-audit --no-fund >> logs\install.log 2>&1", 0, True)
  If code <> 0 Then
    MsgBox "npm install failed. See logs\install.log", 48, "xianyu-stakeout"
    WScript.Quit 1
  End If
End If

If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
sh.Run "cmd /c cd /d """ & rootDir & """ && " & nodeCmd & " src\ui-server.js >> logs\ui-server.log 2>&1", 0, False
WScript.Sleep 1800
sh.Run "cmd /c start """" http://localhost:3000", 0, False

Function FindNode()
  Dim vDir, curFile, ts, ver, exe, fld, best
  If sh.Run("cmd /c node -v >nul 2>&1", 0, True) = 0 Then
    FindNode = "node"
    Exit Function
  End If
  vDir = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions"
  curFile = vDir & "\current"
  If fso.FileExists(curFile) Then
    Set ts = fso.OpenTextFile(curFile, 1)
    ver = Trim(ts.ReadAll)
    ts.Close
    exe = vDir & "\" & ver & "\node.exe"
    If fso.FileExists(exe) Then
      FindNode = """" & exe & """"
      Exit Function
    End If
  End If
  best = ""
  If fso.FolderExists(vDir) Then
    For Each fld In fso.GetFolder(vDir).SubFolders
      exe = fld.Path & "\node.exe"
      If fso.FileExists(exe) Then best = """" & exe & """"
    Next
  End If
  FindNode = best
End Function
