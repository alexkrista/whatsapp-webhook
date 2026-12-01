$ErrorActionPreference="Stop"
$scriptPath=Join-Path $PSScriptRoot "..\tools\repair-innovatint-history-autostart.ps1"
$script=Get-Content -LiteralPath $scriptPath -Raw -Encoding UTF8
$tokens=$null;$errors=$null
[void][Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors)
if ($errors.Count -gt 0) {
  $errors|Format-List
  throw "Repair script syntax invalid"
}
foreach ($text in @(
  "KRISTINE Innovatint History Sync","connection.key","ConvertTo-SecureString",
  "HistorySync","-Mode Once","Mode -eq 'Once'", "PT1M",
  "PT12H15M","TASK_LOGON_INTERACTIVE_TOKEN",
  "RegisterTaskDefinition","NoImmediateSync","Mode\s+Watch"
)) {
  if (-not $script.Contains($text)) {throw "Safeguard or behaviour missing: $text"}
}
# Testen der Task-Scheduler-COM-Einstellungen, OHNE einen Task zu installieren
# oder eine echte Mischmaschine zu kontaktieren.
$schedule=New-Object -ComObject "Schedule.Service"
$schedule.Connect()
$task=$schedule.NewTask(0)
$task.Principal.UserId=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$task.Principal.LogonType=3
$task.Settings.StartWhenAvailable=$true
$task.Settings.MultipleInstances=2
$task.Settings.ExecutionTimeLimit="PT30M"
$task.Settings.RestartCount=3
$task.Settings.RestartInterval="PT1M"
$trigger=$task.Triggers.Create(2)
$trigger.StartBoundary=(Get-Date -Hour 6 -Minute 15 -Second 0).ToString("s")
$trigger.DaysInterval=1
$trigger.Repetition.Interval="PT1M"
$trigger.Repetition.Duration="PT12H15M"
$trigger.Enabled=$true
$login=$task.Triggers.Create(9)
$login.UserId=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$login.Delay="PT20S"
$login.Enabled=$true
$action=$task.Actions.Create(0)
# Exercise the exact launcher from the installer with an isolated dummy worker.
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath,[ref]$tokens,[ref]$errors)
foreach ($name in @("Install-WindowlessLauncher","Set-WindowlessAction")) {
    $functionAst = $ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
    . ([ScriptBlock]::Create($functionAst.Extent.Text))
}
$root = Join-Path $env:TEMP ("KRISTINE Mischhistorie Test " + [guid]::NewGuid().ToString("N"))
[void][IO.Directory]::CreateDirectory($root)
$windowlessHost = Join-Path $env:WINDIR "System32\wscript.exe"
$launcher = Join-Path $root "HistorySync-OhneFenster.vbs"
$launcherArgs = '//B //NoLogo "' + $launcher + '"'
try {
    $workerContent = @'
param($Mode)
Add-Type -Name MixWindowTest -Namespace KRISTINE -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern System.IntPtr GetConsoleWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsWindowVisible(System.IntPtr window);
"@
if ($Mode -ne "Once") {exit 7}
if ([KRISTINE.MixWindowTest]::IsWindowVisible([KRISTINE.MixWindowTest]::GetConsoleWindow())) {exit 9}
exit 29
'@
    Set-Content -LiteralPath (Join-Path $root "innovatint-order-history-worker.ps1") -Value $workerContent -Encoding UTF8
    Install-WindowlessLauncher
    Install-WindowlessLauncher
    Set-WindowlessAction $action
    $action.WorkingDirectory = $root
    $probe = Start-Process -FilePath $action.Path -ArgumentList $action.Arguments -WorkingDirectory $root -Wait -PassThru
    if ($probe.ExitCode -ne 29) {throw "Worker was visible, received other arguments, or exit code was lost: $($probe.ExitCode)"}
} finally {Remove-Item -LiteralPath $root -Recurse -Force}
$taskXml=[string]$task.XmlText
Write-Output ("Task XML (read-only test): " + $taskXml.Substring(0,[Math]::Min(3500,$taskXml.Length)))
if ($taskXml -notmatch "PT12H15M" -or $taskXml -notmatch "PT1M" -or $taskXml -notmatch "LogonTrigger" -or $taskXml -notmatch "ScheduleByDay") {
  throw "Task Scheduler did not produce expected daily/logon XML"
}
if ($taskXml -notmatch "InteractiveToken") {throw "Task must execute as currently logged-on user (DPAPI)"}
Write-Output "HistorySync repair COM schedule verified: no task installed; no live data used"

# A disposable task exercises the update itself, including the SID stored by Windows.
$fixtureRoot = Join-Path $env:TEMP ("HistoryTaskOwner-" + [guid]::NewGuid().ToString("N"))
$fixtureName = "KRISTINE-Test-" + [guid]::NewGuid().ToString("N")
$previousLocalData = $env:LOCALAPPDATA
$registeredFixture = $false
try {
    $env:LOCALAPPDATA = $fixtureRoot
    $workDir = Join-Path $fixtureRoot "KRISTINE\HistorySync"
    [void][IO.Directory]::CreateDirectory($workDir)
    $workerPath = Join-Path $workDir "innovatint-order-history-worker.ps1"
    [IO.File]::WriteAllText($workerPath, "exit 0")
    $installer = Join-Path $fixtureRoot "repair.ps1"
    $fixtureScript = $script.Replace('$taskName = "KRISTINE Innovatint History Sync"', ('$taskName = "' + $fixtureName + '"'))
    if ($script -eq $fixtureScript) {throw "Test isolation failed"}
    [IO.File]::WriteAllText($installer, $fixtureScript)
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited
    $oldAction = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe") -WorkingDirectory $workDir -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $workerPath + '" -Mode Once')
    $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddDays(7))
    $null = Register-ScheduledTask -TaskName $fixtureName -Action $oldAction -Trigger $trigger -Principal $principal
    $registeredFixture = $true
    $before = [xml](Export-ScheduledTask -TaskName $fixtureName)
    & $installer -NurFenster
    $after = [xml](Export-ScheduledTask -TaskName $fixtureName)
    if ($before.Task.Triggers.OuterXml -ne $after.Task.Triggers.OuterXml -or
        $after.Task.Principals.Principal.UserId -ne $identity.User.Value -or
        $after.Task.Principals.Principal.LogonType -ne "InteractiveToken" -or
        $after.Task.Actions.Exec.Command -ne $windowlessHost) {throw "Owner, logon type, trigger or launcher mismatch after update"}
} finally {
    $env:LOCALAPPDATA = $previousLocalData
    if ($registeredFixture) { Unregister-ScheduledTask -TaskName $fixtureName -Confirm:$false }
    if (Test-Path -LiteralPath $fixtureRoot) {Remove-Item -LiteralPath $fixtureRoot -Recurse -Force}
}
