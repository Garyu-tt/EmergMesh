# Real virtual-loopback acceptance

`endpoint_acceptance.py` is a bounded Windows harness around the real R02
endpoint. It plays fixed FLEURS read-speech excerpts into selected virtual
playback buses, records their loopbacks, runs the actual endpoint/relay/worker
route, and records the distinct output loopbacks. It does not open a physical
microphone, change default devices or mixer routing, start a GUI, select a model
or stop a remote service.

**Implementation is available; real device results must come from an executed
pass.** The logic tests use explicit synthetic fixtures and are not Windows
audio, model-quality or latency evidence.

## Private configuration

Use a private JSON containing only references and the exact device selection.
The connection file is the same JSON used by the endpoint, without `routes`:
`url`, `ca_file`, `token_env`, and optional endpoint/codec settings. The bearer
is read from the explicitly named protected token file into the child process's
environment. Neither connection contents, bearer, device IDs nor these private
paths are copied into the result report. No persistent environment variable or
system certificate-store change is made.

```json
{
  "connection_file": "C:\\Private\\connection.json",
  "token_file": "C:\\Private\\endpoint-token.txt",
  "corpus_manifest": "C:\\Private\\corpus_fleurs\\manifest.json",
  "routes": [
    {
      "direction": "incoming",
      "source_id": "EXACT_VIRTUAL_INPUT_BUS_LOOPBACK_ID",
      "sink_id": "EXACT_DISTINCT_VIRTUAL_OUTPUT_BUS_ID",
      "source_lang": "ru",
      "target_lang": "en"
    }
  ],
  "samples": {
    "incoming": "fleurs_ru_1926_10008070632189747443"
  }
}
```

Each source must be the loopback of an explicitly identified virtual playback
endpoint. Each output must also have its own available loopback. All selected
source/output IDs must be different, including across directions. The live
inventory is checked again before opening a device. Names are used only as a
virtual-driver guard; selection always uses the exact ID.

For two directions, configure four separate virtual buses and one fixed sample
per direction. A suitable second corpus direction is `en->ru`, using
`fleurs_en_1904_1003119935936341070`. Keep the actual IDs/configuration outside
source control. The harness cannot infer all connections inside an external
mixer; its Muted routing probe must pass before any measured primary phase.

## Fixed speech and license

The loader verifies the manifest WAV hash, the license-evidence hash,
`CC-BY-4.0`, the `google/fleurs` source, the selected language/direction, and
`voice_identity_allowed: false`. It does not use a recording as a speaker
identity prompt. FLEURS attribution and the pinned source revision are copied
into each result. See the corpus manifest/license evidence for the original
dataset links and attribution.

The default fixture is the first **six seconds** of the selected PCM16 file.
It is resampled once as a complete excerpt to 48 kHz, duplicated to stereo
when needed, and attenuated by one fixed gain only if necessary to keep the
peak at or below 0.12. This is a peak limit, not a common gain of 0.12 for every
clip. Resampling and attenuation remain in float until one final PCM16 encode,
so interpolation overshoot is attenuated before it can clip at that encode.
The source full-scale sample count, float peak, gain, original rate, excerpt
bounds and prepared PCM hash are recorded. Existing clipping in the source
cannot be repaired by this preparation. There is no AGC, lossy codec conversion or invented high
frequency content: the supplied FLEURS originals are 16 kHz. A raw network
benchmark using the unattenuated file has the same source utterance but may
not have identical input samples. For an exact old/new comparison, feed the
saved prepared PCM48 fixture through both paths with the same routing/level.

This corpus covers natural read speech. It does not establish conversational,
emotional, whisper/shout, noise, YouTube, Surzhyk or code-switch performance.
Translation semantics are explicitly left unverified in the harness report;
inspect the saved audio and the actual ASR/MT text in `events.jsonl`.

## Running a pass

Run from the R02 package root with its isolated Python environment. Every
invocation needs a **new output directory**. The parent supervises only the
child it creates and terminates it at the configured deadline (maximum 60 s).
Keyboard interrupt also terminates that child. No unrelated process is killed.

