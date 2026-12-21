#requires -Version 5.1
<#
.SYNOPSIS
  Isolated Windows PowerShell 5.1 smoke tests for the native per-user installer.
.DESCRIPTION
  Invoke with paths to a matching Setup EXE and application EXE. Existing
  relative artifact paths are resolved against the PowerShell working directory.
  Every installation uses a new GUID workspace and a distinct qa-* instance.
  No normal application profile, desktop shortcut, autostart key or credential
  is read or changed. Cleanup uses the external Setup only for these instances,
  then removes only exact test-created files whose hashes still match.
  The JSON report is saved to -ReportPath, or to the GUID workspace by default,
  and also written to stdout. Existing evidence files are never overwritten.
  Exit 0 means every check and cleanup passed; exit 1 means a failure.
  The installed self-uninstaller is checked through final FS/HKCU state, not
  just the exit code of its delegating parent. Native temporary cleanup copies
  outside the test workspace are deliberately not deleted without provenance.
.EXAMPLE
  powershell.exe -NoProfile -File .\installer_smoke.ps1 `
    -SetupPath C:\QA\EmergMeshCompanionSetup.exe `
    -ApplicationPath C:\QA\EmergMeshCompanion.exe
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SetupPath,
    [Parameter(Mandatory = $true)][string]$ApplicationPath,
    [string]$ReportPath,
    [ValidateRange(5, 120)][int]$ProcessTimeoutSeconds = 45,
    [ValidateRange(5, 120)][int]$HelperTimeoutSeconds = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:RunId = [Guid]::NewGuid().ToString('N')
$script:StartedUtc = [DateTime]::UtcNow.ToString('o')
$script:Workspace = $null
$script:RequestedReportPath = $ReportPath
$script:ExplicitReportPath = -not [string]::IsNullOrWhiteSpace($script:RequestedReportPath)
$script:ReportPath = $null
$script:MarkerPath = $null
$script:Assertions = 0
$script:Steps = New-Object 'System.Collections.Generic.List[object]'
$script:Commands = New-Object 'System.Collections.Generic.List[object]'
$script:Cleanup = New-Object 'System.Collections.Generic.List[object]'
$script:Instances = New-Object 'System.Collections.Generic.List[object]'
$script:CreatedFiles = @{}
$script:Source = [ordered]@{}
$script:RequiredFiles = @(
    'EmergMeshCompanion.exe', 'Uninstall.exe', 'LICENSE.txt', 'NOTICE.md',
    'Exoboot-artwork-LICENSES.md', 'LLVM-MinGW-runtime.txt'
)
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:SetupSha256 = $null
$script:ApplicationSha256 = $null
$script:ExpectedVersion = $null
$script:BoundaryObserved = $false
$script:SetupFullPath = $null
$script:ApplicationFullPath = $null
$script:Failure = $null

function Assert-True {
    param([bool]$Condition, [string]$Message)
    $script:Assertions++
    if (-not $Condition) { throw $Message }
}

function Get-AbsolutePath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { throw 'An artifact path is required.' }
    $resolved = Resolve-Path -LiteralPath $Path -ErrorAction Stop
    if ($resolved.Provider.Name -ne 'FileSystem') { throw ('A filesystem artifact path is required: ' + $Path) }
    return [IO.Path]::GetFullPath($resolved.ProviderPath).TrimEnd([char]92)
}

function Test-SamePath {
    param([string]$First, [string]$Second)
    return [String]::Equals(
        [IO.Path]::GetFullPath($First).TrimEnd([char]92),
        [IO.Path]::GetFullPath($Second).TrimEnd([char]92),
        [StringComparison]::OrdinalIgnoreCase)
}

function Assert-NoReparseAncestors {
    param([string]$Path)
    $current = [IO.Path]::GetFullPath($Path)
    while (-not [string]::IsNullOrEmpty($current)) {
        if ([IO.File]::Exists($current) -or [IO.Directory]::Exists($current)) {
            $attributes = [IO.File]::GetAttributes($current)
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw ('Reparse paths are outside this QA cleanup scope: ' + $current)
            }
        }
        $parent = [IO.Path]::GetDirectoryName($current.TrimEnd([char]92))
        if ([string]::IsNullOrEmpty($parent) -or $parent -eq $current) { break }
        $current = $parent
    }
}

