# Prepared WASAPI repeats after the guarded SoundCard correction

Status: **executed once on the target on 2026-12-18** using the commands and
distinct result directories below. The SoundCard correction was actually
applied and verified. Preserve all seven earlier results and these three new
results, including their failures. A further repeat must use a new directory
and a newly recorded hardware lease; the commands below are the executed
protocol, not instructions to overwrite its evidence.

Observed results: Original passed the existing first-two-second correlation
check but failed full-six-second continuity, with seven warnings during the
useful phrase. Duplex passed the scoped isolation/mute checks with outgoing
correlation 0.99962 and incoming first translated read-return at 4953 ms;
eight recording discontinuity warnings remained. The recovery injection
succeeded (worker stop about 0.81 s, actual stopped pause about 2 s), all
services were restored, but the endpoint did not reconnect within the
ten-second observation window. The actual model-ready timestamp inside that
window is unknown. All three are still diagnostic Piper control results;
neither identity nor the three-second speech latency goal is accepted.

Verified export: 35 allowlisted files, 4,246,725-byte ZIP, SHA256
`e7920a6a62a932abf17413227482ff44ec491c000a465af6c8821a82952fe981`.
The private evidence includes all WAVs and clocks, source/patch preflight,
remote recovery supervisor and per-member hashes. The findings supplement
the earlier [acceptance report](WASAPI_ACCEPTANCE_20261218.md).

## 1. Readiness gate and source synchronization

Do not open an audio device until all of these conditions are recorded:

- The Cosy/Chatter benchmark owner has finished its owned jobs, released the
  hardware lease, and verified restoration of the old services. Record the
  relevant job completion/PID evidence; do not infer inactivity from a missing
  console window or a low GPU sample alone.
- Root records `active` state for `emergmesh-r02-worker`, `emergmesh-s2st@0` and
  `emergmesh-s2st@1`, and authenticated/ready health through the real TLS relay.
  Also record the relay/worker revisions and actual configured ASR/MT/TTS types.
  Never dump an Environment/EnvironmentFile, token, private connection JSON or
  HTTP authorization header into the evidence stream.
- These are repeats of the **fixed Piper control path**. The unchanged FLEURS
  harness sends no live voice permission grant. An identity-required Chatterbox
  configuration therefore must not be substituted into these comparison runs.
  Any temporary root-owned configuration switch needs explicit recorded
  before/after hashes and restoration; do not alter it from the audio runner.
- There are no owned benchmark/download/build/conversion jobs or active model
  requests competing with the run. Record several pre-run CPU/GPU utilization
  samples, available host RAM and GPU memory. Existing idle resident model
  allocations are recorded, not treated as pooled VRAM or proof of load.
  An uncertain workload state fails this setup gate; wait for its owner.
- Root completes its final endpoint/runtime synchronization, including the new
  voice protocol dependencies. The reviewed `endpoint.py` is 60,940 bytes with
  SHA256 `55ddea908e800e1e4b74382d35d8bef61ef6d770f47f4185254473050442d12c`.
  If a later intentional source change is needed, generate a new explicit
  runtime manifest and review the new hash before running; do not silently
  accept a mismatch.
- No owned endpoint/acceptance process from an earlier invocation is alive.
  Do not kill unrelated user applications or change Windows audio defaults,
  external mixer routes, gain controls, device selection or physical devices.

The frozen audiofix ZIP contains ten allowlisted harness/patch/test/doc files
and its manifest. **It does not contain `endpoint.py`**, and the staging helper
does not permit that path. It cannot roll back the new endpoint. It also does
not provide the final endpoint synchronization; root must do that separately.

Frozen deployment inputs, to be transferred by the root using the authorized
transport before the following commands:

| File | SHA256 |
| --- | --- |
| `audiofix_stage_payload_20261218.zip` (48,015 bytes; transferred as its existing `.b64`) | `ef38013899c5f06d56226300f5fbb87a3784fc2460c6699e0596673c54c1570d` |
| `audiofix_stage_manifest_20261218.json` | `e79e8d36b978d4508e4611984c6787ecc78ab6e6bd63c12fe328f74f6d7442e1` |
| `stage_audiofix_20261218.py` | `cc60c92ab82306650b05dc110914b8316cc24fb7949d5383e21788575d1c2792` |

In the leased Windows terminal, use the existing isolated R02 environment:

