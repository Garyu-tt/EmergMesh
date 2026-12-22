# R02 phrase-first recognition candidate (2026-12-22)

The actual deadline demo showed that translating every stable ASR delta independently can split a phrase before a preposition/number, making spoken MT awkward. The new optional ASR policy holds short utterances until a VAD endpoint or explicit flush, then existing Pipeline.prepare sends the complete recognized source to its resident MT model and TTS. Long continuous utterances enter the existing two-update local agreement policy after a bounded speech span; no indefinite wait. The committed source PCM, sample positions, epoch, model slot, consent checks, and queue budgets remain authoritative.

Opt-in configuration (merge only the streaming settings into a separately qualified worker configuration, not a production replacement):
```json
{"streaming":{"max_context_seconds":8.0,"phrase_wait_seconds":3.2,"endpoint_silence_seconds":0.4}}
```
The default remains phrase_wait_seconds=0, with legacy behavior unchanged. Bounds: 1–4 seconds, leaving at least 1.5 seconds of configured context margin. This is a tradeoff, not a guarantee of a particular end-to-end latency; slow ASR/TTS, capture history, queue admission and loss still limit the system. The rolling PCM is still bounded; a new utterance does not inherit a previous phrase's waiting budget. On new audio before the boundary, CPU VAD runs but no redundant neural decoder invocation is scheduled. After fallback, stable prefixes may still fragment a long sentence. Recognition/translation quality, speech endpoint accuracy, auto/code-switching, voice identity and naturalness still need actual model qualification.

Test evidence on mirbi-linux:
- 5 targeted tests: full phrase through actual Pipeline.prepare with deterministic ASR/MT doubles, idempotent explicit final, long-stream fallback, next-phrase isolation/quiet suppression, config bounds and legacy behavior.
- Full pinned-source regression: 432 run, 426 passed, 5 skipped, 1 error (missing FLEURS fixture WAV; independently reproduced on the unchanged base 7a4e7d453405aac5da38e4a5237607cfe461530d). No additional errors/failures observed.
- No live worker configuration or binary changed. The native Companion PR #1686 remains the independently installed deadline demo. Administrative GPU access previously rejected the existing SSH key. No neural benchmark or physical microphone/DAC qualification of this policy yet.
- Required next test: same licensed audio inputs in baseline and opt-in isolated workers, compare actual model/MT calls, dropped source frames, full-phrase semantic judgments, first rendered audio and loopback/DAC latency; repeat simultaneous directions, ordinary gaps, sustained speech, noise and mixed-language utterances. Roll back if any acceptance guard regresses.

## Recovery follow-up
A phrase boundary is now advanced only after a nonempty committed recognition at an endpoint. A VAD-negative window, empty recognition or transient decoder failure does not prematurely fence retained audio. A later fresh update can recover an empty decode; after a decoder exception, an explicit final can retry the same still-retained samples. These tests do not override existing worker error handling or guarantee recovery after the audio has expired. New scalar diagnostic: unrecognized_phrase_endpoint.
22 targeted regression tests passed (8 phrase-first, 8 baseline streaming ASR, 6 segment control). No live deployment of this policy.

## Actual baseline simultaneous duplex
On the already-deployed R02 server, two distinct synthetic utterances overlapped for 2.562 s (source submission clocks). Both dedicated Windows WASAPI virtual outputs returned audio: EN->RU first loopback estimate 3448 ms; RU->EN 5152 ms. Two rendered submissions in each route, zero reported missing source frames in the four segment events, no audio warnings/errors, threads closed. EN->RU retained meeting/time/tomorrow; RU->EN retained delivery/time but added the unsupported qualifier p.m. and split the phrase. Transport pass, translation-quality acceptance still open. Neither physical DAC latency nor consented voice identity was measured. These are baseline results, not measurements of this opt-in policy.
