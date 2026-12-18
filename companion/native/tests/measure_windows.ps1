# SPDX-License-Identifier: MIT
#requires -Version 5.1
<#
.SYNOPSIS
Measures five fresh Companion 0.6.0 processes using the native --benchmark handshake.
.DESCRIPTION
No desktop automation, registry edits, input injection, profile deletion, or
normal-user profile access. Each process receives a new GUID-scoped QA profile.
The default is five runs with three seconds of settling and 60 seconds of idle
sampling each. Native startup_ms measures application UI initialization, not
Windows loader time. Working set, private committed bytes and the distinct
private working set counter are preserved as raw samples. Use only after the
other Windows QA operator has handed off the machine; this script does not
silence or terminate other applications.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ApplicationPath,
    [string]$ReportPath,
    [string]$ProfileRoot,
    [ValidateRange(5, 20)][int]$Runs = 5,
    [ValidateRange(60, 300)][int]$DurationSeconds = 60,
    [ValidateRange(0, 30)][int]$WarmupSeconds = 3,
    [ValidateRange(0, 60)][int]$FinalCaptureHoldSeconds = 0,
    [ValidateRange(100, 5000)][int]$SampleIntervalMilliseconds = 500,
    [ValidateRange(5, 180)][int]$ReadyTimeoutSeconds = 45,
    [ValidateRange(1, 30)][int]$CloseTimeoutSeconds = 8,
    [string]$ApplicationRevision = '',
    [string]$ExoUIRevision = '',
    [string]$SourceTreeSha256 = '',
    [string]$ExpectedApplicationSha256 = '',
    [switch]$UiDiagnostics
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'This measurement script requires Windows.'
}

function Quote-NativePath([string]$Value) {
    # Windows file names cannot contain quotes. These file/profile paths are
    # not drive roots; remove a trailing separator before quoting the argument.
    if ($Value.IndexOf([char]34) -ge 0) { throw 'A path contains an invalid quote.' }
    return '"' + $Value.TrimEnd('\') + '"'
}

function Get-Property($Object, [string]$Name, $Default = $null) {
    if ($null -eq $Object) { return $Default }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $Default }
    return $property.Value
}

function Write-NewJson([string]$Path, $Value) {
    $json = ConvertTo-Json -InputObject $Value -Depth 14
    $encoding = New-Object System.Text.UTF8Encoding($false)
    $bytes = $encoding.GetBytes($json + [Environment]::NewLine)
    $stream = New-Object System.IO.FileStream($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush() }
    finally { $stream.Dispose() }
}

function Read-Sample([Diagnostics.Process]$Child, [Diagnostics.Stopwatch]$Clock) {
    $Child.Refresh()
    if ($Child.HasExited) { throw 'The benchmark process exited before sampling completed.' }
    # PrivateMemorySize64 is private committed memory, not private resident RAM.
    # Query the locale-independent Windows raw process counter for the latter.
    # The filter refers only to the owned process; do not enumerate user apps.
    $queryClock = [Diagnostics.Stopwatch]::StartNew()
    $privateCounter = @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process `
        -Filter ('IDProcess = ' + $Child.Id) -Property IDProcess,WorkingSetPrivate `
        -OperationTimeoutSec 5)
    if ($privateCounter.Count -ne 1 -or [long]$privateCounter[0].IDProcess -ne $Child.Id) {
        throw 'A unique private-working-set counter for the owned process is unavailable.'
    }
    $Child.Refresh()
    if ($Child.HasExited) { throw 'The benchmark process exited during its private-working-set query.' }
    return [pscustomobject][ordered]@{
        elapsed_seconds = [Math]::Round($Clock.Elapsed.TotalSeconds, 6)
        private_counter_query_ms = [Math]::Round($queryClock.Elapsed.TotalMilliseconds, 6)
        working_set_bytes = [long]$Child.WorkingSet64
        private_bytes = [long]$Child.PrivateMemorySize64
        private_working_set_bytes = [long]$privateCounter[0].WorkingSetPrivate
        process_cpu_ms = [double]$Child.TotalProcessorTime.TotalMilliseconds
        handle_count = [int]$Child.HandleCount
        thread_count = [int]$Child.Threads.Count
    }
}

