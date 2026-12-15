param(
  [string]$NodePath = (Get-Command node -ErrorAction Stop).Source,
  [string]$CliPath = (Resolve-Path (Join-Path $PSScriptRoot '..\packages\cli\bin\t3ct.mjs')).Path,
  [string]$ServiceDir = (Join-Path $env:USERPROFILE '.t3ct-service'),
  [string]$TaskName = 'T3CT-Online'
)

New-Item -ItemType Directory -Force -Path $ServiceDir | Out-Null
$vbsPath = Join-Path $ServiceDir 't3ct-online-hidden.vbs'
$logPath = Join-Path $ServiceDir 't3ct-online.log'

$vbs = @"
Option Explicit
Dim shell, env, cmd, exitCode, startedAt, elapsed, backoffMs
Set shell = CreateObject("WScript.Shell")
Set env = shell.Environment("Process")
env("T3CT_LOG") = "$logPath"

cmd = """$NodePath"" ""$CliPath"" online"
backoffMs = 5000

Do
    startedAt = Timer
    exitCode = shell.Run(cmd, 0, True)
    If exitCode = 0 Then Exit Do
    elapsed = Timer - startedAt
    If elapsed < 0 Then elapsed = elapsed + 86400
    If elapsed >= 60 Then
        backoffMs = 5000
    Else
        backoffMs = backoffMs * 2
        If backoffMs > 30000 Then backoffMs = 30000
    End If
    WScript.Sleep backoffMs
Loop
"@

Set-Content -Path $vbsPath -Value $vbs -Encoding ASCII
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$vbsPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 365)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Installed and started scheduled task '$TaskName' ($vbsPath)"