```powershell
$R02Root = Join-Path $env:USERPROFILE 'EmergMeshAudio-R01\r02'
$R02Python = Join-Path $R02Root '.venv\Scripts\python.exe'
Set-Location $R02Root
& $R02Python .\stage_audiofix_20261218.py
if ($LASTEXITCODE -ne 0) { throw 'audiofix_stage_failed' }
if ((Get-FileHash .\labs\voice_translation\endpoint.py -Algorithm SHA256).Hash.ToLowerInvariant() -ne '55ddea908e800e1e4b74382d35d8bef61ef6d770f47f4185254473050442d12c') { throw 'final_endpoint_hash_mismatch' }
& $R02Python -m labs.voice_translation.patch_soundcard_wasapi --apply
if ($LASTEXITCODE -ne 0) { throw 'soundcard_guarded_patch_failed' }
& $R02Python -m labs.voice_translation.patch_soundcard_wasapi --verify
if ($LASTEXITCODE -ne 0) { throw 'soundcard_guarded_verify_failed' }
& $R02Python -m labs.voice_translation.endpoint_acceptance --help
& $R02Python -m unittest labs.voice_translation.tests.test_soundcard_patch labs.voice_translation.tests.test_acceptance_warning_io labs.voice_translation.tests.test_endpoint_acceptance
if ($LASTEXITCODE -ne 0) { throw 'audiofix_logic_tests_failed' }
```

The helper only accepts the actual SoundCard0.4.6 source hash
`5ab62ea6bd3d3d2ae495241e5e7b9de5cdbd9076d4809ebbadb1ea03f463dde6`
and the expected corrected hash
`13c8566dcd76fe8ad09c2ef16992379c7922b7a702d472a1574cf6113065d044`.
It backs up the source in R02 and refuses another environment/source version.
The original R01 venv and global packages are outside its allowed target.
Verification runs the real method against fake buffers; it opens no device.

Record successful stage, patch verification and test results. Confirm the
new endpoint source hash again after staging. Each following run performs its
own fresh quiet-bus and Muted leakage probe; there is no bypass option.

## 2. Original control: unchanged input, route and waveform criterion

Use the existing private incoming config, In5 source loopback to VAIO3 sink,
RU1926 first six seconds and the same prepared gain/PCM fixture. The harness
does not connect to a model for Original. The new result directory must not
exist beforehand.

```powershell
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-incoming.json --mode Original --clip-seconds 6 --post-roll-s 1 --timeout-s 25 --output .\results\wasapi_original_ru_postfix_20261218_01
$OriginalRepeatExit = $LASTEXITCODE
```

The previous Original comparison remains `wasapi_original_ru_20261218_01`:
correlation 0.9987155, fitted gain 0.9974278, no reported discontinuities.
The existing required correlation is **at least 0.9**. The analysis fit does
not modify stored WAVs. Compare the exact fixture hash, input and output PCM,
warning count/owners, record-read timing and player timing with that run.
Do not promote a changed correlation threshold or analysis window into a pass.

Maximum audio-child run: 25 s, plus at most the supervisor's 2 s termination
wait if its owned child exceeds the deadline. Preserve a timeout/watchdog as
failure. Complete this run and verify cleanup before starting duplex.

## 3. Same duplex isolation repeat

The existing private duplex diagnostic6 config retains four distinct virtual
buses, incoming RU1926 and outgoing EN1904, and the same fixed gains. Four
trace recorders and both endpoint capture owners remain enabled. Do not remove
a trace/capture channel or shift, repeat, normalize or replace the outgoing
speech merely to make the prior failed case pass.

```powershell
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-duplex-diagnostic-age6.json --mode Translated --original-direction outgoing --mute-direction incoming --mute-after-output-s 0.2 --clip-seconds 6 --post-roll-s 6 --timeout-s 35 --output .\results\wasapi_duplex_isolation_diagnostic6_postfix_20261218_01
$DuplexRepeatExit = $LASTEXITCODE
```

Required checks are unchanged: incoming translated output is active when it
is muted; outgoing Original output is active at that same request, its epoch
does not change, and its activity continues afterwards; outgoing waveform
correlation is at least 0.9; no pipeline drops; all capture/player/network owners
stop. If the natural EN clip is paused at that time, preserve an unexercised
result. An unchanged epoch alone is insufficient. Report the observed last
active output block and device close event with capture-buffer uncertainty;
do not label them actual DAC residual.