function Stop-OwnedChild([Diagnostics.Process]$Child, [datetime]$ExpectedStartUtc, [bool]$HandleWasCached) {
    $result = [ordered]@{ closed = $false; method = 'none'; forced = $false; exit_code = $null; error = $null }
    try {
        $Child.Refresh()
        if ($Child.HasExited) {
            $result.closed = $true; $result.method = 'already-exited'; $result.exit_code = $Child.ExitCode
            return [pscustomobject]$result
        }
        if ($ExpectedStartUtc -eq [DateTime]::MinValue) {
            # Start succeeded but metadata capture failed. Only a previously
            # cached handle from this exact Process.Start result permits the
            # fallback; never reopen a process by its numeric PID here.
            if (-not $HandleWasCached) { throw 'Owned process handle was not cached; cleanup identity cannot be verified.' }
            $Child.Kill()
            if (-not $Child.WaitForExit(5000)) { throw 'Owned QA process did not exit after metadata-failure termination.' }
            $result.closed = $true; $result.method = 'owned-handle-metadata-fallback'
            $result.forced = $true; $result.exit_code = $Child.ExitCode
            return [pscustomobject]$result
        }
        if ($Child.StartTime.ToUniversalTime() -ne $ExpectedStartUtc) {
            throw 'Process identity changed; refusing to close an unrelated process.'
        }
        $requested = $Child.CloseMainWindow()
        if ($requested -and $Child.WaitForExit($CloseTimeoutSeconds * 1000)) {
            $result.closed = $true; $result.method = 'CloseMainWindow'; $result.exit_code = $Child.ExitCode
        } else {
            # Only the Process object created by this invocation is terminated.
            # The cached handle and start time bind this to the owned child.
            $Child.Refresh()
            if (-not $Child.HasExited) {
                if ($Child.StartTime.ToUniversalTime() -ne $ExpectedStartUtc) {
                    throw 'Process identity changed before fallback termination.'
                }
                $Child.Kill()
            }
            if (-not $Child.WaitForExit(5000)) { throw 'Owned QA process did not exit after fallback termination.' }
            $result.closed = $true; $result.method = 'owned-process-fallback'; $result.forced = $true; $result.exit_code = $Child.ExitCode
        }
    } catch { $result.error = $_.Exception.Message }
    return [pscustomobject]$result
}

function Get-Statistics([double[]]$Values) {
    if ($Values.Count -eq 0) { return $null }
    [double[]]$orderedValues = @($Values | Sort-Object)
    $middle = [int][Math]::Floor($orderedValues.Count / 2)
    $median = $orderedValues[$middle]
    if (($orderedValues.Count % 2) -eq 0) {
        $median = ($orderedValues[$middle - 1] + $orderedValues[$middle]) / 2.0
    }
    return [pscustomobject][ordered]@{
        count = $orderedValues.Count
        minimum = [Math]::Round($orderedValues[0], 6)
        median = [Math]::Round($median, 6)
        maximum = [Math]::Round($orderedValues[$orderedValues.Count - 1], 6)
    }
}

