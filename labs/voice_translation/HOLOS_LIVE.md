# Holos live Ukrainian profile adapter

Status: implemented and locally contract-tested. The separate Holos fixed-text
and arbitrary-Ukrainian benchmark runs succeeded on VM105; **this new live
adapter has not yet been staged or exercised with a real microphone**. The
measured benchmark, its loader and the seven staged frontend files remain
unchanged. This variant reuses the checked upstream native models and existing
permission/HTTP services, not a three-text phoneme lookup.

## Runtime shape

`holos_runtime.py` loads the same pinned `holos.pt` and `voice_encoder.pt` used
by the measured benchmark. Both remain resident in FP32 on the configured GPU.
It verifies every selected weight/card SHA256 and all four native Holos source
files before loading. The voice encoder rejects missing trainable parameters,
unexpected keys and missing buffers other than the reviewed deterministic mel
buffers. The stock constructor receives only an owned empty preset dictionary.

`holos_live.py` keeps the CPU Ukrainian Stanza/dictionary/accentor frontend
resident. The adapter exposes only `uk`, requires a current typed
`VoiceProfileLease` and exact `VoiceBinding`, and has no fixed-reference or
preset fallback. The `holos_live` backend registration exists only inside this
worker process. Existing production modules are unchanged.

Before opening its HTTP listener, the worker must complete the separate
`holos_warmup.py` startup function. It uses the checked CC0 phrase `Вітаю.` and
six seconds of deterministic mathematical tones/noise at 48 kHz stereo. No
human recording, permission record or profile is used or manufactured. The
frontend, reference encoder and native generator all execute; output audio and
the temporary synthetic vector are discarded, and the private temporary WAV
is removed. Nothing from warmup can serve as a later request's voice.

Startup logs record model-load time, frontend/reference warmup stages, first
discarded native chunk and total warmup/ready time. Any warmup exception aborts
construction and records a safe failure type/time; the listener never becomes
ready. A 60-second cooperative deadline is checked between native phases, not
represented as GPU preemption. The outer service supervisor should apply its
separate startup deadline. This new warmup still requires an actual target run.

The new resident loader is initially separate from `holos_benchmark.py` because
that measured constructor also requires a static prompt and fixed phoneme
fixture. A later checked snapshot may unify them; this change does not revise
the implementation that produced the previous measurements.

### Profile ownership and cancellation

The existing authenticated `/v2/voice/synthesize` route verifies the trusted
permission policy before constructing its request-local profile. The adapter
uses `synthesis_reference(..., required=True)` and checks the binding before
frontend work, reference processing, each native step, every yielded chunk and
normal return. A revocation while native work is running discards that result.

Each call encodes its own reference. No per-speaker embedding or conditioning is
stored on either model or adapter after the call. The lease owns the private
temporary PCM WAV; no extra reference file is created. Mono and stereo PCM16,
2–12 seconds at 16/22.05/24/44.1/48 kHz are supported. Stereo is averaged into
mono explicitly; the original stock helper silently selects its first channel.
The rest of the reviewed stock mel preprocessing is preserved. Complete
phase-cancellation to silence is rejected.

The exact Holos 0.4 source uses synchronous `yield from` decoding windows with
no background producer, per-speaker dictionaries or inference-time model
attribute updates. The adapter closes that generator and synchronizes its CUDA
context before releasing the model lock. The existing TTS `ModelSlot` also waits
for the native producer call to finish. A close/synchronization failure sets
`recycle_required`; it does not claim that a process was automatically restarted.
Ordinary cancellation with successful cleanup permits another speaker's next
request. Releasing references is lifetime control, not a secure GPU-memory
erasure claim.

