param([switch]$CheckOnly, [switch]$NoImmediateSync, [switch]$NurFenster)

# Repair for the ORIGINAL Innovatint history worker, NOT the Zebra label bridge.
# Run in a NORMAL PowerShell window as the user who operates Innovatint
# (usually LG). This task uses that user's existing DPAPI-encrypted token.
$ErrorActionPreference = "Stop"
$taskName = "KRISTINE Innovatint History Sync"
$root = Join-Path $env:LOCALAPPDATA "KRISTINE\HistorySync"
$worker = Join-Path $root "innovatint-order-history-worker.ps1"
$connection = Join-Path $root "connection.json"
$encryptedKey = Join-Path $root "connection.key"
$statusFile = Join-Path $root "Status.txt"
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name

Write-Host "KRISTINE | Mischhistorie - dauerhaften Autostart pruefen" -ForegroundColor Cyan
Write-Host "Windows-Benutzer: $account"
Write-Host "HistorySync-Ordner: $root"

# wscript is a Windows GUI host. Starting PowerShell inside it with window style
# 0 also prevents the initial console window from taking focus on every trigger.
$powerShellHost = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
$windowlessHost = Join-Path $env:WINDIR "System32\wscript.exe"
$launcher = Join-Path $root "HistorySync-OhneFenster.vbs"
$launcherArgs = '//B //NoLogo "' + $launcher + '"'
$workerArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $worker + '" -Mode Once'

function Install-WindowlessLauncher {
    if (-not (Test-Path -LiteralPath $windowlessHost -PathType Leaf)) { throw "Windows Script Host fehlt." }
    $source = @'
Option Explicit
Dim shell, fs, folder, executable, arguments, quote, environment
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
folder = fs.GetParentFolderName(WScript.ScriptFullName)
quote = Chr(34)
executable = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
If WScript.Arguments.Count = 0 Then
    Set environment = shell.Environment("Process")
    environment("KRISTINE_HISTORY_WORKER") = fs.BuildPath(folder, "innovatint-order-history-worker.ps1")
    arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & quote & "%KRISTINE_HISTORY_WORKER%" & quote & " -Mode Once"
ElseIf WScript.Arguments.Count = 1 Then
    If WScript.Arguments(0) <> "Selbsttest" Then WScript.Quit 2
    arguments = "-NoProfile -NonInteractive -Command " & quote & "exit 37" & quote
Else
    WScript.Quit 2
End If
WScript.Quit shell.Run(quote & executable & quote & " " & arguments, 0, True)
'@
    $temp = Join-Path $root ("HistorySync-" + [guid]::NewGuid().ToString("N") + ".vbs")
    try {
        [IO.File]::WriteAllText($temp, $source, [Text.Encoding]::Unicode)
        $probe = Start-Process -FilePath $windowlessHost -ArgumentList ('//B //NoLogo "' + $temp + '" Selbsttest') -Wait -PassThru
        if ($probe.ExitCode -ne 37) { throw "Der fensterlose Start ist auf diesem PC nicht verfuegbar. Der Zeitplan wurde nicht geaendert." }
        if ([IO.File]::Exists($launcher)) {
            if ([IO.File]::ReadAllText($launcher) -cne $source) { [IO.File]::Replace($temp, $launcher, ($temp + ".bak")) }
        } else { [IO.File]::Move($temp, $launcher) }
    } finally { foreach ($file in @($temp, ($temp + ".bak"))) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } } }
}

function Set-WindowlessAction($action) {
    $action.Path = $windowlessHost
    $action.Arguments = $launcherArgs
}

