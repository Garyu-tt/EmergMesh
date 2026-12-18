# Offline incremental ASR profile comparison

Run inside the existing Faster-Whisper environment with provisioned local
weights and the existing worker configuration:

```text
python -m labs.voice_translation.streaming_benchmark --config /private/worker.json --manifest /corpus/fleurs_smoke/manifest.json --out /results/asr-profiles-new
```

The output directory must be new. This script constructs **one real resident
`FasterWhisperASR`**, including its bundled Silero CPU VAD, and does not load
MT/TTS, connect to a worker, open an audio device or download weights. Device,
device index, compute type, beam and CPU-thread settings come from `config.asr`.
Only the selected ASR configuration is used; unrelated private sections are
not copied into output. Configuration hashes are retained.

The fixed schedule contains twelve profiles: the first RU, EN and UK samples
in the FLEURS manifest, each with segmenter maximum 400, 600, 800 and 1200 ms.
Every profile has a fresh context/epoch, target 400 ms and segmenter context
0 ms. LocalAgreement uses its current default policy with an 8-second maximum
context; supplied worker streaming overrides are explicitly replaced and this
choice is recorded. Model/VAD objects stay resident throughout the schedule.
The first actual model invocation after loading is labelled separately; there
is no hidden warm-up or second model load.

## Identical input recipe

Each case uses the first six seconds of its canonical mono 16 kHz PCM16 WAV.
The WAV, license evidence and transcript hashes are checked. The conversion
matches the inspected `network_smoke.py`: decode to float32, apply
`resample_poly(samples, 3, 1, window=('kaiser', 8.6))`, cast to float32, then
encode each 20 ms packet to PCM16. No fixture peak attenuation is added. Both
the raw16 and resulting mono48 WAVs and PCM hashes are saved.

This recipe differs from the attenuated Windows WASAPI acceptance fixture.
The recorded network target and corpus target may also differ; this benchmark
measures ASR only. A complete-clip reference is retained for reading but is
**not time-aligned to the six-second crop**. WER and CER stay null.

## How to interpret output

`measurements.jsonl` is flushed after every event. It contains source/model/
configuration/package fingerprints, input provenance, whole-device NVIDIA
samples, each update, actual VAD/decode callback durations, full hypotheses,
confirmed text, source spans and policy diagnostics. `summary.json` contains
the concatenated committed text and totals for all twelve profiles.

`source_audio_available_s` is the input packet's end position on the source
sample timeline. The loop is deliberately **not paced in real time**. PCM
capture timestamps are labelled sample-timeline placeholders. They are never
subtracted from a host clock or presented as a measured microphone latency.
The final bounded drain is the same explicit policy used by the worker.

Decode timing includes the actual adapter callback, lazy model materialization
and its existing confidence filtering. Policy timing also includes VAD,
resampling and instrumentation. The actual elapsed profile time additionally
includes loop/logging overhead. RTF denominators are the six seconds of source
audio; repeated context decoding is retained in the numerator. These are
compute observations under the recorded resource contention, not real-time
scheduling, audio playback or end-to-end results. GPU samples include other
processes and remain separate per GPU. E2E and real audio-path fields are false
or null.

Local verification uses explicit model/VAD doubles and opens no GPU:

```text
python -m unittest labs.voice_translation.tests.test_streaming_benchmark -v
```
