# Vox — neural voice conversion standard

Design and benchmark plan only; no models deployed.

## Requirement
Natural streaming speech-to-speech voice conversion (VC), preserving intelligibility, speech timing, prosody, emotion and conversational dynamics, not simple pitch shifting or formant manipulation, and not ASR-to-TTS. Voice conversion and translation are distinct optional routes. A user may choose an authorized synthetic voice or their own licensed voice profile; do not impersonate an unconsenting person, misrepresent identity, or defeat voice-based authentication. Disable conversion for voice-verification flows. Provide clear local indication and appropriate disclosure for converted speech. No covert voice capture, training, or call recording. Model weights, reference clips and speaker embeddings are protected, tenant-scoped, purpose-limited assets with documented rights and deletion.

## Candidate engines, priority for lab evaluation (not production selection)
- MeanVC2: primary CPU-first candidate. Streaming zero-shot conversion, author-reported 110 ms first-packet pipeline latency at 40 ms chunks and RTF <0.633 on one CPU core; checkpoint repository identifies Apache-2.0. Validate actual code, checkpoint and upstream model licenses, safe serialization, Russian/Ukrainian/English quality and measured latency on target CPU. Do not equate paper latency with complete telephone-call latency.
- RVC + w-okada: mature comparison candidate, trained voice profiles, ONNX/CUDA and client/server options. Official RVC reports 90 ms end-to-end in an ASIO configuration; target hardware and routing are different. Validate commercial rights per model/voice and all dependencies.
- Seed-VC: quality-oriented comparison, author-reported approximately 300 ms algorithmic + 100 ms device latency; upstream archived and GPL-3.0. Verify maintained forks, checkpoint licenses, dependencies and hardware support. Avoid deploying unmaintained fork by default.
- LLVC: lightweight any-to-one CPU baseline; paper reports sub-20 ms model latency at 16 kHz, not microphone-to-remote-ear delay. Evaluate fidelity, language, voice profiles and licensing.
- Beatrice v2: optional comparison, engine and voice dataset terms separate; JVS voice data non-commercial. Exclude from corporate production unless complete commercial permission is verified.

References:
https://github.com/ASLP-lab/MeanVC2
https://huggingface.co/ASLP-lab/MeanVC2
https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI
https://github.com/w-okada/voice-changer
https://github.com/Plachtaa/seed-vc
https://github.com/KoeAI/LLVC
https://arxiv.org/abs/2311.00873
https://github.com/Project-Beatrice-V2/Beatrice-voicechanger-windows

## Architecture
Capture microphone -> local echo cancellation/noise reduction -> stream framing -> selected VC engine -> output limiter/resampling -> encrypted audio transport -> persistent virtual microphone in workspace -> MicroSIP/Telegram/other authorized application. Route may place inference on client CPU or capability-selected local/remote CPU/GPU service, independently of VM host; avoid unnecessary network round trips. Model adapter exposes streaming capability, supported rates/languages, resource estimate, queue depth, readiness and actual latency; no engine hardcoded in Core. Keep per-session state isolated; use bounded buffers, backpressure, session authorization and explicit route selection. When conversion fails, mute converted route and show actionable status; never silently expose original voice. Direct mode remains separately available on explicit user action. No automatic fallback to crude pitch shift. Incoming voice conversion not required. No cloud API by default.

## Acceptance and scheduling
Blind listening with authorized synthetic/consenting samples in relevant languages, spontaneous conversation, fast speech, laughter, pauses, accents and microphone noise. Compare naturalness, intelligibility, prosody, consistency, glitches, WER change, and measured microphone-to-virtual-mic / mouth-to-ear latency; separate codec, transport, model and queue latency. Proposed target added conversion p95 <=150 ms (stretch <=100 ms), not demonstrated; direct path unaffected. Measure CPU/GPU/VRAM, RTF, concurrent streams, underruns, p95/p99 and thermal behavior, including target Pascal GPUs where relevant; modern CUDA dependencies may not support old GPUs. No promise of concurrent stream count. Test user-approved bypass, dropped inference, reconnection, isolation, revocation, source/target routing and no raw voice leakage. Only approved model/license/voice assets in corporate production. Benchmark quality gate precedes cost optimization. No deployment until lab acceptance and operator approval.
