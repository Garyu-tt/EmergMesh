param(
    [Parameter(Mandatory=$true)][string]$NodePath,
    [Parameter(Mandatory=$true)][string]$UpstreamPath,
    [Parameter(Mandatory=$true)][string]$NativeDecoderPath,
    [Parameter(Mandatory=$true)][string]$NativeHttpPath,
    [Parameter(Mandatory=$true)][string]$ReportPath
)
$ErrorActionPreference = 'Stop'
foreach ($candidate in @($NodePath,$NativeDecoderPath,$NativeHttpPath)) {
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw 'Required executable is missing.' }
}
if (-not (Test-Path -LiteralPath $UpstreamPath -PathType Container)) { throw 'Pinned gateway checkout is missing.' }
$nodeVersion = (& $NodePath --version).Trim()
if ($nodeVersion -ne 'v22.16.0') { throw 'This acceptance runner requires the project-pinned Node 22.16.0.' }
$integration = Join-Path $PSScriptRoot 'r05_bridge_integration.mjs'
$reportDirectory = Split-Path -Parent ([IO.Path]::GetFullPath($ReportPath))
[IO.Directory]::CreateDirectory($reportDirectory) | Out-Null
$errorPath = [IO.Path]::GetFullPath($ReportPath) + '.stderr.log'
$previousPreference = $ErrorActionPreference
try {
    # Node 22 emits an experimental SQLite notice on stderr. Preserve it; gate
    # on the actual exit code and structured acceptance result below.
    $ErrorActionPreference = 'Continue'
    $result = & $NodePath $integration ([IO.Path]::GetFullPath($UpstreamPath)) ([IO.Path]::GetFullPath($NativeDecoderPath)) ([IO.Path]::GetFullPath($NativeHttpPath)) 2> $errorPath
    $code = $LASTEXITCODE
} finally { $ErrorActionPreference = $previousPreference }
$json = $result -join "`n"
[IO.File]::WriteAllText([IO.Path]::GetFullPath($ReportPath), $json + "`n", [Text.UTF8Encoding]::new($false))
if ($code -ne 0) { throw 'Isolated R05 gateway acceptance failed; inspect the saved report and fixed diagnostics.' }
$parsed = $json | ConvertFrom-Json
if ($parsed.ok -ne $true -or $parsed.nativeWinHTTP -ne $true -or $parsed.isolatedLab -ne $true) { throw 'The acceptance report did not confirm an actual isolated WinHTTP run.' }
Write-Output $json
