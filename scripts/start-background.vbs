' xianyu-stakeout desktop launcher + watchdog
' Double-click = start background monitor (auto-restart on crash) + open web console.
' To STOP for good: use the console's stop button (writes data\watch.stop),
' or delete the stop file and close this script's wscript.exe process.
Option Explicit

Dim fso, sh, rootDir, nodeCmd, npmCmd, code, restarts, stopFile, t0
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

rootDir = "D:\workbyyd\xianyuxianmu\xianyu-stakeout"
stopFile = rootDir & "\data\watch.stop"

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

If Not fso.FileExists(rootDir & "\node_modules\.package-lock.json") Then
  If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")
  code = sh.Run("cmd /c cd /d """ & rootDir & """ && " & npmCmd & " install --no-audit --no-fund >> logs\install.log 2>&1", 0, True)
  If code <> 0 Then
    MsgBox "npm install failed. See logs\install.log", 48, "xianyu-stakeout"
    WScript.Quit 1
  End If
End If

If Not fso.FolderExists(rootDir & "\logs") Then fso.CreateFolder(rootDir & "\logs")

' 1. web console (self-exits if another instance already holds port 3000)
sh.Run "cmd /c cd /d """ & rootDir & """ && " & nodeCmd & " src\ui-server.js >> logs\ui-server.log 2>&1", 0, False
WScript.Sleep 1800

' 2. clear stale stop flag from a previous "stop" (starting again means run again)
If fso.FileExists(stopFile) Then fso.DeleteFile stopFile, True

' 3. open the console page
sh.Run "cmd /c start """" http://localhost:3000", 0, False

' 4. watchdog loop: run the scheduler in foreground (hidden); if it exits
'    unexpectedly, restart it. Console stop button writes data\watch.stop
'    BEFORE killing the process, so we see the flag and quit instead of restarting.
'    Idempotent: if a monitor is already running, do NOT start a second watchdog.
If Not MonitorAlive() Then
  restarts = 0
  Do While True
    If fso.FileExists(stopFile) Then Exit Do
    t0 = Timer
    sh.Run "cmd /c cd /d """ & rootDir & """ && " & nodeCmd & " bin\cli.js watch >> logs\watchdog.log 2>&1", 0, True
    If fso.FileExists(stopFile) Then Exit Do ' stopped intentionally from console
    ' fast-crash guard: if it died within 10s, wait longer before retrying
    restarts = restarts + 1
    If (Timer - t0) < 10 Or (restarts Mod 5) = 0 Then
      WScript.Sleep 60000
    Else
      WScript.Sleep 5000
    End If
  Loop
End If

Function MonitorAlive()
  Dim lockPid, wmi, procs, ts
  MonitorAlive = False
  If Not fso.FileExists(rootDir & "\data\watch.lock") Then Exit Function
  Set ts = fso.OpenTextFile(rootDir & "\data\watch.lock", 1)
  lockPid = Trim(ts.ReadAll)
  ts.Close
  If Not IsNumeric(lockPid) Then Exit Function
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId=" & lockPid)
  If procs.Count > 0 Then MonitorAlive = True
End Function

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
