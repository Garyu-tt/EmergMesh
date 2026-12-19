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
  'EmergMeshTopologyTests.exe', 'EmergMeshPersonalWorkspaceTests.exe',
  'exoui_widget_tests.exe',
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

## Startup, idle CPU and memory on Windows

`tests/measure_windows.ps1` runs five fresh application processes with separate
GUID-scoped profiles, three seconds of settling and 60 seconds of idle sampling
per process at a nominal 500 ms interval. Use new absolute report/profile paths
and substitute the full reviewed build identifiers below:

```powershell
./tests/measure_windows.ps1 -ApplicationPath C:/release/EmergMeshCompanion.exe -ReportPath C:/qa/new-idle.json -ProfileRoot C:/qa/new-idle-profiles -ApplicationRevision "FULL_APP_COMMIT" -ExoUIRevision "FULL_EXOUI_COMMIT" -SourceTreeSha256 "APP_SOURCE_TREE_SHA256" -ExpectedApplicationSha256 "APP_EXE_SHA256"
```

The expected EXE hash is checked before measurement. The report retains raw
samples, working set, private committed bytes, the separate private-working-set
counter, process CPU, handles/threads, readiness and cleanup results. Native
`startup_ms` excludes the Windows loader; it is not a complete cold-start metric.
A bounded 30-second counter-provider preflight queries only the script's own
PID before starting the measured children. It does not extend the five-second
deadline of the queries used during measurement; failures remain in the report.

Run this after the other Windows QA operator has handed off the machine. The
script closes only its own child process objects, with cached-handle/start-time
identity checks and a bounded fallback. It does not terminate other applications
or delete the isolated profiles. To take a screenshot, optionally use
`-FinalCaptureHoldSeconds 30`: the final owned HWND is identified in a marker
after **all** timed samples, and is then held briefly for the separate capture
operator. The script does not automate screenshots during the measured interval.
This idle measurement is separate from the topology frame benchmark and does not
measure GPU utilization, GPU memory or input-to-photon latency.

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

For 55 actual Live application frames, the separate visual harness uses the
same pinned gateway and a new temporary profile. Both evidence destinations must
be absolute and nonexistent:

```powershell
& C:/tools/node-v22.16.0/node.exe ./tests/r05_visual_integration.mjs C:/qa/r05-upstream C:/release/EmergMeshCompanion.exe C:/qa/new-live-captures C:/qa/new-live-report.json
```

This explicitly isolated QA path supplies `--live-lab-endpoint` together with
`--visual-capture`, a new absolute `--profile`, and a disposable credential in the
child's private environment. Its companion `r05_visual_phases.mjs` file must be
present. The server-owned verifier changes grants through authenticated zero,
one (a real 96-character ID in the disposable store), several, reduced scope,
denied and recovered states. The three cardinality states are captured wide and
narrow at 100%, 125%, 150%, 175% and 200% explicit renderer DPI. Long cards also
receive a scrolled capture. This does not change Windows monitor scaling; each
frame records both OS and renderer DPI and the actual physical dimensions.

Every PNG must come from a newly presented hardware frame. Metadata records the
actual source revision, exact synthetic IDs, presentation state and available
source actions. The final stop activates the actual personal Disconnect action
through the shared Surface Enter path; it is not a physical keyboard test.

After the visual process stops its own worker, the harness starts one additional
ordinary instance with only the same `--profile` and a `--benchmark` path. That
instance receives no token, endpoint or visual/self-test arguments. At least two
new authenticated gateway reads prove that normal startup reused the profile's
existing Windows credential. Its first hardware frame, process ID and graceful
`CloseMainWindow` cleanup are recorded in `normal-startup.json` and
`normal-startup-auth.json`. This proof does not capture the second instance's
post-authorization UI. Both owned processes must exit normally, the exact
disposable Windows credential must be erased, and the listener must close.

The handshake is confined to this fresh loopback lab. Each phase has a 15-second
deadline, the normal-startup handoff has 30 seconds, and the harness has a
120-second overall limit. Forced termination fails acceptance and retains the
private profile location if credential cleanup could not be verified. No
ordinary profile, Windows DPI setting or production infrastructure is changed.

The authority-side handshake can also be qualified without Windows:

```powershell
& C:/tools/node-v22.16.0/node.exe ./tests/r05_visual_phases_tests.mjs C:/qa/r05-upstream
```

That portable check exercises the actual pinned gateway, grant changes, the
long ID, rejection of out-of-order/malformed phase files and unchanged SQL
state. It is not a Windows UI or credential test.

The optional GPL Exoboot external-consumer fixture is not redistributed in this
bundle; reproduce it with the separately pinned Exoboot checkout and ExoUI's
documented opt-in CMake target. Core input conformance and layer checks remain
separate coordinated ExoUI work, not an assertion that every platform adapter is
finished.
