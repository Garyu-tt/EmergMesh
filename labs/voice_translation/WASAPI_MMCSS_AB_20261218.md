# WASAPI owner scheduling: bounded A/B plan

The protocol below was prepared before the experiment. The final section
records the subsequent real Windows A/B and recovery runs. Historical failed
evidence is preserved. These individual observations do not establish a causal
effect of MMCSS or a production latency percentile.

## Evidence and the parameter that changes

The inspected SoundCard 0.4.6 Windows source initializes a shared-mode audio
client with `blocksize / samplerate` as its requested buffer duration. This
endpoint requests 960 frames at 48 kHz, or `native_rate // 50` for model output.
That request is not a measurement of the actual engine buffer. Existing source
does not explicitly call an MMCSS registration API for its Python audio
owners. The operating system's prior per-thread state has not been queried.

[GetBufferSize](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclient-getbuffersize)
returns actual allocated capacity after initialization; it can differ from
the request. [GetDevicePeriod](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclient-getdeviceperiod)
returns the shared-mode default engine period and the exclusive-mode minimum.
The latter is not the selected shared-mode period. Neither value establishes
an input-to-output or DAC latency.

[GetCurrentPadding](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclient-getcurrentpadding)
has different meanings: queued frames for shared rendering, but only the next
available packet length for shared capture. The probe therefore reports
`buffersize - padding` as writable render capacity at that snapshot only.
It leaves capture backlog/headroom unknown. One snapshot is not the minimum
headroom while speech is playing.

