<#
  HVAC AC subsystem - Windows logon auto-start helper.

  ASCII only on purpose: a .ps1 saved with non-ASCII text can be parsed
  differently under a non-UTF8 code page and fail on site.

  Called by install-autostart.bat / uninstall-autostart.bat:
    install          backend service + fullscreen dashboard (kiosk)
    install-service  backend service only
    uninstall        remove everything
    status           print what is currently registered

  Registration uses Task Scheduler (task name HVAC-AC-Server, trigger = at
  logon of the current user, 10 s delay). If the machine policy forbids
  creating tasks for a non-elevated user, it falls back to a shortcut in the
  user's Startup folder - same effect, same launcher.
#>
param(
  [ValidateSet('install', 'install-service', 'uninstall', 'status')]
  [string]$Mode = 'status',
  [string]$TaskName = 'HVAC-AC-Server'
)

$ErrorActionPreference = 'Stop'

$root      = Split-Path -Parent $PSScriptRoot
$vbs       = Join-Path $root 'runtime\launcher.vbs'
$kioskFlag = Join-Path $root 'kiosk.on'
$url       = 'http://127.0.0.1:8080/'
$startup   = [Environment]::GetFolderPath('Startup')
$lnk       = Join-Path $startup 'HVAC-AC-Server.lnk'

function Get-TaskState {
  try { return (Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop) } catch { return $null }
}

function Register-Task {
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' `
    -Argument ('//nologo "' + $vbs + '" "' + $root + '"') -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  try { $trigger.Delay = 'PT10S' } catch { }
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero)
  $principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) `
    -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal `
    -Description 'HVAC AC subsystem resident backend (auto start at logon)' -Force | Out-Null
}

function Register-Shortcut {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($lnk)
  $s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $s.Arguments = '//nologo "' + $vbs + '" "' + $root + '"'
  $s.WorkingDirectory = $root
  $s.WindowStyle = 7
  $s.Description = 'HVAC AC subsystem resident backend'
  $s.Save()
}

function Test-ServiceRunning {
  try {
    $p = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object { $_.CommandLine -like '*server*src*index.js*' })
    return ($p.Count -gt 0)
  } catch { return $false }
}

function Show-Status {
  if ($null -ne (Get-TaskState)) { Write-Host '  Scheduled task    : ON' }
  else { Write-Host '  Scheduled task    : off' }
  if (Test-Path $lnk) { Write-Host '  Startup shortcut  : ON' } else { Write-Host '  Startup shortcut  : off' }
  if (Test-Path $kioskFlag) { Write-Host '  Kiosk fullscreen  : ON' } else { Write-Host '  Kiosk fullscreen  : off' }
  if (Test-ServiceRunning) { Write-Host '  Service right now : running' } else { Write-Host '  Service right now : stopped' }
}

function Invoke-Install {
  param([bool]$WithKiosk)

  if (-not (Test-Path $vbs)) {
    Write-Host ('  [ERROR] launcher.vbs not found: ' + $vbs)
    return
  }

  $how = 'scheduled task'
  try {
    Register-Task
    if (Test-Path $lnk) { Remove-Item $lnk -Force }
  } catch {
    $why = $_.Exception.Message
    Write-Host ('  [WARN] Task Scheduler refused the task: ' + $why)
    Write-Host '         Falling back to the Startup folder (works without admin).'
    Register-Shortcut
    $how = 'Startup folder shortcut'
  }

  if ($WithKiosk) {
    Set-Content -Path $kioskFlag -Value $url -Encoding ASCII
  } elseif (Test-Path $kioskFlag) {
    Remove-Item $kioskFlag -Force
  }

  Write-Host ''
  Write-Host ('  Auto start registered via ' + $how + '.')
  Write-Host ('  Starts at logon: ' + $vbs)
  if ($WithKiosk) {
    Write-Host ('  Kiosk          : Edge fullscreen -> ' + $url)
  } else {
    Write-Host '  Kiosk          : off (open the dashboard yourself)'
  }
  Write-Host ''
  Write-Host '  Takes effect at the NEXT logon / reboot.'
  Write-Host '  The machine must log in automatically (no password prompt),'
  Write-Host '  otherwise nothing is started.'
}

function Invoke-Uninstall {
  if ($null -ne (Get-TaskState)) {
    try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false | Out-Null }
    catch { schtasks /delete /tn $TaskName /f | Out-Null }
    Write-Host '  Scheduled task removed.'
  } else {
    Write-Host '  Scheduled task was not registered.'
  }
  if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host '  Startup shortcut removed.' }
  if (Test-Path $kioskFlag) { Remove-Item $kioskFlag -Force; Write-Host '  Kiosk flag removed.' }
  Write-Host ''
  Write-Host '  Auto start is now OFF.'
  Write-Host '  The service keeps running until stop.bat or the next reboot.'
}

switch ($Mode) {
  'status'         { Show-Status }
  'install'        { Invoke-Install -WithKiosk $true }
  'install-service' { Invoke-Install -WithKiosk $false }
  'uninstall'      { Invoke-Uninstall }
}
