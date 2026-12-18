param(
    [Parameter(Mandatory=$true)][string]$ApplicationPath,
    [string]$ReportPath,
    [switch]$AllowSoftware
)
$ErrorActionPreference = 'Stop'
$application = (Resolve-Path -LiteralPath $ApplicationPath).Path
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('EmergMesh-UI-QA-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($testRoot) | Out-Null
if ([string]::IsNullOrWhiteSpace($ReportPath)) { $ReportPath = Join-Path $testRoot 'native-ui-results.json' }
$ReportPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ReportPath)
if (Test-Path -LiteralPath $ReportPath) { throw 'Choose a new report path; existing QA evidence is not overwritten.' }
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($ReportPath)) | Out-Null
$profile = Join-Path $testRoot 'profile'
$arguments = @('--profile', ('"' + $profile + '"'), '--self-test', ('"' + $ReportPath + '"'))
if ($AllowSoftware) {
    # Functional CI may use WARP. Physical visual captures always require hardware.
    $arguments += '--allow-software-qa'
}
$process = Start-Process -FilePath $application -ArgumentList $arguments -PassThru
$process.Handle | Out-Null
if (-not $process.WaitForExit(60000)) {
    $process.Kill()
    $process.WaitForExit()
    throw 'The isolated native UI test exceeded 60 seconds; its own process was stopped.'
}
$exitCode = $process.ExitCode
if (-not (Test-Path -LiteralPath $ReportPath -PathType Leaf)) { throw ('Native UI report missing; process exit: ' + $exitCode) }
$report = Get-Content -LiteralPath $ReportPath -Raw -Encoding UTF8 | ConvertFrom-Json
Get-Content -LiteralPath $ReportPath -Raw -Encoding UTF8
if ($exitCode -ne 0 -or -not $report.passed -or @($report.checks).Count -lt 1 -or @($report.checks | Where-Object {-not $_.pass}).Count -gt 0) {
    throw ('Native UI test failed; process exit: ' + $exitCode)
}
Write-Output ('Verified native UI report: ' + $ReportPath)
exit 0