$applicationFullPath = (Resolve-Path -LiteralPath $ApplicationPath).ProviderPath
if (-not [IO.File]::Exists($applicationFullPath)) { throw 'ApplicationPath must identify a file.' }
$invocationId = [Guid]::NewGuid().ToString('N')
$startedUtc = [DateTime]::UtcNow
if ([string]::IsNullOrWhiteSpace($ReportPath)) {
    $ReportPath = Join-Path $PSScriptRoot ('Companion-Benchmark-' + $startedUtc.ToString('yyyyMMddTHHmmssZ') + '-' + $invocationId + '.json')
}
if ([IO.Path]::IsPathRooted($ReportPath)) {
    $resolvedReportPath = [IO.Path]::GetFullPath($ReportPath)
} else {
    $resolvedReportPath = [IO.Path]::GetFullPath((Join-Path (Get-Location).ProviderPath $ReportPath))
}
if (Test-Path -LiteralPath $resolvedReportPath) { throw 'ReportPath already exists; refusing to overwrite measurement evidence.' }
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($resolvedReportPath)) | Out-Null
if ([string]::IsNullOrWhiteSpace($ProfileRoot)) {
    $qaRoot = Join-Path ([IO.Path]::GetTempPath()) ('EmergMesh-060-Benchmark-' + $invocationId)
} else {
    if (-not [IO.Path]::IsPathRooted($ProfileRoot)) { throw 'ProfileRoot must be absolute.' }
    $qaRoot = [IO.Path]::GetFullPath($ProfileRoot)
}
if (Test-Path -LiteralPath $qaRoot) { throw 'Fresh benchmark directory unexpectedly exists.' }
[IO.Directory]::CreateDirectory($qaRoot) | Out-Null
$applicationHashBefore = (Get-FileHash -LiteralPath $applicationFullPath -Algorithm SHA256).Hash.ToLowerInvariant()
if (-not [string]::IsNullOrWhiteSpace($ExpectedApplicationSha256) -and
    $applicationHashBefore -ne $ExpectedApplicationSha256.ToLowerInvariant()) {
    throw 'Application SHA256 differs from the requested build; measurement was not started.'
}
$scriptHash = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash.ToLowerInvariant()
$fileVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($applicationFullPath)
$runRecords = New-Object 'System.Collections.Generic.List[object]'
$errors = New-Object 'System.Collections.Generic.List[string]'
$readyPollMilliseconds = 25
$allPassed = $true

# Warm the Windows raw-counter provider using only this script's own PID before
# launching any measured child. A cold provider can need longer than a sampling
# query. Record this separate preflight; do not extend timed sampling deadlines.
$counterPreflightClock = [Diagnostics.Stopwatch]::StartNew()
$counterPreflight = [ordered]@{
    pid = $PID; timeout_seconds = 30; passed = $false
    duration_ms = $null; working_set_private_bytes = $null; error = $null
}
try {
    $counterProbe = @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process `
        -Filter ('IDProcess = ' + $PID) -Property IDProcess,WorkingSetPrivate `
        -OperationTimeoutSec 30)
    if ($counterProbe.Count -ne 1 -or [long]$counterProbe[0].IDProcess -ne $PID) {
        throw 'A unique raw private-working-set counter for this script is unavailable.'
    }
    $counterPreflight.working_set_private_bytes = [long]$counterProbe[0].WorkingSetPrivate
    $counterPreflight.passed = $true
} catch {
    $counterPreflight.error = $_.Exception.Message
    $allPassed = $false
    $errors.Add(('Counter-provider preflight failed before any measured process was started: ' + $_.Exception.Message))
} finally {
    $counterPreflight.duration_ms = [Math]::Round($counterPreflightClock.Elapsed.TotalMilliseconds, 6)
}