if ($NurFenster) {
    if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { throw "Kein Mischhistorien-Worker unter diesem Benutzer. Bitte am Misch-PC als LG ausfuehren." }
    $service = New-Object -ComObject "Schedule.Service"
    $service.Connect()
    $folder = $service.GetFolder("\")
    try { $task = $folder.GetTask("\$taskName") } catch { throw "Die Minutenaufgabe '$taskName' wurde hier nicht gefunden." }
    $definition = $task.Definition
    $principal = $definition.Principal
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $owner = [string]$principal.UserId
    if ($owner -ne $sid) { $owner = (New-Object Security.Principal.NTAccount($owner)).Translate([Security.Principal.SecurityIdentifier]).Value }
    if ($owner -ne $sid -or $principal.LogonType -ne 3 -or $principal.RunLevel -ne 0 -or $definition.Actions.Count -ne 1) {
        throw "Die vorhandene Aufgabe entspricht nicht der persoenlichen KRISTINE-Mischhistorie."
    }
    $action = $definition.Actions.Item(1)
    $usual = $action.Type -eq 0 -and $action.Path -eq $powerShellHost -and $action.Arguments -eq $workerArgs
    $installed = $action.Type -eq 0 -and $action.Path -eq $windowlessHost -and $action.Arguments -eq $launcherArgs
    if (-not ($usual -or $installed)) { throw "Die Aufgabe verwendet einen anderen Programmstart. Keine Aenderung." }
    Install-WindowlessLauncher
    if (-not $installed) {
        # An unqualified display name can be resolved to a different local account.
        # Pass the original SID explicitly and retain every trigger and setting.
        $actionParams = @{Execute=$windowlessHost; Argument=$launcherArgs}
        if ($action.WorkingDirectory) { $actionParams.WorkingDirectory = $action.WorkingDirectory }
        $targetAction = New-ScheduledTaskAction @actionParams
        $targetPrincipal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
        $null = Set-ScheduledTask -TaskPath "\" -TaskName $taskName -Action $targetAction -Principal $targetPrincipal -ErrorAction Stop
    }
    $savedTask = $folder.GetTask("\$taskName")
    $readback = $savedTask.Definition.Actions.Item(1)
    $savedXml = [xml]$savedTask.Xml
    if ($readback.Path -ne $windowlessHost -or $readback.Arguments -ne $launcherArgs -or
        [string]$savedXml.Task.Principals.Principal.UserId -ne $sid -or
        $savedTask.Definition.Principal.LogonType -ne 3 -or $savedTask.Definition.Principal.RunLevel -ne 0) {
        throw "Fensterloser Start mit dem urspruenglichen Windows-Konto konnte nicht bestaetigt werden."
    }
    Write-Host "Fertig. Die Mischhistorie startet ab der naechsten Runde im Hintergrund." -ForegroundColor Green
    return
}

foreach ($file in @($worker,$connection,$encryptedKey)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "HistorySync fehlt: $file. Erstinstallation muss unter dem bisherigen Misch-PC-Benutzer erfolgen. Keine bestehenden Dateien werden geloescht."
    }
}

# Sicherstellen, dass der aktuelle Windows-Benutzer denselben DPAPI-Schluessel
# lesen kann wie der vorhandene Worker. Token niemals anzeigen oder versenden.
try {
    $keyText = (Get-Content -LiteralPath $encryptedKey -Raw).Trim()
    $verifyKey = ConvertTo-SecureString $keyText -ErrorAction Stop
    if (-not $verifyKey -or $verifyKey.Length -lt 16) { throw "Schluessel unvollstaendig" }
} catch {
    throw "Der verschluesselte HistorySync-Schluessel gehoert zu einem anderen Windows-Benutzer. Nicht als anderer Administrator ausfuehren; bitte als bisheriger Misch-PC-Benutzer LG anmelden."
}
$config = Get-Content -LiteralPath $connection -Raw -Encoding UTF8 | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace([string]$config.url) -or
    -not ([string]$config.url).StartsWith("https://") -or
    [string]::IsNullOrWhiteSpace([string]$config.machine)) {
    throw "HistorySync-Verbindung unvollstaendig. Keine Aenderung."
}
$code = Get-Content -LiteralPath $worker -Raw -Encoding UTF8
if ($code -notmatch "function Sync-Once" -or $code -notmatch "Mode -eq 'Once'") {
    throw "HistorySync-Worker nicht erkannt. Keine Aenderung."
}

