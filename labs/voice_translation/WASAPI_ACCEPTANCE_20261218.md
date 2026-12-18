# Observed Windows virtual-loopback checks — 2026-12-18

**Ten passes have actually run; the full audio path is not accepted.** The
three later post-fix runs and complete six-second waveform review are recorded
in [WASAPI_POSTFIX_REVIEW_20261218.md](WASAPI_POSTFIX_REVIEW_20261218.md).
The post-fix single Original has full-excerpt correlations 0.77471750 at input
and 0.75083987 at output, with seven discontinuities during primary speech.
Its good early two-second metric is not a full-phrase pass. The later duplex
control repeat preserved the complete outgoing Original and exercised active
mute, but recovery was not observed inside its ten-second window. The seven
earlier results below are retained as historical evidence.

**Earlier seven passes:** Muted and early Original behavior were observed;
the 3-second translated admission failed. A separate 6-second diagnostic
produced real translated output at about 4.672 seconds and recorded two
unattributed recording-discontinuity warnings. A later active-output mute was
observed, but the duplex-isolation and temporary-worker-stop checks failed.
No latency SLO, P95, expressive prosody or personal-timbre transfer acceptance
is established by these runs. The operator voice reference submitted later
has not been used in these seven passes; the translated route here used its
configured fixed Piper voice.

Two bounded passes were executed on the existing Windows endpoint using the
explicitly selected Voicemeeter In5 source loopback and separate VAIO3 output
loopback. No physical microphone was opened. Default devices, external mixer
routing and the R01 client/environment were not changed. The real endpoint,
SoundCard/WASAPI capture and player were used. These modes do not require a
network connection or model inference.

The input was the first six seconds of the licensed FLEURS RU1926 recording,
prepared by the current float-resample/fixed-gain fixture loader. Both passes
used the same fixture. The mandatory quiet-bus and Muted digital-leak probe
passed before the primary phase. Voice identity transfer was disabled.

| Observation | Muted | Original |
| --- | ---: | ---: |
| Harness status | observed | observed |
| Actual child pass elapsed | 9.609 s | 9.578 s |
| Input activity observed | yes | yes |
| Output activity observed | no, as requested | yes |
| Pipeline request/playback/expired drops | 0 / 0 / 0 | 0 / 0 / 0 |
| Input/output PCM full-scale fraction | 0 / 0 | 0 / 0 |
| Device/endpoint/network owners left running | none | none |
| Actual input-to-output active-block read-return difference | n/a | 250 ms |
| Within-block sample-adjusted difference | n/a | 256.375 ms |
| Early two-second input/output loopback normalized correlation | n/a | 0.9987155 |
| Analysis-only fitted gain | n/a | 0.9974278 |

These are real selected-loopback observations. The onset detector requires
three consecutive 20 ms RMS windows and is not a calibrated semantic/voice
onset detector. WASAPI buffer asymmetry is not calibrated; these differences
must not be called DAC or mouth-to-ear latency. P50/P95 and DAC onset remain
null. The correlation/gain fit is analysis only and does not alter saved WAVs.
It does not establish a byte-identical complete operating-system audio path.

## Retained evidence

The Windows directories are under
`%USERPROFILE%\EmergMeshAudio-R01\r02\results`:

- `wasapi_muted_ru_20261218_01`
- `wasapi_original_ru_20261218_01`

Each contains the prepared fixture, full input/output PCM48 loopback WAVs,
per-block read clocks, phase/events and `report.json`. The complete recordings
include initial quiet, the leakage probe, primary phase and final mute;
inspect the phase markers before comparing excerpts. Reports have also been
retained in the local private evidence workspace.

The complete Muted/Original archive has been downloaded, verified at chunk,
archive and member level and saved in Library. Reports/events/clocks for all
seven passes are also local. At the time of this update the WAV exports for the
other five passes still remain on Windows, pending the grouped export.
The private `WASAPI_EVIDENCE_INDEX.json` records that availability explicitly;
it must not be presented as a complete local seven-pass audio archive.

| Full recorded WAV | SHA-256 |
| --- | --- |
| Muted input | `1f806a7abf2932305037f719df0cafaa0bb1dd2bf3eacc0e595f008e80588073` |
| Muted output | `d90e8568e96723681c75f99661959cbb7914fe34610ee785f6e7fe680ae04fa8` |
| Original input | `ab5f632e26275e1cc33ed20e5d1a14fb9d7873005af66cf62e3cffefe75e2bb7` |
| Original output | `3aedcc98a1fde55d89e0c6bc44e522af53c39c1c91da6874b9223e7ba18ff1c6` |