Both A and B enable the same bounded observations. **Only B adds an explicit
MMCSS `Audio` registration on each actual native audio owner thread.**
[AvSetMmThreadCharacteristicsW](https://learn.microsoft.com/en-us/windows/win32/api/avrt/nf-avrt-avsetmmthreadcharacteristicsw)
registers the calling thread, with TaskIndex zero on the initial call.
[AvRevertMmThreadCharacteristics](https://learn.microsoft.com/en-us/windows/win32/api/avrt/nf-avrt-avrevertmmthreadcharacteristics)
must run on that same thread. The implementation uses the correct pointer-size
handle and DWORD, loads `avrt.dll` only from System32 when requested, and
reverts after native device close in a `finally` path.

No Pro Audio task, critical/thread process priority, registry edit, timer
resolution change, buffer enlargement or format conversion is added.
Registration failure prevents that native context from opening. Cleanup or
telemetry failure makes the test fail; it cannot silently become an off case.
Normal endpoint GUI/CLI behavior remains unchanged because its optional
`audio_thread_probe` is absent by default. This flag belongs to the acceptance
harness, not the user's voice-permission controls.

## Measurements kept in memory

The same probe covers trace capture, endpoint capture, persistent fixture
players and endpoint playback. The full duplex workload remains four trace
recorders, two endpoint capture owners, four persistent fixture players and
up to two active endpoint players. GUI, network and warning-writer threads
are not registered with MMCSS.

For at most 128 native context lifetimes, it records:

- Native thread ID and readable owner name, open/close result, registration
  result and numeric native error codes, plus same-owner revert evidence.
- Requested rate/frames, actual buffer capacity, shared/default and
  exclusive/minimum device periods, and padding with its explicit semantics.
- Same-process QPC call count, maximum call duration, maximum return interval
  and maximum interval outside the native call, each with its call sequence.

Native parameters are read once after native Start and before the first
record/play call. Per-block measurements only update an owner's in-memory
counters; they do not call COM, write files or take shared log locks. A
bounded lifecycle record is copied on close. Warnings additionally retain
the emitting native TID, alongside their existing owner/read sequence and
occurrence timestamps. The existing bounded warning writer is preserved.
Application call numbers remain separate from unobserved device packet
positions. Known read-return clock uncertainty and `DAC = null` remain.

## Preconditions for any real pass

Acquire the coordinated Desktop/audio window first. Confirm no owned endpoint
from an earlier pass remains and no overlapping GPU/CPU model benchmark or
bootstrap is running. Observe current host load, GPU utilization and resident
model memory; a single idle snapshot does not prove the entire pass was idle.
For Translated, verify the real worker's model-ready health and the TLS relay
before opening the audio route. Record health readiness separately from
systemd active. Keep the existing patched SoundCard source hash
`13c8566dcd76fe8ad09c2ef16992379c7922b7a702d472a1574cf6113065d044`.

Use the existing private configurations and exact device IDs. Do not change
external mixer routes/default devices or open a physical microphone. Keep the
quiet/leak probe, fixture gain/bytes, 20 ms frames, all recorder owners, source
directions, old two-second criterion, new complete-fixture criterion and
active-at-mute/other-epoch conditions identical across A and B.

## Commands for the new, separately named A/B cases

From `%USERPROFILE%\EmergMeshAudio-R01\r02` in the coordinated window:

```powershell
$R02Python = Join-Path (Get-Location) '.venv\Scripts\python.exe'
& $R02Python -m labs.voice_translation.patch_soundcard_wasapi --verify
& $R02Python -m unittest labs.voice_translation.tests.test_wasapi_mmcss labs.voice_translation.tests.test_endpoint_acceptance labs.voice_translation.tests.test_acceptance_warning_io
```

The two Original cases use the same incoming RU1926→In5→VAIO3 route, without
model inference. Do not run these commands concurrently:

```powershell
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-incoming.json --mode Original --clip-seconds 6 --post-roll-s 1 --timeout-s 25 --output .\results\wasapi_original_ru_mmcss_off_20261218_01
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-incoming.json --mode Original --clip-seconds 6 --post-roll-s 1 --timeout-s 25 --mmcss-audio --output .\results\wasapi_original_ru_mmcss_on_20261218_01
```

The duplex cases keep incoming fixed-voice Translated and outgoing Original,
RU1926/EN1904, the four existing distinct virtual buses and all traces:

```powershell
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-duplex-diagnostic-age6.json --mode Translated --original-direction outgoing --mute-direction incoming --mute-after-output-s 0.2 --clip-seconds 6 --post-roll-s 6 --timeout-s 35 --output .\results\wasapi_duplex_diagnostic6_mmcss_off_20261218_01
& $R02Python -m labs.voice_translation.endpoint_acceptance --config .\private\acceptance-duplex-diagnostic-age6.json --mode Translated --original-direction outgoing --mute-direction incoming --mute-after-output-s 0.2 --clip-seconds 6 --post-roll-s 6 --timeout-s 35 --mmcss-audio --output .\results\wasapi_duplex_diagnostic6_mmcss_on_20261218_01
```

Every output directory must be new. A stopped/failed case is retained, not
rerun into the same path. Compare full-phrase correlations, all warning
occurrences and phases, QPC owner servicing intervals, actual buffer/period
snapshots, registration/cleanup evidence and unchanged fixture hashes.
An A/B difference is an observation under these runs; a single pair is not
proof of causality or a latency percentile. Do not drop a capture channel or
relax the threshold to get an observed result. The six-second Translated
admission remains explicitly diagnostic and noncompliant with the speech goal.

The whole-fixture check now uses every frame at one fixed integer alignment.
The earlier two-second metric remains separately reported. Input fidelity is
checked for each mode; the complete Original output is additionally checked
against fixture and captured input. Translated waveforms are not compared as
if they were Original. An Original route deliberately cut by the test's own
mute is marked as intentionally truncated, rather than accepted as complete.

## Separate new recovery test

The old 55-second/10-second-window recovery evidence remains failed. A new
explicit case can use `--disconnect-wait-s 5 --recovery-wait-s 20 --timeout-s 60`
with the same six-second fixture and six-second post-roll. The planning bound
is 8 + 6 + 6 + 5 + 20 + 6 + 6 = 57 s, plus the reserved 3 s cleanup, within
the existing absolute maximum of 60 s. Without `--disconnect-wait-s`, the
historical equal disconnect/reconnect wait semantics remain unchanged.
Budgets are checked before device creation, and both requested/effective
windows are recorded. No endpoint backoff or model speech admission changes.

Use the root-owned, separately named remote-stop supervisor for this case; it
must restore only the new worker in its `finally` path and verify old services
remain active. Do not run a second independent acceptance command beside it.
Default MMCSS registration stays off for that separate recovery experiment.
The later observation of one warm restore taking about 10.658 s to first
polled healthy response motivates a longer new window, but does not establish
the readiness instant of the old failed recovery run.

## Verification completed locally

Ten MMCSS/probe tests cover disabled loading, 64-bit handle/DWORD binding,
same-owner cleanup on exceptions, foreign-thread refusal, fail-closed opening,
revert errors, capture/render padding meaning, parallel owners, context bounds
and actual adapter argument preservation at native 22.05 kHz. Thirteen harness
tests retain earlier conditions and add whole-fixture tail-damage detection,
20/21-second recovery validation and the unchanged global deadline. Three
warning-writer tests retain bounded logging and prompt native release.
All 26 passed locally. These are synthetic mechanism checks, not Windows
priority or device results.

The new full-fixture calculation was also applied offline to the verified
post-fix actual WAVs: it reproduces the separate forensic failure for Original
and the complete outgoing duplex agreement, without altering any artifact.

## Actual Windows observations, 2026-12-18

The four named A/B cases above ran sequentially against the resident baseline
R02 worker. The exact executed endpoint source was `9e02e92c...`; the acceptance
runner was `35e914b3...`. SoundCard retained the verified render-count patch.
The scheduling choice was not accompanied by a mixer/default,
buffer-size, codec, fixture gain or threshold change. No physical microphone
was opened and all owned threads finished in every A/B case.

| Case | Complete six-second recording | Discontinuity warnings | Outcome |
| --- | --- | --- | --- |
| Original, MMCSS off | Input correlation 0.998600; output 0.999913 | 0 | Waveform checks passed |
| Original, MMCSS on | Input correlation 0.998600; output 0.999913 | 0 | Waveform checks passed |
| Duplex, MMCSS off | RU input 0.998600; EN input 0.999575; EN Original output 0.999990 | 22: eight before primary, fourteen after primary end | Direction/control and full-fixture checks passed |
| Duplex, MMCSS on | RU input 0.804472; EN input 0.548822; EN Original output 0.545948 | 25: eleven before primary, fourteen during the fixture | Full-fixture checks failed |

All six native owners in the Original on-case and all twelve in the duplex
on-case registered and reverted the requested policy on their own threads.
Successful registration did not establish audio quality. The duplex on-case
discontinuities affected trace capture and endpoint capture. This one pair
does not prove that MMCSS caused them. **MMCSS remains off by default.**

Native observations returned 1,056 capture frames (22 ms) and 2,238 render
frames (46.625 ms), despite the requested 960-frame/20 ms blocks. The shared
device period was 10 ms. Capture padding means the next packet length; these
values do not establish capture backlog, minimum runtime headroom or DAC
latency. Some on-case recorder calls lasted 46.6–51.4 ms while the maximum
interval outside those native calls was about 1.8–2.2 ms. The failure cannot
be assigned solely to time spent between calls from these observations.

### Longer recovery observation and artifact reader correction

The first explicit twenty-second recovery observation reconnected and received
fresh translated audio, but its final report failed after cleanup: the WAV
reader allowed up to 60 seconds and then called a transport-frame decoder with
its correct independent 30-second limit. Its preserved report remains
`running`, and its child returned `ValueError`. Offline inspection also found
damaged primary input (full-fixture correlation 0.460965 and fourteen warnings
during that fixture); it was not merely a report-writing failure.

Only `read_wav_samples()` was corrected. It validates a bounded uncompressed
PCM16, 48 kHz stereo recording, its declared and actual byte count, and at most
60 seconds before converting the artifact to float32. `audio.py`, protocol
limits, capture/playback, scoring and thresholds were unchanged. Eight new
regressions and an independent review cover long, malformed and truncated
artifacts and unchanged transport bounds. The next run used acceptance source
`ceade7e7...`; the prior source and artifacts remain archived separately.

The separately named recovery run 02 then completed with a full report:

- The injected inactive pause was 2.000543 s. R02 became health-ready 10.134701 s
  after its start request, observed on the server with 0.5-second polling.
- The endpoint observed reconnection 16.391 s after disconnect. Old service
  states and all three ready-health responses were verified after restoration.
- Both primary and recovered input had complete-fixture correlation 0.998600.
  The only discontinuity warning was before primary playback.
- Fresh recovered audio used the new epoch; no active output was observed
  between reconnection and fresh input. Request, playback and expiry drop
  counters were zero, and all owned native/network threads finished.
- First translated loopback read-return deltas were 4,609 ms before the outage
  and 4,719 ms afterward. This used the explicitly diagnostic six-second
  admission setting. It does **not** meet the three-second speech target; DAC
  timing and a population P95 remain unmeasured.

These are functional recovery and waveform observations. Zero packet drops do
not establish complete semantic translation. The retained ASR/MT event chain
still omits part of the source fragment, and identity transfer was deliberately
disabled for these licensed FLEURS recordings.