Upstream source and API:
[Holos publishing revision](https://github.com/patriotyk/HolosTTS/tree/06d4a50610f781a217f38c465d8e0f96ddda6537),
[selected public weights](https://huggingface.co/patriotyk/HolosTTS/tree/5d40fbaa99e55ebd3359a161bc86728ffdbd5c5f).
Code/model declarations are MIT; no upstream preset voices are selected.

### Bounds and truthful capabilities

The frontend's lexical/symbol rules still apply. Russian, English, digits,
mixed scripts and detected abbreviations fail explicitly. Unsupported model
IPA symbols are rejected. Live synthesis additionally limits input to 512
phoneme characters. The existing TTS wire reports error classes; numeric,
mixed/unsupported-symbol, abbreviation and model-vocabulary failures therefore
have distinct safe classes rather than private text in error messages.

The new live instance wraps only `onnx_alignment` with a checked preallocation
guard. Predicted durations are unchanged; invalid/oversized durations fail
**before** the upstream matrix allocation. Output is bounded to 30 seconds and
each native chunk to `600 * chunk_frames` samples at 24 kHz. At the default 20
frames that is at most 0.5 seconds per native chunk; the existing HTTP service
then sends its usual smaller PCM records. Whole-fragment text/prosody encoding
still precedes native window decoding. This is native audio chunking, not
incremental text input.

The adapter passes punctuation through, fixes `speed=1.0`, and applies no claimed
source pitch/emotion/rhythm controls. `prosody_controls` is empty;
`identity_quality_validated` and `source_prosody_transfer_validated` are false.
The reference encoder conditions acoustic/prosodic style, but that does not
establish preservation of each translated fragment's emotions, whisper, laughter
or rhythm. Listening and real-route testing remain acceptance requirements.

**Known linguistic failure:** the actual offline frontend smoke produced
`Дяку́ю` for the supplied Ukrainian text. Successful dictionary/model execution
does not validate the stress choice. The measured frontend files are frozen;
the next task is to determine whether this comes from dictionary/POS matching
or the fallback model and fix the general rule with regression evidence. A
manual three-phrase replacement must not be presented as arbitrary-text support.

## Dependencies and provisioning

Prerequisites are the existing checked Holos overlay and complete selected
Ukrainian frontend profile; see `HOLOS_CANDIDATE.md` and `HOLOS_FRONTEND.md`.
The new `deploy/holos-live-http-lock.json` adds only eight HTTP-related wheels:
aiohttp 3.14.5, aiohappyeyeballs 2.7.1, aiosignal 1.4.0, attrs 26.1.0,
frozenlist 1.8.0, multidict 7.3.0, propcache 0.5.4 and yarl 1.25.1.
Their exact URLs/hashes were taken from the already pinned Cosy dependency lock;
total additional download is 3,168,581 bytes.

`deploy/bootstrap_holos_live.py` never invokes pip or downloads neural assets.
It prepares only `envs/holos-live-http/site` and its owned wheel/cache/receipt
directory. A CUDA-hidden import preflight checks the combined package versions,
declared requirements, HTTP/worker imports and origins in the borrowed Python
3.12 / Torch 2.7.1+cu118 runtime. Model construction occurs only under `serve`.

From `/opt/emergmesh-speech/r02/src`:

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_live plan
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_live env --profile official_default --max-seconds 300
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_live verify --profile official_default
```

Provisioning/preflight needs a supervisor large enough for a Torch import; do
not place it inside a 128 MiB orchestration cgroup. The preflight does not load
model weights or stop existing services. Report import/model failures as such.

## Private configuration and launch

`deploy/tts-config.holos-live.example.json` shows the exact worker schema. It
contains no grant, consent evidence, reference clip or token. Use the already
authorized private permission store with `identity_required=true`, matching
speaker/direction/evidence mappings and a shared revocation ledger with the
primary worker. The operator must make a fresh live grant for the session;
having a permission file alone does not enroll audio. Enrollment target must be
2–12 seconds; the current six-second target / three voiced seconds is suitable.

The service should receive `EMERGMESH_TTS_TOKEN` through the same private
environment-file mechanism as the existing TTS bridge. Keep it out of command
arguments/logs. With only physical GPU1 exposed, use logical `cuda:0` in config.
The wrapper prepends only its HTTP site, frontend site, scientific Holos site
and deployed repository, then **execs** the borrowed interpreter with `-I -B`.
Signals and resource ownership remain with the operator's service supervisor.

Example foreground command, after the operator has selected the service slot,
GPU visibility and private token environment:

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_live serve --profile official_default -- --config /etc/emergmesh-r02/tts-config.holos-live.json --host 127.0.0.1 --port 18867
```

Port 18867 is separate from the existing TTS port; no automatic service or
routing changes occur. A non-loopback listener requires both `--cert` and
`--key`. HTTP authentication, Origin rejection, bounded requests, durable
revocation and cancellation remain the existing `tts_worker` implementation.

After authenticated readiness is actually observed, the primary worker's
operator-configured `tts.uk` entry can use the existing remote backend at
`http://127.0.0.1:18867`, `token_env: "EMERGMESH_TTS_TOKEN"`,
`require_runtime_profile: true`. Its negotiated profile languages should then
include `uk`. Endpoint UI should offer only the permission policy's advertised
speaker and require a new grant; enrollment/revocation wire fields do not change.
An endpoint choice without a ready matching profile must remain silent/original
according to the existing route policy. No Piper voice fallback is introduced.

## Validation and first live run

Ten live-adapter tests pass, using synthetic model doubles and actual scoped leases.
They cover absent/mismatched consent before frontend/audio access, two speakers
and stereo downmix, dropped output on revocation between and during native
steps, lock ownership through cleanup, generator closure, observable cleanup
failure, unknown text/IPA and non-finite/oversized output rejection, duration
guard before allocation, and restored process-local registration. One test runs
real authenticated loopback HTTP through `RemoteTTS` and the existing TTS
worker, verifies UK capability negotiation and 24 kHz PCM, and proves no default
voice route. Three additional tests check deterministic non-human input,
checked public-text provenance, complete native warmup/cleanup, no retained
reference/vector, and a constructor failure before readiness. It is not a
neural identity or end-to-end microphone test. The complete 28-test targeted
Holos suite also covers the unchanged benchmark/frontend paths.

All 28 targeted tests were also rerun under the eight exact pinned HTTP wheels,
including `multidict==7.3.0`, in an isolated review overlay. This verifies the
local HTTP/API contract; it does not replace the target's import preflight or a
native model test.

The separately measured arbitrary-frontend Holos trial reported warm first
native audio of 213–261 ms for three cases, but a **14.343-second first cold
request**. This measured cold result remains unchanged. The new mandatory
startup-only synthetic warmup addresses the lazy first call before readiness,
but its actual cost and the first subsequent approved-profile request must be
measured separately; no improvement is claimed from the implementation alone.
Neither the previous TTS timings nor these contract tests establish mouth-to-ear
latency or voice/prosody acceptance.

The next actual test must exercise UI grant → live stereo enrollment → ready →
translated Ukrainian → revoke while synthesis is active, then a different
speaker/session and reconnect. Record original/translated WAVs, real playback
latency, dropped stale output and process/GPU memory. Preserve the observed
stress failure and first-request latency in the acceptance report.