This establishes the exercised single-direction Muted behavior and early
Original activity; it does not establish full-phrase fidelity. A subsequent
complete review of the same early Original found fixture→output correlation
0.57493578 over all six seconds, despite its good two-second value.
The subsequent sections report the later control attempts separately. A clean
duplex result, server-outage recovery, translation quality, emotional prosody
and a matched old/new translated-audio comparison remain outstanding.

## Translated goal admission: failed

The subsequent RU1926→EN pass used the unchanged default **3-second admission
limit**, the actual TLS relay/worker and the same virtual devices/fixture.
It failed: input activity was observed, but no translated audio reached the
output loopback. Two segment tickets were rejected for the local admission
limit; both arrived with no existing admitted playback request. The first
arrived about 4.156 seconds after its captured-source onset estimate and the
second about 3.165 seconds after its own estimate. The server did produce and
send native 22.05 kHz audio; the endpoint correctly refused these unadmitted
results. Request drops were 2, playback drops and expired outputs were 0.
This must not be presented as a successful low-latency translated route.

The saved directory is `wasapi_translated_ru_20261218_01`. The pass lasted
14.719 seconds, recorded no SoundCard warnings or full-scale samples, and
stopped every device/endpoint/network owner. Report, events and clocks are
retained locally as well as on Windows.

## Separate relaxed diagnostic: audio observed, goal not met

A separately authorized configuration copy increased only the diagnostic
admission limit to **6 seconds**; the original goal configuration and acceptance
selection remained byte-identical. The runner report now records the actual
admission limit and explicitly marks this run
`latency_goal_status: noncompliant_diagnostic_limit`.

This run, `wasapi_translated_ru_diagnostic6_20261218_01`, did exercise the full
real translated audio route. It admitted 61,952 native 22.05 kHz samples
(2.809615 seconds) and opened the actual endpoint player at 22.05 kHz. The
input-to-output active-block read-return difference was **4,672 ms**; the
sample-adjusted estimate was **4,664.417 ms**. Both exceed the requested
3-second goal. No DAC timing or P95 was established. Pipeline drop counters
were 0, and all owners stopped after the 14.750-second pass.

Two `SoundcardRuntimeWarning: data discontinuity in recording` warnings were
recorded. The current warning collection does not identify which recorder
issued them. Therefore, this result proves observed translated PCM/playback,
but is not a clean capture-quality acceptance result. The translated-audio
correlation field in the current generic report is not a quality score;
translated speech is not expected to match the original waveform.

Actual text commits were `Во всех научных` → `All scientific` and
`вопросах, включая психологию,` → `including psychology,`. They are retained
for review and are not an assertion of complete or accurate sentence meaning.
The six-second source is a crop of a longer licensed utterance.

| Diagnostic recorded WAV | SHA-256 |
| --- | --- |
| Input | `8c5b8d88851ba3e3fc9f139595e014fd9030c897172a1c3c7cbc9b64d2036c9c` |
| Translated output | `3b02d6b42bef131a1b2c572a893c77aca685c02b907c2b57bb3c9db9d784e6ef` |

### Recording-warning investigation

The actual input and output clock logs in this diagnostic each have one maximum
read-return gap of 47 ms, at sequence 4 / about 0.187 seconds after process pass
start. This precedes the primary-phase marker at 2.375 seconds. During primary
and post-roll, the observed gaps are at most 32 ms; neither trace has a gap
above 80 ms. The two earlier Muted/Original traces and the failed goal3 traces
also have maxima of 32 ms and recorded no warnings.

These observations do not timestamp the warnings or identify their recorder.
An initial event is one possible explanation, not a confirmed cause; short
sample discontinuities also need not produce a large host read-return gap.
No warning is discarded or declared harmless on that basis. Subsequent harness
versions add a timestamped warning observer with explicit recorder/open/read/
close labels and read-sequence attribution, without changing native audio
calls, samples, rates, buffers or endpoint behavior. Its parallel-recorder
logic test uses explicit doubles and is not new hardware evidence.

## Active-output mute and duplex controls

The timestamped warning observer was staged in the isolated Windows R02
environment, and its **10 logic tests passed in 0.216 seconds** there. The
three subsequent actual passes retained the separate 6-second diagnostic
admission limit. Their timings are diagnostic observations and are excluded
from SLO acceptance. When the hardware window was granted, a CPU-only model
bootstrap was thought to be running. Subsequent host verification showed it
had already failed before installation; competing CPU load from that job was
not established. No cause is assigned to the recording discontinuities.