for ($runNumber = 1; $allPassed -and $runNumber -le $Runs; $runNumber++) {
    $runRoot = Join-Path $qaRoot ('run-' + $runNumber.ToString('00'))
    $profilePath = Join-Path $runRoot 'profile'
    $readyPath = Join-Path $runRoot 'native-ready.json'
    $record = [ordered]@{
        run = $runNumber; status = 'started'; profile_path = $profilePath
        ready_path = $readyPath; pid = $null; process_start_utc = $null
        startup_ui_init_ms = $null; launch_to_ready_observed_ms = $null
        duration_seconds = $null; cpu_percent_one_core = $null
        end_working_set_bytes = $null; end_private_bytes = $null
        end_private_working_set_bytes = $null
        peak_sampled_working_set_bytes = $null; peak_sampled_private_bytes = $null
        peak_sampled_private_working_set_bytes = $null
        native = $null; samples = @(); cleanup = $null; error = $null
        measurement_valid = $false; evidence_error = $null
        post_measurement_capture_ready = $null
        ui_diagnostics_path = $null; ui_diagnostics_sha256 = $null
    }
    $child = New-Object Diagnostics.Process
    $childStarted = $false
    $handleWasCached = $false
    $childStartUtc = [DateTime]::MinValue
    $samples = New-Object 'System.Collections.Generic.List[object]'
    try {
        [IO.Directory]::CreateDirectory($profilePath) | Out-Null
        $startInfo = New-Object Diagnostics.ProcessStartInfo
        $startInfo.FileName = $applicationFullPath
        $startInfo.WorkingDirectory = [IO.Path]::GetDirectoryName($applicationFullPath)
        $startInfo.Arguments = '--profile ' + (Quote-NativePath $profilePath) + ' --benchmark ' + (Quote-NativePath $readyPath)
        if ($UiDiagnostics) {
            $record.ui_diagnostics_path = Join-Path $runRoot 'ui-diagnostics.json'
            $startInfo.Arguments += ' --ui-diagnostics ' + (Quote-NativePath $record.ui_diagnostics_path)
        }
        $startInfo.UseShellExecute = $false
        $child.StartInfo = $startInfo
        $launchClock = [Diagnostics.Stopwatch]::StartNew()
        if (-not $child.Start()) { throw 'Process.Start did not create the benchmark child.' }
        $childStarted = $true
        $null = $child.Handle
        $handleWasCached = $true
        $childStartUtc = $child.StartTime.ToUniversalTime()
        $record.pid = $child.Id
        $record.process_start_utc = $childStartUtc.ToString('o')
        Write-Host ('Run {0}/{1}: started owned PID {2}; waiting for first presented frame.' -f $runNumber, $Runs, $child.Id)
        $ready = $null
        while ($launchClock.Elapsed.TotalSeconds -lt $ReadyTimeoutSeconds) {
            $child.Refresh()
            if ($child.HasExited) { throw 'Child exited before the native readiness handshake.' }
            if ([IO.File]::Exists($readyPath)) {
                try { $ready = [IO.File]::ReadAllText($readyPath) | ConvertFrom-Json }
                catch { $ready = $null }
                if ($null -ne $ready) { break }
            }
            Start-Sleep -Milliseconds $readyPollMilliseconds
        }
        if ($null -eq $ready) { throw 'Timed out waiting for --benchmark native readiness JSON.' }
        if ((Get-Property $ready 'schema' 0) -ne 1 -or [int](Get-Property $ready 'pid' 0) -ne $child.Id) {
            throw 'Native readiness schema or PID does not match the owned child.'
        }
        $presented = Get-Property $ready 'first_frame_presented' $false
        if (-not ($presented -is [bool]) -or -not $presented) { throw 'Native handshake does not confirm a successfully presented frame.' }
        $hardware = Get-Property $ready 'hardware' $false
        if (-not ($hardware -is [bool]) -or -not $hardware -or (Get-Property $ready 'software_fallback' $true)) {
            throw 'This hardware measurement requires the normal native GPU path.'
        }
        $nativeStartup = Get-Property $ready 'startup_ms' $null
        if ($null -eq $nativeStartup) { throw 'Native handshake is missing startup_ms.' }
        $nativeStartup = [double]$nativeStartup
        if ([double]::IsNaN($nativeStartup) -or [double]::IsInfinity($nativeStartup) -or $nativeStartup -lt 0) {
            throw 'Native startup measurement is invalid.'
        }
        $record.startup_ui_init_ms = $nativeStartup
        $record.launch_to_ready_observed_ms = $launchClock.Elapsed.TotalMilliseconds
        $record.native = $ready
        if ($WarmupSeconds -gt 0) { Start-Sleep -Seconds $WarmupSeconds }
        $idleClock = [Diagnostics.Stopwatch]::StartNew()
        $firstSample = Read-Sample $child $idleClock
        $samples.Add($firstSample)
        $firstSampleSeconds = [double]$firstSample.elapsed_seconds
        $nextProgressSeconds = 15
        Write-Host ('Run {0}/{1}: first frame confirmed; sampling {2} seconds.' -f $runNumber, $Runs, $DurationSeconds)
        while (($idleClock.Elapsed.TotalSeconds - $firstSampleSeconds) -lt $DurationSeconds) {
            $remaining = ($DurationSeconds - ($idleClock.Elapsed.TotalSeconds - $firstSampleSeconds)) * 1000
            $sleepMilliseconds = [int][Math]::Max(1, [Math]::Min($SampleIntervalMilliseconds, $remaining))
            Start-Sleep -Milliseconds $sleepMilliseconds
            $samples.Add((Read-Sample $child $idleClock))
            $observedSeconds = $idleClock.Elapsed.TotalSeconds - $firstSampleSeconds
            if ($observedSeconds -ge $nextProgressSeconds) {
                Write-Host ('Run {0}/{1}: {2:N1} seconds of idle samples preserved.' -f $runNumber, $Runs, $observedSeconds)
                $nextProgressSeconds += 15
            }
        }
        $lastSample = $samples[$samples.Count - 1]
        $elapsed = [double]$lastSample.elapsed_seconds - $firstSampleSeconds
        $cpuDelta = [double]$lastSample.process_cpu_ms - [double]$firstSample.process_cpu_ms
        if ($elapsed -le 0 -or $cpuDelta -lt 0) { throw 'Process counters were not monotonic.' }
        $record.duration_seconds = $elapsed
        $record.cpu_percent_one_core = 100.0 * $cpuDelta / ($elapsed * 1000.0)
        $record.end_working_set_bytes = $lastSample.working_set_bytes
        $record.end_private_bytes = $lastSample.private_bytes
        $record.end_private_working_set_bytes = $lastSample.private_working_set_bytes
        $record.peak_sampled_working_set_bytes = ($samples | Measure-Object -Property working_set_bytes -Maximum).Maximum
        $record.peak_sampled_private_bytes = ($samples | Measure-Object -Property private_bytes -Maximum).Maximum
        $record.peak_sampled_private_working_set_bytes = ($samples | Measure-Object -Property private_working_set_bytes -Maximum).Maximum
        $record.measurement_valid = $true
        $record.status = 'passed'
        if ($runNumber -eq $Runs -and $FinalCaptureHoldSeconds -gt 0) {
            # Counters are final before this optional visual handoff. The
            # screenshot operator may inspect/maximize only this owned HWND.
            $child.Refresh()
            $captureReady = [ordered]@{
                schema = 1; pid = $child.Id; process_start_utc = $childStartUtc.ToString('o')
                window_handle = [long]$child.MainWindowHandle
                measurement_complete = $true; samples_final = $samples.Count
                ready_utc = [DateTime]::UtcNow.ToString('o'); hold_seconds = $FinalCaptureHoldSeconds
                application_sha256 = $applicationHashBefore
            }
            $record.post_measurement_capture_ready = Join-Path $runRoot 'capture-ready.json'
            Write-NewJson $record.post_measurement_capture_ready ([pscustomobject]$captureReady)
            Write-Host ('Final samples complete; owned window capture hold for {0}s. Marker: {1}' -f $FinalCaptureHoldSeconds, $record.post_measurement_capture_ready)
            $captureClock = [Diagnostics.Stopwatch]::StartNew()
            while ($captureClock.Elapsed.TotalSeconds -lt $FinalCaptureHoldSeconds) {
                $child.Refresh(); if ($child.HasExited) { break }
                Start-Sleep -Milliseconds 200
            }
        }
    } catch {
        $record.status = 'failed'; $record.error = $_.Exception.Message
        $errors.Add(('Run {0}: {1}' -f $runNumber, $_.Exception.Message))
        $allPassed = $false
    } finally {
        # Preserve every completed sample even when a later counter read or
        # cleanup fails. Partial runs must remain inspectable in the report.
        $record.samples = $samples.ToArray()
        if ($childStarted) {
            $record.cleanup = Stop-OwnedChild $child $childStartUtc $handleWasCached
            if (-not $record.cleanup.closed) {
                $record.status = 'failed'; $allPassed = $false
                $errors.Add(('Run {0}: owned-process cleanup failed: {1}' -f $runNumber, $record.cleanup.error))
            } elseif ($record.cleanup.forced) {
                $record.status = 'failed'; $allPassed = $false
                $errors.Add(('Run {0}: measurement preserved, but process required forced cleanup ({1}).' -f $runNumber, $record.cleanup.method))
            } elseif ($null -ne $record.cleanup.exit_code -and [int]$record.cleanup.exit_code -ne 0) {
                $record.status = 'failed'; $allPassed = $false
                $errors.Add(('Run {0}: child exited with nonzero code {1} during or after measurement.' -f $runNumber, $record.cleanup.exit_code))
            }
        }
        $child.Dispose()
    }
    if ($UiDiagnostics -and $childStarted) {
        try {
            $diagnosticBytes = [IO.File]::ReadAllBytes($record.ui_diagnostics_path)
            if ($diagnosticBytes.Length -eq 0 -or $diagnosticBytes.Length -ge 2MB) { throw 'Diagnostic output is empty or outside its bound.' }
            $diagnostic = [Text.Encoding]::UTF8.GetString($diagnosticBytes) | ConvertFrom-Json
            if ($diagnostic.schema -ne 1 -or $diagnostic.pid -ne $record.pid -or $diagnostic.completed -ne $true -or $diagnostic.hardware -ne $true -or $diagnostic.measurement.enabled -ne $true) { throw 'Diagnostic receipt is incomplete or does not identify this hardware process.' }
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $record.ui_diagnostics_sha256 = ([BitConverter]::ToString($sha.ComputeHash($diagnosticBytes))).Replace('-', '').ToLowerInvariant() }
            finally { $sha.Dispose() }
        } catch {
            $record.status = 'failed'; $record.evidence_error = $_.Exception.Message; $allPassed = $false
            $errors.Add(('Run {0}: diagnostic receipt invalid: {1}' -f $runNumber, $_.Exception.Message))
        }
    }
    try { Write-NewJson (Join-Path $runRoot 'measurement.json') ([pscustomobject]$record) }
    catch {
        $record.status = 'failed'; $record.evidence_error = $_.Exception.Message; $allPassed = $false
        $errors.Add(('Run {0}: per-run evidence write failed: {1}' -f $runNumber, $_.Exception.Message))
    }
    $runRecords.Add([pscustomobject]$record)
    Write-Host ('Run {0}/{1}: {2}; cleanup {3}.' -f $runNumber, $Runs, $record.status, (Get-Property $record.cleanup 'method' 'not-started'))
    if ($record.status -ne 'passed') { break }
}

