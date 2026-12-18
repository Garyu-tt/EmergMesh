# Windows endpoint staging — 2026-12-18

## Verified scope

The endpoint package was staged beside the existing EmergMeshAudio-R01 client,
under `%USERPROFILE%\EmergMeshAudio-R01\r02`. The R01 interpreter created a new
`r02\.venv` with `include-system-site-packages = false`. Package installation
used only that new interpreter. The R01 environment and system audio selection
were not modified by the staging commands.

The initial steps below are runtime/code deployment checks and did not open a
physical microphone, player, translation session or GUI. No Opus DLL was
downloaded. Subsequent real single-direction Muted/Original WASAPI passes are
recorded separately in [WASAPI_ACCEPTANCE_20261218.md](WASAPI_ACCEPTANCE_20261218.md).

## Installed environment

The selected Windows host reports Windows 11; the installed interpreter is
64-bit Python 3.12.10. Main dependencies were pinned as follows:

| Package | Installed version | Purpose |
| --- | --- | --- |
| NumPy | 2.5.5 | PCM buffers and feature calculations |
| SciPy | 1.18.1 | Model-copy resampling and signal analysis |
| SoundCard | 0.4.6 | WASAPI device discovery and subsequent audio sessions |
| aiohttp | 3.14.5 | WebSocket connection and bounded HTTP Upgrade |

NumPy, SciPy and SoundCard match the versions discovered in the existing R01
environment. aiohttp is the added endpoint transport dependency. The complete
observed package set is saved in
[requirements-endpoint-windows.lock](requirements-endpoint-windows.lock).
The isolated installation completed with exit code 0. No CUDA/model packages
were included in this endpoint environment.

## Artifact integrity

The initial endpoint bundle contained 14 source/document/test files, plus its
manifest. It was transmitted as base64, decoded locally and checked before any
extraction. The installer rejected unknown members, path traversal, duplicate
members and existing files with different content. It then read every installed
file back and compared SHA-256 with the manifest.

Initial ZIP SHA-256:

```text
936a3579617eb678c01540c59ee68ec231efc2669f1f505008e859a0c1260a45
```

The private-CA extension was applied as a two-file update to `endpoint.py` and
`ENDPOINT.md`. The updater verified the entire old manifest/file set, preserved
the two previous files, replaced only the expected files and verified the new
14-file manifest. The same runtime checks below passed again after the update.

Endpoint base ZIP SHA-256 after the CA update:

```text
09fc162ab5e59405bee7cabc690c7c4c574bcc10c20de9ce49bec73924550fcb
```

Endpoint base manifest SHA-256 after the CA update:

```text
2f2551dd09a76c7ffd28de91ce8d479264927a53784c569d53679e14b1edee5b
```

## Observed checks

| Check on staged Windows runtime | Observed result |
| --- | --- |
| Bundle/file hash verification | 14 package files verified |
| `python -m labs.voice_translation.endpoint --help` | Exit 0 |
| `python -m labs.voice_translation.endpoint --list-devices` | Exit 0; explicit input/output inventory produced |
| Audio/session/prosody unit tests | 29 passed, 0.050 seconds |
| `import tkinter` | Exit 0; no Tk window created |

The original command outputs and private device IDs are retained in the R02
staging directory, outside source control:

- `artifact_manifest.json`, `stage_verify.json`;
- `runtime_install_status.json`, `runtime_install_report.json`, `runtime_install.log`;
- `requirements-runtime.lock`, `runtime_verify.json`;
- `endpoint_help.stdout.txt`, `endpoint_devices.private.json`;
- `kernel_tests.stderr.txt` and per-command stdout/stderr files.

The shared Linux tests separately exercise real localhost PCM/Opus WebSockets
and private-CA WSS. Successful device enumeration on Windows does not prove
capture/playback, native Windows Opus loading or actual TLS connection to the
deployed worker.

## Acceptance harness staging

The separate real-loopback runner, its logic tests and `ACCEPTANCE.md` were
then staged as three additional files. Its CLI help returned exit 0. No audio,
GUI, network or GPU session was started by these staging checks.

The fixture-preparation audit found that encoding an intermediate resampled
PCM frame could clip interpolation overshoot before the intended attenuation.
The runner now keeps resampling and fixed attenuation in float, then encodes
the final fixture to PCM16 once. Its report records the original full-scale
sample count, the float peak, the applied gain and the prepared PCM hash.
The 0.12 value is a peak ceiling; each clip has its own fixed gain, at most 1.

The updated three-file bundle was verified on Windows, with the three prior
versions retained under `staging_backup_before_fixture_float_gain`. All nine
acceptance logic tests passed in the isolated Windows environment in **0.212
seconds**. They exercise explicit synthetic fixtures and fakes, not hardware
audio. The final bundle and manifest hashes are:

```text
ZIP       b8d673dcdb9f285915873c356b37772b8c1c606eb1e1e864d1673e771e0f396a
manifest  304205c11fb4bcc48fa293519e87aa889c5bdc2abf48f84fc5a4e43610773c13
```

`acceptance_stage_verify_float_gain.json` records installed-file verification.
The retained local `acceptance_runtime_verify_float_gain.json` also includes
the actual Windows test output. See [ACCEPTANCE.md](ACCEPTANCE.md) for private
configuration, the bounded child process, routing checks and honest clock
labels. This harness deployment is not a completed real-loopback pass.

For subsequent old/new comparisons, use the same prepared PCM48 fixture in
both playback paths, or derive both model inputs from one recorded input
loopback. An unattenuated mono16 network benchmark is a different input;
even a fixture with gain 1 can have different samples after 16-to-48-to-16
resampling. Preserve that distinction in comparison labels and hashes.

## Remaining live acceptance

Use the selected endpoint's exact IDs in a private JSON. Supply the existing
bearer through its named environment variable and, for private TLS, the public
CA PEM through `ca_file`. Keep both routes Muted until the planned test starts.
See [ENDPOINT.md](ENDPOINT.md) for mode, routing and measurement semantics.

The initial code staging has no measured DAC onset, active-translation mute
residual, translation RTF, GPU memory/utilization, audible model comparison or
two-way recovery result. The subsequent Muted/Original checks do establish the
selected real virtual input/output route, with the timing limitations in their
separate report. Remaining measurements must come from the configured translated
session and the same licensed/consenting audio corpus used for the comparison.

To roll back endpoint selection, stop the R02 process and use the existing R01
client. Staging alone has not changed defaults, started a service or replaced
that client. Keep deployment logs and artifacts until acceptance is complete.