function Assert-OwnedPath {
    param([string]$Path)
    if ([string]::IsNullOrEmpty($script:Workspace)) { throw 'The QA workspace has not been created.' }
    $full = [IO.Path]::GetFullPath($Path)
    $prefix = $script:Workspace.TrimEnd([char]92) + '\'
    if (-not (Test-SamePath $full $script:Workspace) -and
        -not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw ('Refusing a path outside the GUID QA workspace: ' + $full)
    }
    Assert-NoReparseAncestors $full
    if (-not [IO.File]::Exists($script:MarkerPath) -or
        [IO.File]::ReadAllText($script:MarkerPath, $script:Utf8) -ne $script:RunId) {
        throw 'The GUID workspace ownership marker is missing or changed.'
    }
    return $full
}

function Get-Sha256 {
    param([string]$Path)
    if (-not [IO.File]::Exists($Path)) { throw ('Expected file is missing: ' + $Path) }
    if (([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw ('Refusing to hash a reparse file: ' + $Path)
    }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Write-NewQaFile {
    param([string]$Path, [byte[]]$Bytes)
    $full = Assert-OwnedPath $Path
    $stream = [IO.File]::Open($full, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($Bytes, 0, $Bytes.Length); $stream.Flush($true) }
    finally { $stream.Dispose() }
    $script:CreatedFiles[$full] = Get-Sha256 $full
}

function Remove-OwnedQaFile {
    param([string]$Path)
    $full = Assert-OwnedPath $Path
    if (-not [IO.File]::Exists($full)) { return }
    if (-not $script:CreatedFiles.ContainsKey($full) -or
        (Get-Sha256 $full) -ne $script:CreatedFiles[$full]) {
        throw ('Preserving an unrecorded or changed QA file: ' + $full)
    }
    [IO.File]::Delete($full)
}

function Remove-EmptyQaDirectory {
    param([string]$Path)
    $full = Assert-OwnedPath $Path
    if ([IO.Directory]::Exists($full)) {
        # Never pass recursive=true or use Remove-Item -Recurse.
        [IO.Directory]::Delete($full, $false)
    }
}

function Quote-NativeArgument {
    param([AllowEmptyString()][string]$Value)
    $text = New-Object Text.StringBuilder
    [void]$text.Append([char]34)
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq [char]92) { $slashes++; continue }
        if ($character -eq [char]34) {
            [void]$text.Append([char]92, [int]($slashes * 2 + 1))
            [void]$text.Append($character)
        } else {
            [void]$text.Append([char]92, [int]$slashes)
            [void]$text.Append($character)
        }
        $slashes = 0
    }
    [void]$text.Append([char]92, [int]($slashes * 2))
    [void]$text.Append([char]34)
    return $text.ToString()
}

function Read-CompletedTask {
    param($Task)
    if ($null -eq $Task) { return '' }
    if (-not $Task.IsCompleted) {
        # The native cleanup child may inherit this pipe. Do not turn a parent
        # process wait into an unbounded stream wait; final state is polled below.
        try { [void]$Task.Wait(250) } catch {}
    }
    if (-not $Task.IsCompleted) { return '[output pipe still held by cleanup child]' }
    if ($Task.IsFaulted -or $Task.IsCanceled) { return '[output pipe closed]' }
    return [string]$Task.Result
}

function Invoke-Native {
    param([string]$Executable, [string[]]$Arguments, [string]$Purpose)
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Executable
    $start.Arguments = (($Arguments | ForEach-Object { Quote-NativeArgument $_ }) -join ' ')
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($Executable)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $record = [ordered]@{
        purpose = $Purpose; executable = $Executable; arguments = $Arguments
        pid = $null; exitCode = $null; timedOut = $false; durationMs = 0
        stdout = ''; stderr = ''
    }
    try {
        if (-not $process.Start()) { throw ('Cannot start ' + $Executable) }
        $record.pid = $process.Id
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($ProcessTimeoutSeconds * 1000)) {
            $record.timedOut = $true
            # Only the process created by this invocation is terminated. No
            # process-name enumeration, normal Companion shutdown or tree kill.
            try { if (-not $process.HasExited) { $process.Kill(); [void]$process.WaitForExit(5000) } } catch {}
            throw ('Timed out waiting for the owned QA process: ' + $Purpose)
        }
        $record.exitCode = $process.ExitCode
        $record.stdout = Read-CompletedTask $stdout
        $record.stderr = Read-CompletedTask $stderr
    } finally {
        $timer.Stop(); $record.durationMs = $timer.ElapsedMilliseconds
        [void]$script:Commands.Add([pscustomobject]$record)
        $process.Dispose()
    }
    return [pscustomobject]$record
}