$applicationHashAfter = $null
try {
    $applicationHashAfter = (Get-FileHash -LiteralPath $applicationFullPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($applicationHashAfter -ne $applicationHashBefore) {
        $allPassed = $false; $errors.Add('Application executable changed during measurements.')
    }
} catch { $allPassed = $false; $errors.Add(('Final application hash could not be read: ' + $_.Exception.Message)) }
if ($runRecords.Count -ne $Runs) { $allPassed = $false }
$validRuns = @($runRecords | Where-Object { $_.status -eq 'passed' })
$summary = [ordered]@{}
foreach ($metric in @('startup_ui_init_ms', 'launch_to_ready_observed_ms', 'cpu_percent_one_core', 'end_working_set_bytes', 'end_private_bytes', 'end_private_working_set_bytes', 'peak_sampled_working_set_bytes', 'peak_sampled_private_bytes', 'peak_sampled_private_working_set_bytes')) {
    [double[]]$values = @($validRuns | ForEach-Object { [double]$_.PSObject.Properties[$metric].Value })
    $summary[$metric] = Get-Statistics $values
}
$report = [ordered]@{
    schema = 2; passed = $allPassed; started_utc = $startedUtc.ToString('o'); completed_utc = [DateTime]::UtcNow.ToString('o')
    invocation_id = $invocationId; application = $applicationFullPath
    application_sha256 = $applicationHashBefore; application_sha256_after = $applicationHashAfter
    application_revision = $ApplicationRevision; exoui_revision = $ExoUIRevision
    source_tree_sha256 = $SourceTreeSha256; measurement_script_sha256 = $scriptHash
    product_version = $fileVersion.ProductVersion; file_version = $fileVersion.FileVersion
    machine = [ordered]@{ os = [Environment]::OSVersion.VersionString; architecture = $env:PROCESSOR_ARCHITECTURE; logical_processors = [Environment]::ProcessorCount; powershell = $PSVersionTable.PSVersion.ToString() }
    method = [ordered]@{
        runs_requested = $Runs; runs_completed = $runRecords.Count
        duration_seconds_requested = $DurationSeconds; sample_interval_ms = $SampleIntervalMilliseconds
        settling_seconds = $WarmupSeconds; normal_process = $true; retained_capture_textures = $false
        ui_diagnostics = [bool]$UiDiagnostics; ui_diagnostics_scope = 'Own-window fixed categories; first 300 seconds plus complete-run totals. Written only after window loop exits.'
        optional_capture_hold_after_final_sample_seconds = $FinalCaptureHoldSeconds
        ready_poll_interval_ms = $readyPollMilliseconds; adr_60_second_idle_interval = ($DurationSeconds -ge 60)
        startup = 'Native application UI initialization to first successful Present; excludes OS loader time.'
        external_startup = 'Process.Start to observed readiness JSON; includes file IPC and up to one readiness polling interval.'
        cpu = '100 * process CPU time delta / wall-time delta; percent of one logical core, not normalized by processor count.'
        memory = 'WorkingSet64 is resident working set; PrivateMemorySize64 is private committed bytes. Private resident working set is Win32_PerfRawData_PerfProc_Process.WorkingSetPrivate for the owned PID. These are separate counters, not PSS or GPU memory.'
        counter_sampling = 'Private working set comes from the Windows raw performance provider; its snapshot cadence can differ from Process counters. Counter queries and actual sample timestamps are preserved; requested interval is not a precision guarantee.'
        counter_provider_preflight = 'Before any measured child, query only the script PID with a 30-second cold-provider deadline. Timed child queries keep their 5-second deadline; preflight time is excluded from all measurements.'
        startup_cache = 'Fresh process and profile; operating-system file cache is not cleared or controlled.'
        input = 'No scripted input; operator activity and other applications are not controlled. Run only after the other QA operator hands off the machine.'
        quiet_mode = '--benchmark disables app sound, notifications and minimize-to-tray in this isolated profile; it does not enable visual capture or self-test mode.'
        unmeasured = @('GPU utilization', 'GPU memory', 'input-to-frame latency', 'active-frame p95', 'mobile performance', 'screen-reader acceptance')
    }
    counter_preflight = $counterPreflight
    qa_root = $qaRoot; profiles_preserved = $true; runs = $runRecords.ToArray(); summary = $summary; errors = $errors.ToArray()
}
try { Write-NewJson $resolvedReportPath ([pscustomobject]$report) }
catch {
    $allPassed = $false; $report.passed = $false
    $errors.Add(('Requested report write failed: ' + $_.Exception.Message))
    $report.errors = $errors.ToArray()
    $report['requested_report_path'] = $resolvedReportPath
    $resolvedReportPath = Join-Path $qaRoot 'report-fallback.json'
    try { Write-NewJson $resolvedReportPath ([pscustomobject]$report) }
    catch {
        Write-Output (ConvertTo-Json -InputObject ([pscustomobject]$report) -Depth 14)
        Write-Error ('Neither report destination is writable; raw report was emitted above. ' + $_.Exception.Message)
        exit 1
    }
}
Write-Host ('Benchmark report: ' + $resolvedReportPath)
Write-Output (ConvertTo-Json -InputObject ([pscustomobject]@{ passed = $allPassed; report = $resolvedReportPath; qa_root = $qaRoot; runs = $runRecords.Count }) -Compress)
if ($allPassed) { exit 0 } else { exit 1 }
