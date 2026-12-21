Option Explicit
' ============================================================================
'  Resident launcher / watchdog for the AC subsystem backend.
'  - Runs node hidden (no console window to close by accident).
'  - Auto-restarts the service if it crashes (max 5 rapid restarts).
'  - Refuses to start a second copy (two launchers would fight for the port).
'  - Opens the kiosk screen when "kiosk.on" exists (auto-start + dashboard).
'  - Exits cleanly when server\stop.flag exists (created by stop.bat).
'  ASCII-only on purpose. Project root is passed as argument 1 so this
'  file stays valid after the project is copied to another machine.
' ============================================================================
Dim fso, sh, root, flag, runs, started, kioskFlag, kioskUrl, f
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

If WScript.Arguments.Count < 1 Then WScript.Quit 1
root = WScript.Arguments(0)
If Right(root, 1) = "\" Then root = Left(root, Len(root) - 1)
sh.CurrentDirectory = root

' only one launcher may run: a second one would spawn a second node process
If AnotherLauncher() Then WScript.Quit 0

flag = root & "\server\stop.flag"

' clear a leftover stop flag from a previous stop.bat
If fso.FileExists(flag) Then fso.DeleteFile flag

' optional: open the dashboard fullscreen (flag written by install-autostart.bat)
kioskFlag = root & "\kiosk.on"
If fso.FileExists(kioskFlag) Then
    kioskUrl = ""
    On Error Resume Next
    Set f = fso.OpenTextFile(kioskFlag, 1)
    If Err.Number = 0 Then kioskUrl = Trim(f.ReadLine)
    On Error GoTo 0
    If kioskUrl = "" Then kioskUrl = "http://127.0.0.1:8080/"
    sh.Run "wscript.exe //nologo """ & root & "\runtime\kiosk.vbs"" """ & root & """ """ & kioskUrl & """", 0, False
End If

runs = 0
Do While True
    If fso.FileExists(flag) Then
        fso.DeleteFile flag
        Exit Do
    End If
    started = Now
    sh.Run """runtime\node-win-x64\node.exe"" server\src\index.js", 0, True
    ' a run longer than 60s means the service was healthy: reset the counter
    If DateDiff("s", started, Now) > 60 Then runs = 0
    runs = runs + 1
    If runs >= 5 Then Exit Do   ' config error: stop thrashing
    WScript.Sleep 3000
Loop

' ---------------------------------------------------------------------------

Function AnotherLauncher()
    Dim svc, list, p, n
    AnotherLauncher = False
    On Error Resume Next
    Set svc = GetObject("winmgmts:\\.\root\cimv2")
    Set list = svc.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name='wscript.exe'")
    n = 0
    For Each p In list
        If InStr(1, LCase(p.CommandLine & ""), "launcher.vbs", 1) > 0 Then n = n + 1
    Next
    If Err.Number <> 0 Then n = 0
    Err.Clear
    On Error GoTo 0
    If n > 1 Then AnotherLauncher = True
End Function