function Invoke-Setup {
    param($Instance, [switch]$Uninstall, [switch]$NoStartMenu, [string]$Purpose)
    [void](Assert-OwnedPath $Instance.directory)
    $action = if ($Uninstall) { '--uninstall' } else { '--install' }
    $arguments = @($action, '--silent', '--install-dir', $Instance.directory, '--instance', $Instance.name)
    if ($NoStartMenu) { $arguments += '--no-start-menu' }
    return (Invoke-Native -Executable $script:SetupFullPath -Arguments $arguments -Purpose $Purpose)
}

function New-TestInstance {
    param([string]$Name, [string]$Folder, [string]$Purpose)
    $directory = Assert-OwnedPath (Join-Path $script:Workspace $Folder)
    $registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\EmergMeshCompanion.' + $Name
    $programs = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
    if ([string]::IsNullOrEmpty($programs)) { throw 'Cannot locate the current-user Start menu Programs folder.' }
    $shortcut = Join-Path $programs ('EmergMesh Companion (' + $Name + ').lnk')
    Assert-True (-not (Test-Path -LiteralPath $directory)) 'The GUID installation path must not already exist.'
    Assert-True (-not (Test-Path -LiteralPath $registry)) 'The GUID instance registration must not already exist.'
    Assert-True (-not (Test-Path -LiteralPath $shortcut)) 'The GUID instance shortcut must not already exist.'
    $instance = [pscustomobject]@{
        name = $Name; directory = $directory; registry = $registry
        shortcut = $shortcut; purpose = $Purpose; installationId = $null
    }
    [void]$script:Instances.Add($instance)
    return $instance
}

function Read-Receipt {
    param($Instance)
    $path = Assert-OwnedPath (Join-Path $Instance.directory '.emergmesh-install-v1')
    $content = [IO.File]::ReadAllText($path, $script:Utf8)
    $lines = $content.Split([char]10)
    Assert-True ($lines[0] -eq 'EmergMeshInstaller/1') 'Expected native installer receipt schema.'
    $values = @{}
    for ($i = 1; $i -lt $lines.Length; $i++) {
        $line = $lines[$i]
        if ($line.Length -eq 0) { continue }
        $split = $line.IndexOf('=')
        Assert-True ($split -gt 0) 'Receipt records must contain key=value.'
        $key = $line.Substring(0, $split)
        Assert-True (-not $values.ContainsKey($key)) 'Receipt must not contain duplicate keys.'
        $values[$key] = $line.Substring($split + 1)
    }
    Assert-True ($values['instance'] -eq $Instance.name) 'Receipt instance must match the unique QA instance.'
    Assert-True (Test-SamePath $values['directory'] $Instance.directory) 'Receipt directory must match the unique QA folder.'
    $identity = [Guid]::Empty
    Assert-True ([Guid]::TryParse($values['installation-id'], [ref]$identity)) 'Receipt needs a valid installation UUID.'
    return $values
}

function Read-ShortcutTarget {
    param([string]$Path)
    $shell = $null; $shortcut = $null
    try {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($Path)
        return [string]$shortcut.TargetPath
    } finally {
        if ($null -ne $shortcut) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut) }
        if ($null -ne $shell) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
    }
}

