# EmergMesh Companion 0.6.0 — Windows test bundle

This package contains native Windows x64 test executables for the application
and the complete ExoUI 0.2 dependency. Inclusion in the ZIP is not evidence that a
test has run. Actual test reports, screenshots and measurements accompany each
release separately.

## Standalone tests

Run these in an interactive Windows user session. Each returns a nonzero exit
code on failure. Platform/dialog/input fixtures use their own temporary profiles
or windows. They do not operate production EmergMesh infrastructure.

```powershell
$tests = @(
  'EmergMeshCoreTests.exe', 'EmergMeshLayoutTests.exe',
  'EmergMeshPlatformTests.exe', 'EmergMeshLiveTests.exe',
  'EmergMeshTopologyTests.exe', 'exoui_widget_tests.exe',
  'exoui_layout_tests.exe', 'exoui_polish_tests.exe',
  'exoui_graph_tests.exe', 'exoui_win32_input_tests.exe',
  'exoui_win32_dialog_tests.exe', 'exoui_consumer_example.exe'
)
foreach ($test in $tests) {
  & (Join-Path $PWD $test)
  if ($LASTEXITCODE -ne 0) { throw "Failed: $test" }
}
```

`exoui_graph_benchmark.exe` prints JSON with CPU scene construction timings for
100, 1000, 5000 and 10000 nodes. It is not a GPU/Present or physical-input latency
measurement. Preserve all cases and outliers with the host and compiler details.

## Real application window and installer

The application and Setup are separate release files. Use unique absolute report
paths and isolated profiles, as enforced by the runners:

```powershell
./tests/run_native_ui.ps1 -ApplicationPath C:/release/EmergMeshCompanion.exe -ReportPath C:/qa/ui-results.json
./tests/installer_smoke.ps1 -SetupPath C:/release/EmergMesh-Companion-0.6.0-Setup-x64.exe -ApplicationPath C:/release/EmergMeshCompanion.exe -ReportPath C:/qa/installer-results.json
```

The native UI runner's `-AllowSoftware` option is for functional CI only. Software
rendering does not qualify as hardware visual acceptance. Screenshots require an
interactive native HWND with a newly presented hardware frame.

## Actual R05 gateway and WinHTTP

`EmergMeshLiveHttpTests.exe` is **not a standalone smoke test**. It requires the
isolated R05 gateway harness and a disposable credential supplied by that
harness. Do not pass real credentials as command arguments.

The package includes the harness, read-only loopback bridge and upstream source
lock. Obtain the exact gateway commit recorded in `labs/r05-upstream.lock.json`
and the project's Node 22.16.0 runtime. The launcher verifies both before testing:

```powershell
./tests/run_live_gateway.ps1 -NodePath C:/tools/node-v22.16.0/node.exe -UpstreamPath C:/qa/r05-upstream -NativeDecoderPath ./EmergMeshLiveTests.exe -NativeHttpPath ./EmergMeshLiveHttpTests.exe -ReportPath C:/qa/r05-results.json
```

The gateway fixture creates a unique disposable SQLite database, loopback HTTP
listener and server-owned credential. It tests denial, scope reduction, expiry,
revocation, recovery, cancellation and absence of effectful writes. It is an
isolated real implementation test with explicitly synthetic lab resources, not
evidence of a production service or observed device inventory.

For nine actual Live application frames, the separate visual harness uses the
same pinned gateway and a new temporary profile. Both evidence destinations must
be absolute and nonexistent:

```powershell
& C:/tools/node-v22.16.0/node.exe ./tests/r05_visual_integration.mjs C:/qa/r05-upstream C:/release/EmergMeshCompanion.exe C:/qa/new-live-captures C:/qa/new-live-report.json
```

This explicitly isolated QA path supplies `--live-lab-endpoint` together with
`--visual-capture`, a new absolute `--profile`, and a disposable credential in the
child's private environment. It is not a production connection method or a
replacement for the normal Live connection consent dialog.

The optional GPL Exoboot external-consumer fixture is not redistributed in this
bundle; reproduce it with the separately pinned Exoboot checkout and ExoUI's
documented opt-in CMake target. Core input conformance and layer checks remain
separate coordinated ExoUI work, not an assertion that every platform adapter is
finished.