$service = New-Object -ComObject "Schedule.Service"
$service.Connect()
$taskFolder = $service.GetFolder("\")
if ($CheckOnly) {
    try {
        $existing = $taskFolder.GetTask("\$taskName")
        Write-Host ("Task: " + $existing.Name + " | State: " + $existing.State)
        Write-Host ("Letzter Start: " + $existing.LastRunTime + " | Ergebnis: " + $existing.LastTaskResult)
    } catch { Write-Host "Noch kein dauerhaft geplanter Task eingerichtet." }
    if (Test-Path -LiteralPath $statusFile) {
        Get-Content -LiteralPath $statusFile -Tail 3
    }
    exit 0
}

$definition = $service.NewTask(0)
$definition.RegistrationInfo.Author = $account
$definition.RegistrationInfo.Description = "KRISTINE Mischhistorie: jede Minute waehrend der Arbeitszeit nach Innovatint schauen; fehlende Mischungen ohne doppelten Lagerabgang nachholen."
$definition.Principal.UserId = $account
$definition.Principal.LogonType = 3  # TASK_LOGON_INTERACTIVE_TOKEN: ohne Kennwort, unter LG
$definition.Principal.RunLevel = 0   # Kein Administrator erforderlich
$definition.Settings.Enabled = $true
$definition.Settings.StartWhenAvailable = $true
$definition.Settings.DisallowStartIfOnBatteries = $false
$definition.Settings.StopIfGoingOnBatteries = $false
$definition.Settings.AllowDemandStart = $true
$definition.Settings.MultipleInstances = 2  # TASK_INSTANCES_IGNORE_NEW
$definition.Settings.ExecutionTimeLimit = "PT30M"
$definition.Settings.RestartCount = 3
$definition.Settings.RestartInterval = "PT1M"

# 06:15-18:30, taeglich alle 60 Sekunden. Im Gegensatz zum alten HKCU\Run
# startet Windows fuer jede Runde einen frischen Worker: kein verlorener
# Dauerprozess nach Neustart/Crash/Abmeldung.
$daily = $definition.Triggers.Create(2)  # TASK_TRIGGER_DAILY
$daily.StartBoundary = (Get-Date -Hour 6 -Minute 15 -Second 0).ToString("s")
$daily.DaysInterval = 1
$daily.Repetition.Interval = "PT1M"
$daily.Repetition.Duration = "PT12H15M"
$daily.Repetition.StopAtDurationEnd = $false
$daily.Enabled = $true

# Nach interaktiver Windows-Anmeldung eine sofortige Nachholrunde ausfuehren.
$logon = $definition.Triggers.Create(9)  # TASK_TRIGGER_LOGON
$logon.UserId = $account
$logon.Delay = "PT20S"
$logon.Enabled = $true

$action = $definition.Actions.Create(0)  # TASK_ACTION_EXEC
Install-WindowlessLauncher
Set-WindowlessAction $action
$action.WorkingDirectory = $root

# Bestehenden Task dieses Namens aktualisieren, ohne Historie/Token/State zu aendern.
$registered = $taskFolder.RegisterTaskDefinition(
    $taskName, $definition, 6, $account, $null, 3, $null
)
Write-Host "AUTOSTART eingerichtet: alle 60 Sekunden von 06:15 bis 18:30 und bei LG-Anmeldung." -ForegroundColor Green
Write-Host "Eingesetzter Task: $($registered.Name)"
Write-Host "Daten, Token und bereits importierte Mischungen wurden NICHT geloescht."

# Nur den frueheren reinen Dauerlauf-Autostart entfernen, wenn er zu
# diesem exakten Worker gehoert. So kaempfen nicht 2 Autostarts gegeneinander.
$run = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
try {
    $legacy = (Get-ItemProperty -Path $run -Name "KRISTINEHistorySync" -ErrorAction SilentlyContinue).KRISTINEHistorySync
    if ($legacy -and $legacy.IndexOf($worker,[StringComparison]::OrdinalIgnoreCase) -ge 0 -and
        $legacy -match "\-Mode\s+Watch") {
        Remove-ItemProperty -Path $run -Name "KRISTINEHistorySync" -ErrorAction Stop
        Write-Host "Alten nur bei Anmeldung gestarteten Dauerlauf-Autostart ersetzt."
    }
} catch {
    Write-Warning ("Alten Run-Autostart nicht entfernt: " + $_.Exception.Message)
}

# Fruehere Watch-Dauerprozesse mit demselben Mutex wuerden die neuen
# minuetlichen Einmallaeufe blockieren. Nur exakt den eigenen alten Worker
# beenden, niemals Innovatint, Zebra, Waage oder fremde PowerShell-Fenster.
try {
    $watchers = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $commandLine = [string]$_.CommandLine
            $_.ProcessId -ne $PID -and
            $commandLine.IndexOf($worker,[StringComparison]::OrdinalIgnoreCase) -ge 0 -and
            $commandLine -match "(?i)\-Mode\s+Watch"
        })
    foreach ($watch in $watchers) {
        Stop-Process -Id $watch.ProcessId -Force -ErrorAction Stop
        Write-Host "Alten HistorySync-Dauerlauf ersetzt (PID $($watch.ProcessId))."
    }
} catch {
    Write-Warning ("Alter Watch-Prozess konnte nicht beendet werden: " + $_.Exception.Message)
}

# Nach der Planung genau EINEN realen Nachhol-Check ausfuehren.
# Der Worker sendet nur neue, eindeutige Misch-History-Eintraege.
# Alle Lager-Abgaenge erfolgen erst nach manueller Zuordnung in KRISTINE.
if (-not $NoImmediateSync) {
    Write-Host "HEUTIGE MISCHUNGEN NACHHOLEN:" -ForegroundColor Cyan
    $sync = Start-Process -FilePath $windowlessHost -ArgumentList $launcherArgs -WorkingDirectory $root -Wait -PassThru
    if ($sync.ExitCode -ne 0) {
        Write-Warning "Einmalige HistorySync-Runde fehlgeschlagen; Task bleibt installiert."
    }
}
if (Test-Path -LiteralPath $statusFile) {
    Write-Host "Letzte HistorySync-Meldung:"
    Get-Content -LiteralPath $statusFile -Tail 2
}
Write-Host "Danach KRISTINE > Mischungen > Neu laden."