function Assert-Installed {
    param($Instance, [bool]$StartMenu = $true)
    [void](Assert-OwnedPath $Instance.directory)
    $receipt = Read-Receipt $Instance
    $hashes = [ordered]@{}
    foreach ($name in $script:RequiredFiles) {
        $path = Assert-OwnedPath (Join-Path $Instance.directory $name)
        Assert-True ([IO.File]::Exists($path)) ('Required installed file: ' + $name)
        $hash = Get-Sha256 $path
        Assert-True ($receipt['file:' + $name] -eq $hash) ('Receipt SHA-256 must match ' + $name)
        $hashes[$name] = $hash
    }
    Assert-True ($hashes['EmergMeshCompanion.exe'] -eq $script:ApplicationSha256) 'Embedded app bytes must match the supplied application artifact.'
    Assert-True ($hashes['Uninstall.exe'] -eq $script:SetupSha256) 'Installed uninstaller bytes must match the supplied setup artifact.'
    $installedVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $Instance.directory 'EmergMeshCompanion.exe'))
    Assert-True ($installedVersion.FileVersion -eq $script:Source.applicationFileVersion) 'Installed app file version must match its source artifact.'
    Assert-True ($installedVersion.ProductVersion -eq $script:Source.applicationProductVersion) 'Installed app product version must match its source artifact.'
    $runtime = [IO.File]::ReadAllText((Join-Path $Instance.directory 'LLVM-MinGW-runtime.txt'), $script:Utf8)
    foreach ($notice in @('LICENSE.TXT', 'LLVM Exceptions', 'COPYING.MinGW-w64-runtime.txt', 'COPYING.winpthreads.txt')) {
        Assert-True ($runtime.Contains($notice)) ('Resource 105 must include actual pinned runtime notice: ' + $notice)
    }
    Assert-True (([IO.File]::ReadAllText((Join-Path $Instance.directory 'LICENSE.txt'), $script:Utf8)).Contains('GNU GENERAL PUBLIC LICENSE')) 'GPL license must be installed.'
    Assert-True (([IO.File]::ReadAllText((Join-Path $Instance.directory 'Exoboot-artwork-LICENSES.md'), $script:Utf8)).Contains('ISC License')) 'Original artwork license must be installed.'
    Assert-True (Test-Path -LiteralPath $Instance.registry) 'The scoped HKCU uninstall registration must exist.'
    $registered = Get-ItemProperty -LiteralPath $Instance.registry
    Assert-True (Test-SamePath $registered.InstallLocation $Instance.directory) 'HKCU InstallLocation must match this QA installation.'
    Assert-True ($registered.EmergMeshInstallId -eq $receipt['installation-id']) 'HKCU ownership UUID must match the receipt.'
    Assert-True ($registered.DisplayVersion -eq $script:ExpectedVersion) 'HKCU DisplayVersion must match the release artifact.'
    Assert-True ($registered.DisplayName -eq ('EmergMesh Companion (' + $Instance.name + ')')) 'HKCU display name must be instance-scoped.'
    $uninstallCommand = (Quote-NativeArgument (Join-Path $Instance.directory 'Uninstall.exe')) +
        ' --uninstall --install-dir ' + (Quote-NativeArgument $Instance.directory) +
        ' --instance ' + (Quote-NativeArgument $Instance.name)
    Assert-True ($registered.UninstallString -eq $uninstallCommand) 'Interactive uninstall command must quote every path and instance.'
    Assert-True ($registered.QuietUninstallString -eq ($uninstallCommand + ' --silent')) 'Silent uninstall command must use the same scoped target.'
    Assert-True ($registered.NoModify -eq 1 -and $registered.NoRepair -eq 1) 'Uninstall registration must match native installer capabilities.'
    Assert-True (($receipt['start-menu'] -eq '1') -eq $StartMenu) 'Start menu choice must be recorded.'
    Assert-True ($receipt['desktop'] -eq '0') 'QA must not request a desktop shortcut.'
    if ($StartMenu) {
        Assert-True ([IO.File]::Exists($Instance.shortcut)) 'The unique QA Start menu shortcut must exist.'
        Assert-True (Test-SamePath (Read-ShortcutTarget $Instance.shortcut) (Join-Path $Instance.directory 'EmergMeshCompanion.exe')) 'QA shortcut must target this installation.'
    } else {
        Assert-True (-not [IO.File]::Exists($Instance.shortcut)) 'No Start menu shortcut was requested.'
    }
    $Instance.installationId = $receipt['installation-id']
    return [pscustomobject]@{ installationId = $Instance.installationId; hashes = $hashes; registryVersion = $registered.DisplayVersion }
}

function Assert-Unregistered {
    param($Instance)
    Assert-True (-not (Test-Path -LiteralPath $Instance.registry)) 'The unique QA HKCU uninstall key must be removed.'
    Assert-True (-not [IO.File]::Exists($Instance.shortcut)) 'The unique QA Start menu shortcut must be removed.'
}