Maximum audio-child run: 35 s plus at most 2 s watchdog termination. Compare
against `wasapi_duplex_isolation_diagnostic6_20261218_01` (97 warnings,
correlation 0.624452657 and inactive outgoing output at the mute request).
The source correction and asynchronous warning writer are both applied in
this repeat, so improvement would not by itself identify their individual
contributions. New warnings remain evidence, never suppressed as harmless.

The admission limit stays **6 s in the separate diagnostic config**. Preserve
`latency_goal_status=noncompliant_diagnostic_limit`. The original goal3 config
and its failed run remain unchanged. This control repeat cannot establish the
required voice identity, expressiveness or three-second latency SLO.

## 4. Recovery after the worker WebSocket shutdown correction

Root must first verify that the corrected worker source is deployed and
running, including active WebSocket closure on shutdown. `systemctl active`
alone does not prove that the restarted model is ready: confirm worker/relay
health too. Repeat the same six-second incoming fixture, diagnostic6 gate,
two 10-second observation windows, six-second post-rolls and 55-second audio
deadline.

Use the prepared private `run_recovery_acceptance_postfix_20261218.py`, copied
to the R02 root. Its new names must be distinct from the existing failed `_01`
evidence. It invokes the following acceptance command and sends the remote
action only after the actual `awaiting_root_controlled_server_disconnect`
event:

```powershell
& $R02Python .\run_recovery_acceptance_postfix_20261218.py
$RecoveryRepeatExit = $LASTEXITCODE
```

Underlying acceptance command for review (do **not** start a second copy):

```powershell
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-incoming-diagnostic-age6.json --mode Translated --recovery-wait-s 10 --clip-seconds 6 --post-roll-s 6 --timeout-s 55 --output .\results\wasapi_recovery_ru_diagnostic6_postfix_20261218_01
```

Only `emergmesh-r02-worker` is stopped. The VM105-owned supervisor records all
three worker service states, requests stop with an 8-second command timeout,
waits two seconds only after successful stop, and always requests start in
`finally` with a 30-second timeout. It records actual pause/restore timestamps
on the VM105 clock. It does not stop the relay, optional TTS or old Seamless
workers. A stop timeout is a failed outage injection, not a successful two-
second disconnect. Do not kill this restoration supervisor when the Windows
audio deadline is reached.

The Windows audio supervisor owns its audio child: 55 s deadline and at most
2 s kill/wait. The private outer wrapper has a 60-second run budget; if there
is insufficient time for final QGA verification it records verification pending
and returns failure. Collect/verify restoration in a **separate read-only** step
after audio has stopped:

```powershell
& $R02Python .\run_recovery_acceptance_postfix_20261218.py --collect
$RecoveryCollectionExit = $LASTEXITCODE
```

Require a real endpoint disconnect, a fresh higher epoch after reconnect,
fresh captured input and translated output in the recovered phase, no stale
audio replay, and completed owner cleanup. Also require the remote supervisor
to report the intended two-second pause and restored new/old service states;
root independently verifies active and ready health after collection. A pass
in one set of evidence does not compensate for failure in the other. Do not
subtract Linux and Windows monotonic timestamps from each other.

## 5. Collection and comparison, outside the audio runs

After every run, retain the exit code, `report.json`, `events.jsonl`, all input
and output WAVs, exact `fixture_pcm48.wav` files, per-recorder `*.clocks.jsonl`,
stdout/stderr, and any watchdog report. For recovery include both orchestration
and remote-supervisor state records. Capture the fixture/input/output hashes
and actual runtime manifest, source patch hash, Python/SoundCard versions and
pre/post health/load evidence. Keep private route/config/token files out of the
export; retain only config hashes and relevant non-secret settings.

`warning_event_writer` must report no lost events, no writer error, no live
writer thread and a written-count matching retained warning details. Preserve
all owner timestamps and the new high-resolution read start/return fields.
Use recorder sequence counters only as application counters: they are not
WASAPI device positions and do not prove zero lost frames.

Create an archive from an explicit allowlist of those completed result
directories and a SHA256 member manifest. For transport, use bounded base64
chunks with individual size/hash checks and a final archive hash check. Do
not silently truncate a read. Save the verified completed evidence pack into
private Library once, apply/verify its returned xattrs, and compare the old and
new findings without overwriting either set. Actual DAC timestamps and
operational P95 remain unmeasured unless separately demonstrated.
