Option Explicit
' ============================================================================
'  Kiosk screen launcher.
'  Waits until the local dashboard answers, then opens Edge in fullscreen
'  kiosk mode. Started by launcher.vbs, and only when "kiosk.on" exists in
'  the project root (written by install-autostart.bat).
'  Args: 1 = project root, 2 = dashboard URL
'  ASCII-only on purpose.
' ============================================================================
Dim sh, fso, root, url

If WScript.Arguments.Count < 2 Then WScript.Quit 1
root = WScript.Arguments(0)
url = WScript.Arguments(1)

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

WaitForServer url, 180

Dim edge, started, tries
edge = FindEdge()

If edge = "" Then
    KLog root, "Edge not found - opening the default browser instead"
    sh.Run url, 1, False
Else
    tries = 0
    Do
        started = Now
        sh.Run """" & edge & """" & " --kiosk """ & url & """" & _
               " --edge-kiosk-type=fullscreen --no-first-run --no-default-browser-check" & _
               " --user-data-dir=""" & ProfileDir() & """", 1, True
        tries = tries + 1
        ' closed/crashed within 20 s = start-up problem, retry (max 3).
        ' A later close (operator pressed Alt+F4) is respected, no relaunch.
        If DateDiff("s", started, Now) > 20 Then Exit Do
        WScript.Sleep 5000
    Loop While tries < 3
    KLog root, "kiosk window closed"
End If

' ---------------------------------------------------------------------------

Sub WaitForServer(u, maxSeconds)
    Dim waited
    waited = 0
    Do While waited < maxSeconds
        If HttpOk(u) Then Exit Sub
        WScript.Sleep 2000
        waited = waited + 2
    Loop
    KLog root, "dashboard not reachable after " & maxSeconds & " s - opening anyway"
End Sub

Function HttpOk(u)
    Dim x
    HttpOk = False
    On Error Resume Next
    Set x = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    x.setTimeouts 2000, 2000, 3000, 3000
    x.open "GET", u, False
    x.send
    If Err.Number = 0 Then HttpOk = True
    Err.Clear
    On Error GoTo 0
End Function

Function FindEdge()
    Dim cand, i, p
    FindEdge = ""
    cand = Array( _
        sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe", _
        sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe", _
        sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Microsoft\Edge\Application\msedge.exe")
    For i = 0 To UBound(cand)
        If fso.FileExists(cand(i)) Then
            FindEdge = cand(i)
            Exit Function
        End If
    Next
    On Error Resume Next
    p = sh.RegRead("HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe\")
    If Err.Number = 0 Then
        p = Replace(p, """", "")
        If fso.FileExists(p) Then FindEdge = p
    End If
    Err.Clear
    On Error GoTo 0
End Function

Function ProfileDir()
    Dim d
    d = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\HVAC-Kiosk"
    If Not fso.FolderExists(d) Then
        On Error Resume Next
        fso.CreateFolder d
        On Error GoTo 0
    End If
    ProfileDir = d
End Function

Sub KLog(r, msg)
    Dim f, dir
    On Error Resume Next
    dir = r & "\server\logs"
    If Not fso.FolderExists(dir) Then fso.CreateFolder dir
    Set f = fso.OpenTextFile(dir & "\kiosk.log", 8, True)
    f.WriteLine Now & "  " & msg
    f.Close
    On Error GoTo 0
End Sub