function Run-Step {
    param([string]$Name, [scriptblock]$Action)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        $detail = & $Action
        [void]$script:Steps.Add([pscustomobject]@{ name = $Name; status = 'PASS'; durationMs = $timer.ElapsedMilliseconds; details = $detail })
    } catch {
        [void]$script:Steps.Add([pscustomobject]@{ name = $Name; status = 'FAIL'; durationMs = $timer.ElapsedMilliseconds; error = $_.Exception.Message })
        throw
    } finally { $timer.Stop() }
}

try {
    if ($env:OS -ne 'Windows_NT') { throw 'This QA harness requires Windows PowerShell on Windows.' }
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    $script:Workspace = Join-Path $temp ('EmergMesh-Installer-QA-' + $script:RunId)
    if (Test-Path -LiteralPath $script:Workspace) { throw 'The new GUID workspace unexpectedly exists.' }
    Assert-NoReparseAncestors $script:Workspace
    [void][IO.Directory]::CreateDirectory($script:Workspace)
    $script:MarkerPath = Join-Path $script:Workspace '.qa-owner'
    [IO.File]::WriteAllText($script:MarkerPath, $script:RunId, $script:Utf8)
    $script:ReportPath = Join-Path $script:Workspace 'installer-smoke.json'
    if ($script:ExplicitReportPath) {
        $requested = $script:RequestedReportPath
        if ($requested -match '^[A-Za-z]:[^\\/]') { throw 'A report path cannot use drive-relative C:folder syntax.' }
        if (-not [IO.Path]::IsPathRooted($requested)) {
            $location = Get-Location
            if ($location.Provider.Name -ne 'FileSystem') { throw 'Relative report paths require a filesystem working directory.' }
            $requested = Join-Path $location.ProviderPath $requested
        }
        $script:ReportPath = [IO.Path]::GetFullPath($requested)
        $reportName = [IO.Path]::GetFileName($script:ReportPath)
        if ([string]::IsNullOrWhiteSpace($reportName) -or $reportName.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) {
            throw 'The report filename is invalid.'
        }
        Assert-NoReparseAncestors $script:ReportPath
        if (Test-Path -LiteralPath $script:ReportPath) { throw ('Refusing to overwrite existing QA evidence: ' + $script:ReportPath) }
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($script:ReportPath))
        Assert-NoReparseAncestors $script:ReportPath
    }

    Run-Step 'source artifacts and isolated scope' {
        $script:SetupFullPath = Get-AbsolutePath $SetupPath
        $script:ApplicationFullPath = Get-AbsolutePath $ApplicationPath
        Assert-True ([IO.File]::Exists($script:SetupFullPath)) 'SetupPath must identify an existing file.'
        Assert-True ([IO.File]::Exists($script:ApplicationFullPath)) 'ApplicationPath must identify an existing file.'
        $script:SetupSha256 = Get-Sha256 $script:SetupFullPath
        $script:ApplicationSha256 = Get-Sha256 $script:ApplicationFullPath
        $setupVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($script:SetupFullPath)
        $appVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($script:ApplicationFullPath)
        $version = [regex]::Match($appVersion.ProductVersion, '^\d+\.\d+\.\d+')
        Assert-True $version.Success 'Application artifact needs a semantic product version.'
        $script:ExpectedVersion = $version.Value
        Assert-True ($setupVersion.ProductVersion -eq $script:ExpectedVersion) 'Setup and application release versions must match.'
        $script:Source = [ordered]@{
            setupPath = $script:SetupFullPath; setupSha256 = $script:SetupSha256
            setupFileVersion = $setupVersion.FileVersion; setupProductVersion = $setupVersion.ProductVersion
            applicationPath = $script:ApplicationFullPath; applicationSha256 = $script:ApplicationSha256
            applicationFileVersion = $appVersion.FileVersion; applicationProductVersion = $appVersion.ProductVersion
        }
        return $script:Source
    }

    $suffix = $script:RunId.Substring(0, 24)
    $foreign = New-TestInstance ('qa-foreign-' + $suffix) 'foreign' 'nonowned destination refusal'
    $main = New-TestInstance ('qa-install-' + $suffix) 'installed' 'install, repair, tamper and external uninstall'
    $helper = New-TestInstance ('qa-helper-' + $suffix) 'helper' 'ordinary installed self-uninstaller'
    $outsideSentinel = Join-Path $script:Workspace 'outside-installation-sentinel.txt'
    Write-NewQaFile $outsideSentinel ($script:Utf8.GetBytes('Outside installation boundary: ' + $script:RunId))
    $outsideHash = Get-Sha256 $outsideSentinel

    Run-Step 'refuses a foreign occupied destination' {
        [void][IO.Directory]::CreateDirectory((Assert-OwnedPath $foreign.directory))
        $foreignApp = Join-Path $foreign.directory 'EmergMeshCompanion.exe'
        Write-NewQaFile $foreignApp ($script:Utf8.GetBytes('QA foreign file; never executed. ' + $script:RunId))
        $before = Get-Sha256 $foreignApp
        $result = Invoke-Setup $foreign -NoStartMenu -Purpose 'reject foreign application file'
        Assert-True ($result.exitCode -eq 1) 'Installing into a foreign nonempty folder must fail.'
        Assert-True ((Get-Sha256 $foreignApp) -eq $before) 'The foreign file must remain byte-identical.'
        Assert-True (-not [IO.File]::Exists((Join-Path $foreign.directory '.emergmesh-install-v1'))) 'Foreign destination must not receive an ownership receipt.'
        Assert-Unregistered $foreign
        return [ordered]@{ exitCode = $result.exitCode; preservedSha256 = $before }
    }

    Run-Step 'installs exact application, resources, version and HKCU registration' {
        $result = Invoke-Setup $main -Purpose 'fresh isolated install with QA Start menu shortcut'
        Assert-True ($result.exitCode -eq 0) 'Fresh installation must succeed.'
        return (Assert-Installed $main)
    }

    Run-Step 'repairs the same instance without changing identity or payload' {
        $identity = $main.installationId
        $result = Invoke-Setup $main -Purpose 'repair unchanged owned instance'
        Assert-True ($result.exitCode -eq 0) 'Repair of unchanged owned files must succeed.'
        $state = Assert-Installed $main
        Assert-True ($state.installationId -eq $identity) 'Repair must preserve the installation UUID.'
        return $state
    }

    Run-Step 'refuses to overwrite a modified owned file' {
        $noticePath = Assert-OwnedPath (Join-Path $main.directory 'NOTICE.md')
        $original = [IO.File]::ReadAllBytes($noticePath)
        $originalHash = Get-Sha256 $noticePath
        $tail = $script:Utf8.GetBytes("`nQA intentional modification: " + $script:RunId)
        $changed = New-Object byte[] ($original.Length + $tail.Length)
        [Buffer]::BlockCopy($original, 0, $changed, 0, $original.Length)
        [Buffer]::BlockCopy($tail, 0, $changed, $original.Length, $tail.Length)
        [IO.File]::WriteAllBytes($noticePath, $changed)
        $changedHash = Get-Sha256 $noticePath
        try {
            $result = Invoke-Setup $main -Purpose 'reject modified owned NOTICE'
            Assert-True ($result.exitCode -eq 1) 'Repair must reject a modified owned file.'
            Assert-True ((Get-Sha256 $noticePath) -eq $changedHash) 'Rejected repair must preserve the modified bytes.'
            Assert-True ((Get-Sha256 (Join-Path $main.directory 'EmergMeshCompanion.exe')) -eq $script:ApplicationSha256) 'Rejected repair must leave the app unchanged.'
            $registration = Get-ItemProperty -LiteralPath $main.registry
            Assert-True ($registration.EmergMeshInstallId -eq $main.installationId) 'Rejected repair must retain the existing registration identity.'
            return [ordered]@{ exitCode = $result.exitCode; preservedModifiedSha256 = $changedHash }
        } finally {
            [void](Assert-OwnedPath $noticePath)
            if ([IO.File]::Exists($noticePath)) {
                $current = Get-Sha256 $noticePath
                if ($current -eq $changedHash) { [IO.File]::WriteAllBytes($noticePath, $original) }
                elseif ($current -ne $originalHash) { throw 'NOTICE changed by another writer; its bytes were preserved instead of restoring over them.' }
            }
        }
    }

    Run-Step 'external synchronous uninstall preserves an unrelated sentinel' {
        $sentinel = Join-Path $main.directory ('unrelated-' + $script:RunId + '.txt')
        Write-NewQaFile $sentinel ($script:Utf8.GetBytes('Unrelated test-owned user file: ' + $script:RunId))
        $sentinelHash = Get-Sha256 $sentinel
        $result = Invoke-Setup $main -Uninstall -Purpose 'external synchronous uninstall preserving unrelated sentinel'
        Assert-True ($result.exitCode -eq 2) 'Uninstall with an unrelated preserved file must return code 2.'
        Assert-Unregistered $main
        foreach ($name in ($script:RequiredFiles + @('.emergmesh-install-v1'))) {
            Assert-True (-not [IO.File]::Exists((Join-Path $main.directory $name))) ('Uninstaller must remove its own unchanged file: ' + $name)
        }
        Assert-True ((Get-Sha256 $sentinel) -eq $sentinelHash) 'Unrelated sentinel must remain byte-identical.'
        Assert-True ((Get-Sha256 $outsideSentinel) -eq $outsideHash) 'Adjacent outside-installation sentinel must remain byte-identical.'
        $script:BoundaryObserved = $true
        $detail = [ordered]@{ exitCode = $result.exitCode; preservedSentinelSha256 = $sentinelHash; registryRemoved = $true; shortcutRemoved = $true }
        Remove-OwnedQaFile $sentinel
        Remove-EmptyQaDirectory $main.directory
        return $detail
    }

    Run-Step 'installed Uninstall.exe helper reaches final FS and HKCU state' {
        $install = Invoke-Setup $helper -Purpose 'fresh instance for native self-uninstaller'
        Assert-True ($install.exitCode -eq 0) 'Helper test installation must succeed.'
        [void](Assert-Installed $helper)
        $uninstaller = Assert-OwnedPath (Join-Path $helper.directory 'Uninstall.exe')
        # Deliberately omit --install-dir and --instance: the ordinary installed
        # uninstaller must discover both from its own adjacent receipt.
        $parent = Invoke-Native -Executable $uninstaller -Arguments @('--uninstall', '--silent') -Purpose 'ordinary installed self-uninstaller with native cleanup delegation'
        Assert-True ($parent.exitCode -eq 0) 'The installed uninstaller must accept cleanup delegation.'
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $complete = $false
        do {
            $complete = -not (Test-Path -LiteralPath $helper.directory) -and
                -not (Test-Path -LiteralPath $helper.registry) -and
                -not (Test-Path -LiteralPath $helper.shortcut)
            if ($complete) { break }
            Start-Sleep -Milliseconds 100
        } while ($timer.Elapsed.TotalSeconds -lt $HelperTimeoutSeconds)
        $timer.Stop()
        Assert-True $complete ('Native cleanup did not reach final state within ' + $HelperTimeoutSeconds +
            ' seconds. directory=' + (Test-Path -LiteralPath $helper.directory) +
            ', registry=' + (Test-Path -LiteralPath $helper.registry) +
            ', shortcut=' + (Test-Path -LiteralPath $helper.shortcut))
        Assert-Unregistered $helper
        Assert-True ((Get-Sha256 $outsideSentinel) -eq $outsideHash) 'Self-uninstall must preserve the adjacent outside sentinel.'
        return [ordered]@{ parentExitCode = $parent.exitCode; finalStateObserved = $true; pollMs = $timer.ElapsedMilliseconds; helperTimeoutSeconds = $HelperTimeoutSeconds }
    }

    Run-Step 'source artifacts remain unchanged' {
        Assert-True ((Get-Sha256 $script:SetupFullPath) -eq $script:SetupSha256) 'The supplied Setup artifact must remain unchanged.'
        Assert-True ((Get-Sha256 $script:ApplicationFullPath) -eq $script:ApplicationSha256) 'The supplied application artifact must remain unchanged.'
        return [ordered]@{ sourceArtifactsUnchanged = $true; outsideSentinelUnchanged = ((Get-Sha256 $outsideSentinel) -eq $outsideHash) }
    }
} catch {
    $script:Failure = $_.Exception.Message
} finally {
    # Cleanup never scans another installation or enumerates/deletes global
    # application profiles. Failed cases may retain evidence if ownership is
    # not provable. The normal/main instance is never a cleanup candidate.
    if (-not [string]::IsNullOrEmpty($script:Workspace) -and
        -not [string]::IsNullOrEmpty($script:MarkerPath) -and
        [IO.File]::Exists($script:MarkerPath)) {
        foreach ($instance in $script:Instances.ToArray()) {
            try {
                [void](Assert-OwnedPath $instance.directory)
                $receiptPath = Join-Path $instance.directory '.emergmesh-install-v1'
                if ([IO.File]::Exists($receiptPath) -and -not [string]::IsNullOrEmpty($script:SetupFullPath)) {
                    [void](Read-Receipt $instance)
                    $result = Invoke-Setup $instance -Uninstall -Purpose 'finally cleanup of the same owned GUID instance'
                    if ($result.exitCode -ne 0 -and $result.exitCode -ne 2) { throw ('Scoped cleanup returned exit ' + $result.exitCode) }
                }
                [void]$script:Cleanup.Add([pscustomobject]@{ instance = $instance.name; phase = 'owned installer cleanup'; status = 'PASS' })
            } catch {
                [void]$script:Cleanup.Add([pscustomobject]@{ instance = $instance.name; phase = 'owned installer cleanup'; status = 'RETAINED'; reason = $_.Exception.Message })
            }
        }
        foreach ($path in @($script:CreatedFiles.Keys)) {
            try { Remove-OwnedQaFile $path }
            catch { [void]$script:Cleanup.Add([pscustomobject]@{ path = $path; phase = 'exact test file cleanup'; status = 'RETAINED'; reason = $_.Exception.Message }) }
        }
        foreach ($instance in $script:Instances.ToArray()) {
            try {
                Remove-EmptyQaDirectory $instance.directory
                if (Test-Path -LiteralPath $instance.registry) { throw 'Scoped registration remains; it was preserved as failure evidence.' }
                if (Test-Path -LiteralPath $instance.shortcut) { throw 'Scoped shortcut remains; it was preserved as failure evidence.' }
                [void]$script:Cleanup.Add([pscustomobject]@{ instance = $instance.name; phase = 'final scope check'; status = 'PASS' })
            } catch {
                [void]$script:Cleanup.Add([pscustomobject]@{ instance = $instance.name; phase = 'final scope check'; status = 'RETAINED'; reason = $_.Exception.Message })
            }
        }
    }
}