| Actual run | Result | Elapsed | Recording discontinuity warnings | Owner cleanup |
| --- | --- | ---: | ---: | --- |
| `wasapi_mute_ru_diagnostic6_20261218_01` | active-output mute observed | 14.907 s | 4 | all stopped |
| `wasapi_duplex_isolation_diagnostic6_20261218_01` | failed Original waveform and continuity checks | 15.281 s | 97 | all stopped |
| `wasapi_recovery_ru_diagnostic6_20261218_01` | failed: external disconnect not observed | 24.484 s | 18 | all stopped |

Each invocation passed its mandatory quiet-bus and Muted leakage probe before
the primary phase. All three used no physical microphone and changed no
default devices or external mixer routing. Software request/playback/expired
drop counts and recorded full-scale fractions were zero. These counters do
not establish continuous driver capture when discontinuity warnings exist.

### Single-direction active mute

Incoming translated output was active when the mute request was made. The
player's close events were observed 15 ms after the request, and there were
no subsequent incoming player-call events. The last active output-loopback
block was observed **125 ms after the request**. That residual includes
unknown capture/device buffering and coarse host observation; it is not a
DAC measurement or proof of zero residual sound. One accepted packet and the
mute share a host timestamp, but the serialized event log places that packet
before the mode change and request. The test intentionally truncated the
translated output, so its WAV is not a complete synthesis-quality example.

The four warnings were attributed to the input trace (three) and output trace
(one). One input-trace warning occurred during primary/post-roll, about
9.547 seconds after primary start. They therefore cannot all be classified
as initial recorder startup events. No endpoint-capture warning was observed
in this single-direction pass, which does not prove that no sample loss
occurred. Raw translated onset observations were 4.875 seconds and the
sample-adjusted estimate 4.870188 seconds; neither changes the failed goal.

### Duplex control failed

This test used incoming Translated and outgoing Original on four distinct
selected virtual buses. Incoming output was active when it was muted; the
outgoing epoch remained unchanged, and outgoing activity was observed later.
However, outgoing output was **not active at the mute request**, so sustained
duplex continuity was not exercised. Its source/output normalized correlation
was **0.624453**, below the harness criterion. Both failures are retained;
unchanged control state alone is not a successful audio-isolation result.

There were 97 timestamped discontinuity warnings, 87 during primary/post-roll.
They included 19 from incoming endpoint capture and 12 from outgoing endpoint
capture; the other 66 came from the four independent evidence recorders.
The original waveform problem therefore requires investigation on an idle
host with the same explicit devices and instrumentation. The evidence does
not distinguish driver behavior, host scheduling, harness overhead or an
endpoint defect. No warning was suppressed or declared harmless.

Incoming player close completed 15 ms after its mute request, with no later
incoming player-call events. The last active incoming output-loopback block
was observed 109 ms after the request, with the same buffering qualification
as the single-direction test. That partial observation does not override the
failed duplex result.

## Temporary worker stop: failed observation, restoration confirmed

The recovery runner used a 55-second watchdog and a 10-second window for each
disconnect/reconnect observation. After primary playback it emitted the
explicit outage-ready event. An authorized detached supervisor on VM105 then
requested `systemctl stop emergmesh-r02-worker`, intending to wait two seconds
after a successful stop and restore it in `finally`. It did not stop the relay,
the complete GPU host, or either existing `emergmesh-s2st@0/@1` service.

The stop command **timed out after eight seconds**. The intended two-second
stopped interval was therefore **not executed**. The supervisor's `finally`
issued start, received return code 0, and recorded the worker and both old
services as active. A subsequent read-only verification confirmed all three
active again; the old services' states were unchanged. Server-local action
timestamps are preserved separately from Windows timestamps, without
subtracting clocks from different hosts.

The endpoint did not observe a disconnect during its allotted window and
reported `external_disconnect_not_observed`, exit 1. Its final
`network_lost` event coincides with its own cleanup, so it is not evidence
that the injected fault was observed. No recovered phase or fresh post-outage
translated output was exercised. The failed run retains its initial real
translated output, 18 attributed discontinuity warnings and complete cleanup.
It must not be relabeled as a successful two-second outage/recovery test.

An explicit WebSocket shutdown change is being developed separately. A new
bounded pass after that change and host readiness is required; passing logic
tests or restoring the service alone cannot replace that actual verification.

## Subsequent source investigation

`WASAPI_DISCONTINUITIES_20261218.md` records a reproduced frame-count defect
in the exact installed SoundCard 0.4.6 player and a synchronous-warning-log
hazard in the harness. A guarded one-expression package patch and queued
warning writer are prepared. No new hardware run has verified either change
at this update; the seven results above remain unchanged, including both
failed control attempts. The source investigation does not assign the earlier
97 warnings or the Original mismatch to a single confirmed cause.