```powershell
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint_acceptance --config C:\Private\acceptance-incoming.json --mode Muted --post-roll-s 1 --output C:\Private\runs\muted-01
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint_acceptance --config C:\Private\acceptance-incoming.json --mode Original --post-roll-s 1 --output C:\Private\runs\original-01
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint_acceptance --config C:\Private\acceptance-incoming.json --mode Translated --output C:\Private\runs\translated-01
```

Muted and Original passes run without a network connection. Translated waits
for the real worker connection before sending the speech fixture. A missing
worker does not trigger a replacement model, a synthetic translation or an
Original fallback.

The pass starts all endpoint directions Muted. Selected virtual buses receive
zero PCM frames from persistent players so that their loopback clocks remain
observable even while the endpoint is muted. No audible signal is generated
by those keepalive frames. The harness then checks an initial quiet interval,
plays a short natural-speech excerpt while Muted, verifies activity at the
intended input and silence at each output, waits for the probe tail to clear,
and only then starts the primary phase. Existing audio on a selected bus or a
detected digital leak aborts the pass. Zero clock streams and the measured
endpoint player are separate WASAPI shared clients, and this test setup is
recorded here rather than hidden as a production assumption.

The primary phase plays the fixed excerpt in real time through the actual
selected WASAPI player. Recorders continuously save only the selected source
and output loopbacks. The endpoint preserves its normal 48 kHz capture path,
native PCM TTS rate, bounded session queues and epoch checks. Server transport
pacing limits playout lead to 100 ms independently per direction/epoch. The
current worker separately buffers native TTS chunks within its 30-second /
5.76 MB per-segment bound, aggregates tiny yields and releases the shared TTS
slot after actual generation finishes. Paced delivery then continues without
holding that model slot. This permits another direction's generation while
the previous output is being delivered; it does not imply concurrent model
inferences inside the shared slot.

## Mute and duplex isolation

To request mute after the first observed output activity, add:

```text
--mute-after-output-s 0.2
```

That recording is marked as intentionally truncated for a control test. It is
not the complete output for a quality comparison. The helper also watches the
post-roll interval, so a late first output can still trigger the mute check.
If the output was already inactive when mute was requested, the control was
not exercised and the test fails instead of reporting success.

For an explicit two-direction configuration, mute only one direction with
`--mute-direction incoming`. The report checks that the other epoch is
unchanged and that the other output was active at the request and continued
after it. If the second route was not active at that time, continuity is
unexercised and is recorded as a failure/inconclusive condition.

When a shared TTS slot prevents useful simultaneous output, a separate
control-isolation pass can keep the second route in Original:

```text
--mode Translated --original-direction outgoing --mute-direction incoming --mute-after-output-s 0.2
```

The requested modes are recorded per direction. This verifies independence of
the active Original path during the translated route's control change; it is
not evidence of two simultaneous TTS inferences. Use a separate normal
two-direction Translated pass to observe the actual duplex model schedule.

## Root-controlled server outage

`--recovery-wait-s N` adds an observation window after the primary phase. The
harness logs `awaiting_root_controlled_server_disconnect`, then waits for an
actual disconnect and a new connection/epoch. It never issues a server stop,
firewall command or simulated network failure. The root/operator performs the
authorized outage separately. After recovery the helper submits a fresh copy
of the same fixed excerpt. Activity appearing before that fresh input is
flagged, and fresh-epoch accepted audio is recorded.

The selected excerpt, two bounded wait windows and post-rolls must fit the
single-pass deadline. A typical short test uses six-second excerpts,
`--recovery-wait-s 6`, and `--timeout-s 55`. If no real outage/recovery occurs,
the result fails; the flag alone does not count as an exercised fault. This
phase verifies fresh-input recovery after the primary playback. It does not
automatically establish uninterrupted audio through every instant of an outage.

## Evidence and latency fields

The output directory contains:

- `incoming.fixture_pcm48.wav` (and outgoing when configured): the exact prepared fixture;
- `incoming.input.wav` and `incoming.output.wav`: complete observed PCM48 loopbacks, including test phases;
- matching `.clocks.jsonl` files: per-20 ms block, sample index, actual `record()` start/return times, RMS, peak and clipping fraction; new versions also retain separate local `perf_counter_ns()` read timestamps and report clock metadata;
- `events.jsonl`: phase boundaries, mode/epoch changes, actual worker segments/text, accepted audio and real endpoint player calls;
- `report.json`: fixture provenance, hashes, phase onsets, mode checks, queue drops and cleanup status;
- `watchdog.json` if the deadline/interruption terminated the owned child; partial WAVs are retained.

`observed_loopback_read_return_delta_ms` is the difference between the actual
local monotonic clock readings when the first input/output active blocks were
returned. `sample_adjusted_loopback_delta_ms` additionally uses the first sample
above threshold in those blocks and the known 48 kHz packet duration. Activity
requires three consecutive 20 ms RMS windows. It is an energy detector, not
calibrated voice/semantic onset or emotion ground truth.

WASAPI capture buffering and the difference between two device buffers are not
calibrated here. Negative observed deltas are preserved and flagged instead of
being clipped to a plausible value. `device_buffer_clock_uncertainty_ms`,
`onset_to_dac_ms`, P50 and P95 remain null. These loopback observations include
the real endpoint, transport and models, but they must not be relabelled DAC or
mouth-to-ear measurements. A one-pass onset is not a P95 distribution.

For Original, an analysis-only delay/gain fit compares a two-second source
loopback excerpt to output. It does not modify the saved WAVs. For a requested
mute, the last active output block after the request is reported with the
capture-buffer uncertainty; no arbitrary residual threshold is invented.

`status: "observed"` means the requested transport/control observations were
available and their stated checks passed. It does not mean translation quality,
emotion transfer, all-language coverage or the user's complete acceptance goal
is satisfied. Missing/extra output, invalid Original similarity, pipeline drops,
unexercised control, or incomplete thread shutdown produce failure. A watchdog
termination cannot leave a running/observed report that appears successful.

`actual_admission_max_start_age_s` records the real endpoint admission setting.
A separate diagnostic configuration above 3 seconds is explicitly labelled
`diagnostic_relaxed_admission_limit: true` and
`latency_goal_status: noncompliant_diagnostic_limit`; a successful transport
observation under that setting never establishes the requested latency goal.
Keep the original goal configuration and failed result intact. SoundCard
warnings remain visible in the report and require separate quality assessment.
The harness warning observer records the actual warning time, emitting thread,
specific recorder label, open/read/close operation and read sequence. The same
native recorder calls and returned arrays are preserved. Observation includes
device shutdown. Details have a stated bound; total and recording-discontinuity
counts are retained even if detail rows exceed it. No discontinuity is silently
classified as initialization noise or harmless. Earlier results without these
fields cannot retroactively be assigned a warning origin/time.

Warning-event file I/O now runs on a separate writer behind a bounded
nonblocking queue. SoundCard emits its warning before releasing the native
capture buffer, so the warning callback must not acquire the file-log lock
or flush a file. Occurrence time and recorder/read attribution remain intact;
the event's ordinary log time can be later and queue delay is explicit.
`warning_event_writer` records queue loss, writer failure and shutdown. An
incomplete warning journal fails the evidence check even when its warning
details remain in the report. Warnings are never filtered to obtain a pass.

See `WASAPI_DISCONTINUITIES_20261218.md` for the confirmed SoundCard 0.4.6
render-count defect, guarded isolated-environment patch and unchanged duplex
repeat conditions. Logic tests and a fake-buffer reproduction do not prove
that the historical recording warnings or waveform mismatch are resolved.

## Local verification

```text
python -m unittest labs.voice_translation.tests.test_endpoint_acceptance -v
python -m unittest labs.voice_translation.tests.test_playout_pacing -v
```

The acceptance logic tests exercise schema/hash/license refusal, explicit
virtual topology, activity timing labels, source/output alignment, mute/duplex
false-positive prevention, actual test record-call timestamps, and termination
of an owned test process. The pacing tests use actual localhost WebSockets with
synthetic audio. Neither test set opens real Windows audio devices.