$cleanupRetained = @($script:Cleanup.ToArray() | Where-Object { $_.status -eq 'RETAINED' })
$passed = [string]::IsNullOrEmpty($script:Failure) -and $cleanupRetained.Count -eq 0 -and $script:Steps.Count -eq 8
$report = [ordered]@{
    schema = 'emergmesh.native.installer-smoke.v1'
    runId = $script:RunId
    startedUtc = $script:StartedUtc
    finishedUtc = [DateTime]::UtcNow.ToString('o')
    powershellVersion = $PSVersionTable.PSVersion.ToString()
    passed = $passed
    exitCode = $(if ($passed) { 0 } else { 1 })
    failure = $script:Failure
    assertions = $script:Assertions
    workspace = $script:Workspace
    reportPath = $script:ReportPath
    reportSaved = $false
    source = $script:Source
    instances = $script:Instances.ToArray()
    steps = $script:Steps.ToArray()
    commands = $script:Commands.ToArray()
    cleanup = $script:Cleanup.ToArray()
    scope = [ordered]@{
        normalInstanceTargeted = $false
        desktopShortcutRequested = $false
        normalAutostartOrCredentialsReadOrChanged = $false
        adjacentBoundarySentinelTested = $script:BoundaryObserved
        recursiveDeletionUsed = $false
        nativeTempHelpersDeletedByHarness = $false
        retainedEvidence = 'The report is saved at reportPath; the GUID workspace retains .qa-owner. Unproven or modified files are preserved. Native cleanup helper copies may remain in the current-user Temp directory.'
    }
}
try {
    if (-not [string]::IsNullOrEmpty($script:ReportPath)) {
        if ($script:ExplicitReportPath) { Assert-NoReparseAncestors $script:ReportPath }
        else { [void](Assert-OwnedPath $script:ReportPath) }
        if (Test-Path -LiteralPath $script:ReportPath) { throw ('Refusing to overwrite existing QA evidence: ' + $script:ReportPath) }
        $report.reportSaved = $true
        $json = $report | ConvertTo-Json -Depth 12
        $bytes = $script:Utf8.GetBytes($json + "`r`n")
        $stream = [IO.File]::Open($script:ReportPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
    } else { throw 'No report path was available after preflight failure.' }
} catch {
    $report.reportSaved = $false
    $report.passed = $false
    $report.exitCode = 1
    $report['reportWriteError'] = $_.Exception.Message
}
$report | ConvertTo-Json -Depth 12
exit ([int]$report.exitCode)
