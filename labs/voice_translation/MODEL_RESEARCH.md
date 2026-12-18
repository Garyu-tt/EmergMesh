# Voice-to-Voice R02 — model qualification and reproducible ASR measurements

Research and target test date: 2026-12-18. Several model stages and a real
Windows → control VM → GPU VM → Windows audio path have now run on the target.
**The complete voice-identity, quality, duplex and latency acceptance has not
passed.** `model_matrix.json` separates source claims, calculated capacity
limits and scoped measurements. Unknown measurements remain `null`.

This work extends EmergMesh's existing R01 route under `PLAN.md`. The benchmark
in `benchmark.py` is an **ASR-stage instrument**. Separate `tts_benchmark.py`,
`mt_benchmark.py`, `streaming_benchmark.py` and `endpoint_acceptance.py` retain
their distinct measurement scopes. A fast ASR call is not a microphone-to-ear
translation latency. The observed Windows tests and their failures are in
[WASAPI_ACCEPTANCE_20261218.md](WASAPI_ACCEPTANCE_20261218.md).
Keep real inventory, recordings, consent evidence and measurement outputs outside
Git. Only synthetic tests and the implementation belong in this repository.

## Candidate selection

| Candidate | Priority-language coverage | Streaming capability | First decision |
| --- | --- | --- | --- |
| Faster-Whisper multilingual base/small | ASR: RU, UK, EN | External incremental-window scheduler required | Compare `int8_float32` base/small on GPU 0 |
| SeamlessStreaming | Speech/text RU, UK, EN | Native streaming input and speech/text output | Capacity and license gate before attempting a run |
| SeamlessExpressive | Target EN; RU/UK not listed | Expressive alone is not combined streaming Seamless | Research comparison; cannot cover all required languages |
| Fun-CosyVoice 3.0 | TTS: RU/EN; no official UK | Native streaming; observed behavior depends on retained hop state | Private Flow-FP32 attempt07 improved two matched texts, but still missed the latency goal |
| Chatterbox Multilingual | TTS: RU/EN; no official UK | Public `mtl_tts.generate()` returns complete audio | Compare phrase synthesis and quality; report non-streaming model |
| Mova TTS | UK | Audio chunk generator | Codec access gate; use the permitted test reference after authorized access |
| HolosTTS | UK | Whole-fragment text/prosody preparation, incremental audio decoder | TTS generated WAVs; operator rejected original three samples as robotic; later style A/B listening pending |
| Piper Ukrainian | UK | Sentence-level output | Light control route; does not satisfy expressive transfer |
| OmniVoice | Publisher lists RU/UK/EN; prepared comparator is UK only | Inspected API returns the complete waveform | Reviewed source-only FP32-main/CPU-codec plan; not installed or run on target |
| Qwen3-TTS Ukrainian styles | UK fine-tune; Russian training language ID | Documented in-context layout and API are non-streaming | Stronger explicit style controls are a hypothesis; FP32 memory headroom is tight |
| OmniVoice Ukrainian LoRA | UK adaptation of OmniVoice | Inherits base full-waveform API | Source-only follow-up; adapter license is unspecified |

Primary sources and exact code/weight licenses are in the machine-readable
matrix. The claims above come from [Faster-Whisper](https://github.com/SYSTRAN/faster-whisper),
[SeamlessStreaming](https://huggingface.co/facebook/seamless-streaming),
[Seamless languages](https://github.com/facebookresearch/seamless_communication/blob/main/docs/m4t/README.md),
[SeamlessExpressive](https://huggingface.co/facebook/seamless-expressive),
[CosyVoice3](https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512),
[Chatterbox languages](https://github.com/resemble-ai/chatterbox#supported-languages),
[Chatterbox inference code](https://github.com/resemble-ai/chatterbox/blob/master/src/chatterbox/mtl_tts.py),
[Mova](https://huggingface.co/Mikhailo/mova-tts),
[HolosTTS](https://huggingface.co/patriotyk/HolosTTS), and
[Piper Ukrainian voice](https://huggingface.co/rhasspy/piper-voices/blob/main/uk/uk_UA/ukrainian_tts/medium/MODEL_CARD).
The newer Ukrainian comparators are documented by their publishers:
[OmniVoice](https://huggingface.co/k2-fsa/OmniVoice),
[Qwen Ukrainian styles](https://huggingface.co/aloudreader/qwen3-tts-0.6b-uk-styles), and
[OmniVoice Ukrainian LoRA](https://huggingface.co/dkaraush/omnivoice-lora-uk).

Surzhyk and intra-sentence code switching are separate evaluation strata. A
multilingual label does not establish either. Faster-Whisper's
`multilingual=True` can change the language token per decoding window; it is not
word-level language diarization. Stable-prefix commitment is an outer scheduling
policy; [Whisper-Streaming's LocalAgreement](https://github.com/ufal/whisper_streaming)
is a useful reference. `streaming_asr.py` implements a bounded external
LocalAgreement-2 scheduler with Silero VAD; it is not native stateful Whisper
streaming. `benchmark.py` still measures complete samples. The separate
scheduling profiles label source-audio availability and actual compute time;
neither quantity alone is a measured playback delay.

## Observed target checkpoints

The target has two separate GTX 1050 Ti cards with 4096 MiB each. GPU VM105 has
about 10 GiB of guest RAM and four vCPUs. Existing services share these resources;
whole-device samples must not be presented as isolated process peaks.

- Faster-Whisper Small ran in `int8_float32` with CT2 4.4.0. On nine unique
  FLEURS clips, 27 repeated warm full-clip calls had P50/P95 ASR time
  854.05/1012.41 ms and input RTF 0.0897/0.1235. These are ASR-only numbers.
- Small and Base both completed the same three six-second scheduling cases at
  four hop sizes. Base was faster but degraded the inspected Ukrainian text.
  Small at a 400 ms hop exceeded real-time compute on the tested Ukrainian
  case; the current 600 ms profile is a compromise, not latency acceptance.
- Piper RU/UK/EN produced native WAVs. The UK TEXT frontend initially omitted
  unsupported uppercase/apostrophe codepoints. A metadata-guarded normalization
  fix was applied and the same UK texts rerun without those warnings. Piper
  remains a **transport/control baseline and cannot satisfy same-speaker voice
  transfer**, regardless of its speed.
- Chatterbox V2 in the pinned 0.1.7 wheel produced RU/EN WAVs on GPU 1. Six warm
  packaged-conditioning tests had first-native-output P50/P95 4990.15/7315.00 ms
  and output RTF 1.306/1.448. Observed whole-card peak was 3717 MiB. Its public
  generation call returns a complete utterance; transport chunking does not
  make that inference streaming. These initial timings used no human reference.
- A separate Chatterbox run used the operator-submitted permitted reference.
  All six warm RU/EN fixed texts produced WAVs, with first-output P50/P95
  6165.75/7105.12 ms, output RTF 1.2635/1.4308 and observed whole-card peak
  3865 MiB. This is a small TTS-stage sample, not end-to-end latency or a
  perceptual identity score. Its private recordings are retained separately.
  Percentiles use nearest rank; the ordinary even-sample median is 6396.11 ms.
  GPU-1 utilization had median 92% and maximum 100% in 130 warm-phase samples.
- The first plain-FP32 CosyVoice3 attempt was killed at its 5 GiB cgroup RAM
  limit before the model-loaded event. No WAV resulted. This proves that this
  bounded configuration failed; it is not a GPU-memory failure or proof that
  another precision/memory configuration cannot run. A separately recorded,
  capacity-checked retry followed.
- That second FP32 attempt used an 8 GiB process limit only after stopping the
  three translator services and observing 8.744 GiB available RAM. It reached
  the GPU and failed with CUDA OOM during a 20 MiB allocation, at an observed
  whole-card peak of 3985/4096 MiB. No WAV resulted; all three earlier services
  were restored and returned ready.
- The separate native `fp16=True` attempt also failed while loading, with a
  CUDA OOM at an observed 3965 MiB. It produced no WAV. Inspection of the
  pinned upstream loader showed that this flag enables inference autocast,
  while the loader still places full-precision checkpoint tensors on the GPU.
  Actual half-resident core weights and a CPU ONNX tokenizer are a distinct
  candidate; that experiment must retain its own device/dtype evidence.
- Attempt04 successfully selected CPU-only ONNX providers, but hit its
  unchanged 8 GiB cgroup RAM limit during the first LLM checkpoint load on
  CPU. The later half conversion and GPU transfer were never reached; no WAV
  resulted. All three original services became ready after restoration.
- Attempt05 **loaded and synthesized successfully** with a separate private
  adapter: pre-cast the CPU LLM and flow destinations to FP16 before allocating
  any checkpoint, then strict copy, release checkpoint storage and transfer
  modules to the GPU sequentially. HiFT stayed FP32. The exact-runtime CPU
  equivalence probe passed before any service stopped; the actual precision
  receipt verified resident FP16 LLM/flow, FP32 HiFT and CPU-only ORT providers.
  The original model files and shared runtime adapter were not changed.
  Eight mono PCM16 24 kHz WAVs were produced using the permitted static
  reference: cold, warmup and six warm RU/EN calls. Model loading took
  36.693 s. Warm first-native-output nearest-rank P50/P95 were
  **15.438/18.326 s**, with output RTF **4.091/4.655** and **n=6**.
  The cold call yielded three native blocks; its first block contained 0.840 s
  of audio and arrived at 10.360 s. Warmup and all six warm calls each yielded
  the complete 2.92–4.48 s waveform as one block. The measured warm behavior is
  whole-utterance output. Native streaming support therefore did not provide
  low first-output latency for these samples.
  The sampled whole-GPU-1 peak was 1993 MiB in 641 samples, with GPU 0 idle.
  Live cgroup records reached the unchanged 8 GiB memory cap; `memory.events`
  reported `max=8758`, `oom=0`, `oom_kill=0`. This is a successful bounded run
  under RAM pressure, not evidence of memory headroom. The child exited zero
  after 221.1 s within its 300 s bound. All three prior services returned ready;
  R02 start-to-observed-ready was 11.195 s, sampled every 0.5 s on the same
  host clock, separate from the earlier endpoint recovery experiment.
  This proves this private Pascal configuration can run, while its measured
  TTS latency fails the real-time goal. It does not validate live enrollment,
  voice similarity, source expression or input-to-playback latency, and it
  was not promoted to the working service. Exact aggregate fields are retained
  in the `target_attempt05` record in [model_matrix.json](model_matrix.json).
- Holos produced five Ukrainian WAV artifacts with the permitted reference
  and empty preset-voice collection: one cold inference, one warmup, and
  three distinct warm fixed texts. Warm first-native-chunk times were
  171.005, 164.459 and 150.571 ms; nearest-rank P50/P95 were
  164.459/171.005 ms with **n=3**. Output RTF was 0.1565–0.1687 and the
  sampled whole-GPU-1 peak was 853 MiB. These calls include reference encoding
  every time, but use three manually stressed, pre-phonemized test texts.
  They do not measure unrestricted text preparation, live enrollment,
  translation, transport or playback. First native chunks contain 460 ms of
  audio; the upstream `chunk_frames=20` means model frames, not 20 ms packets.
  Cold first output was 3133.810 ms and model loading took 9093.130 ms.
  No clipped samples were observed. Neutral cold/warmup/warm WAVs are
  byte-identical; five artifacts therefore represent three unique waveforms.
  Perceptual identity and transfer of source prosody remain unvalidated.
- The separate complete Holos text frontend passed six CPU-only Ukrainian
  conversions (three texts, two passes) and twelve expected RU/EN rejections.
  Loading took 7320.107 ms; second-pass frontend times were 55.851–83.173 ms.
  Live cgroup observation confirmed a 2 GiB limit and 1,207,984,128-byte peak,
  with no OOM events. No service stopped for this CPU test. A suspect stress
  result, `Дяку́ю`, is preserved as a linguistic-quality issue; successful
  phonemization does not certify correct stress. This CPU-only test generated
  no audio. The first fixed-text Holos run's post-exit systemd memory peak was
  unavailable; its misleading tiny wrapper-memory summary is not a model RAM
  measurement.
- The following Holos run used the complete automatic Ukrainian frontend and
  produced five new WAVs. Three warm first-native-chunk times were
  253.047, 260.711 and 212.633 ms (nearest-rank P95 260.711 ms, **n=3**),
  with output RTF 0.1732–0.1940. The whole-card sampled peak remained 853 MiB;
  live cgroup records verified the unchanged 5 GiB cap, native-child membership,
  a 2,560,614,400-byte peak and zero OOM events. Model loading took
  13.038 s; the first cold output took **14.343 s** after the synthesis call
  began. Resident model loading alone therefore does not remove first-call
  latency. A live service must perform and measure a separate non-human
  synthetic-reference warmup before advertising readiness. This successful
  text-to-audio run still does not validate live enrollment, pronunciation,
  voice similarity, source expression or microphone-to-playback latency.
- M2M100 418M was converted successfully to CT2 INT8 after a narrowly scoped
  compatibility alias for Transformers 4.53.3 / CT2 4.4.0. The converter leaves
  old environment files, model weights and forward functions unchanged. A
  successful conversion is not yet a translation-quality result; see
  [MT_BENCHMARK.md](MT_BENCHMARK.md).
- An operator-submitted permitted 19.88 s reference exposed RU/UK code-switch
  errors in Small. The recording and permission stay private. A pinned optional
  Turbo candidate is provisioned by `deploy/fetch_asr_turbo.py`; the official
  Faster-Whisper 1.1.1 alias resolves to `dropbox-dash/faster-whisper-large-v3-turbo`
  at revision `0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf`. Provisioning alone
  establishes neither CT2 compatibility nor better recognition.

### CosyVoice06: hop reset restores chunks, with a higher total cost

Two isolated processes used the same pinned weights, permitted static reference,
fixed RU/EN text corpus and half-resident LLM/flow configuration from attempt05.
The control retained the native hop state between requests; the candidate reset
it to 25 at each native call. The control completed cold, warmup and all six
warm requests. Reset completed cold, warmup and **four of six warm requests**,
then reached the unchanged **300 s** native-unit limit during the English
question. The final English expressive request never started. The timeout is
retained as a failed partial run; no missing result is converted into zero or
included in completed statistics.

| Common completed warm text | First PCM, control → reset | Total synthesis, control → reset | Native blocks, control → reset |
| --- | ---: | ---: | ---: |
| RU neutral | 16.464 → 9.220 s | 16.469 → 34.775 s | 1 → 3 |
| RU question | 15.944 → 9.116 s | 15.948 → 33.371 s | 1 → 3 |
| RU expressive | 12.752 → 9.097 s | 12.754 → 19.235 s | 1 → 2 |
| EN neutral | 16.042 → 9.133 s | 16.049 → 33.982 s | 1 → 3 |

The trace observed hop 100 carried into later control requests. Their initial
nonfinal threshold was 153 generated tokens, above the 73–112 tokens in the
six warm phrases, so each returned one final whole-phrase block. Reset began
with hop 25 and threshold 28, making incremental blocks possible. The first
reset block still arrived after 9.097–9.220 s and contained 0.840 s of audio.
Repeated flow/vocoder processing increased total time; these four reset output
RTFs were 6.587–9.480. This is measured TTS behavior, not a successful streaming
translation route or a production P95 estimate.

All four matched output durations agree, but PCM differs between the two
policies; equal durations do not prove equal quality or token sequences.
Frontend/prompt preparation and wrapper overhead were about 0.72–1.10 s before
the first native call in the completed warm observations. LLM-producer wall
time overlaps flow/vocoder work and must not be added to it as exclusive
compute time. Control GPU sampling covered inference and observed 1991 MiB;
the reset GPU sampler failed during loading. Its early 3 MiB reading is **not**
an inference peak, and reset warm VRAM is unknown. The independent cgroup
sampler reached the 8 GiB cap with no observed OOM event. Both supervisors
recorded owned-unit termination and restoration of all three prior services.

These aggregate fields and the reviewed analysis hash are in
`cosyvoice3.target_attempt06` in [model_matrix.json](model_matrix.json).
The raw traces, failed receipt and audio remain private; neither policy was
promoted to the working service.

### CosyVoice07: matched Flow-FP32 diagnostic

A fresh control and a fresh candidate each completed one warmup followed by
the same **two** warm texts. Both reset hop per call, kept the LLM half-resident,
left native HiFT/F0 behavior unchanged, and used CPU-only ONNX frontend models.
The candidate loaded the **original FP32 flow checkpoint into FP32 destinations**
and disabled autocast only inside `flow.inference`; it did not widen a rounded
FP16 copy or globally disable the LLM autocast policy. The native budget stayed
8 GiB RAM, swap zero, CPU 200% and 300 s. All six requests completed, and both
supervisors recorded restoration of the three prior services.

| Matched warm text | First PCM, FP16-flow control → FP32 flow | Total synthesis, control → FP32 flow | Output duration | Output RTF, control → FP32 flow |
| --- | ---: | ---: | ---: | ---: |
| RU expressive | 8.685 → 4.320 s | 32.922 → 12.030 s | 3.32 s | 9.916 → 3.623 |
| EN neutral | 8.914 → 4.462 s | 33.816 → 12.997 s | 3.96 s | 8.539 → 3.282 |

Each warm request emitted three native blocks. The first contained 0.840 s of
audio. Model loading was 37.194/38.643 s, separately excluded from these warm
times. Equal input settings, seeds, token counts and output durations do not
guarantee bitwise-equivalent generated content; all matched PCM pairs differ.
No perceptual quality or identity improvement is established. With only two
warm observations per policy, no P95 or generalized speedup is claimed. Even
the faster **TTS-only first output exceeds the complete three-second target**.

Scoped component traces point to Flow as the remaining major measured interval.
For the first FP32-flow block, Flow's CUDA-stream marker interval was
2.619/2.700 s, versus HiFT's 0.150/0.144 s and its nested F0's 0.015/0.015 s.
Those markers include queued stream work and gaps; host wall timers can include
waiting for earlier CUDA work. F0 is inside HiFT and cannot be added again.
Its observed float64 execution is not, by itself, evidence that changing F0
precision would fix the latency. This experiment supplies no basis for a
silent HiFT/F0 precision change or fewer flow steps.

Warm whole-device GPU-1 samples observed maxima of **2003 → 2623 MiB**, with
32/33 samples in the control's two warm intervals and 12/12 in the candidate's.
The largest warm sampling gap was about 1.04 s, so transient peaks remain
unobserved. Independent Torch allocator counters, reset after warmup, reported
warm maximum allocated bytes **1,878,187,008 → 2,544,316,928** and reserved bytes
**1,979,711,488 → 2,631,925,760**. These process counters are not total VRAM and
are not added across GPUs. Sampled cumulative cgroup memory reached 8 GiB in
both runs, without observed OOM/kill events. `cpu.stat` was not collected:
CPU throttling and its contribution remain unknown, not zero. Limits were not
raised. The earlier reset06 sampling gap is not repaired retroactively by07.

The exact two-text observations, component scopes, allocator phases and
coverage are retained in `cosyvoice3.target_attempt07` in
[model_matrix.json](model_matrix.json). Raw WAVs are native 24 kHz mono PCM16;
comparison copies have no post-export gain, resampling or filtering. Physical
playback, source expression, same-speaker quality and E2E latency remain
unaccepted, and the diagnostic adapter is not the deployed default.

### Holos quality rejection and the later controlled A/B

The operator listened to the **original three fixed-text Holos UK samples**
and described them as robotic. This is an explicit subjective naturalness
failure for that set. It is not a numeric identity score and does not apply to
unheard samples from other models. Fast first chunks and the absence of PCM
extrema do not overturn that judgment.

A later bounded six-render experiment compared full versus streaming generation
of one fixed question under the same seed/reference/FP32/speed settings, then
held the 128-dimensional acoustic half of the reference representation fixed
while substituting the style half from another permitted fragment of the same
speaker. For the one full/stream question, native float output differed by at
most 1.49e-8 and exported PCM16 WAVs were byte-identical. This rules out a PCM
concatenation difference in that controlled case, not every possible artifact
or the cause of the earlier robotic impression. The style substitution changed
the output, but **listening acceptance for the new A/B is still pending**.
No emotion, rhythm, whisper/laughter transfer or live identity result is
inferred from a changed vector or waveform. The original rejection remains
in force. The corresponding scoped observations are under `holos-uk` in
[model_matrix.json](model_matrix.json).

### Ukrainian quality comparators prepared from primary sources only

**OmniVoice has a reviewed source candidate, not a target result.** The pinned
[official model revision](https://huggingface.co/k2-fsa/OmniVoice/tree/3fc979d1cd72492cd679c5ac2611e0d7ac047ba1)
declares RU/UK/EN coverage. The proposed comparison covers only three UK texts,
using the existing permitted reference and an explicit reference transcript.
No automatic ASR, packaged speaker preset, saved embedding or new permission is
created. A separately labelled exploratory mode may use only the already
hash-bound ASR text proposal while retaining `audio_text_match_verified=false`;
it cannot establish strict comparative quality. No package or model was
installed for this source preparation.

The [0.2.1 code](https://github.com/k2-fsa/OmniVoice/tree/5ba967c4d5b0f08244ae856b033eea583d1e4517)
is Apache-2.0. The main weights say **CC-BY-NC without a specified version**;
the [author's noncommercial clarification](https://huggingface.co/k2-fsa/OmniVoice/discussions/37)
does not resolve that version. The bundled
[Higgs codec has its own Boson Community License](https://huggingface.co/k2-fsa/OmniVoice/blob/3fc979d1cd72492cd679c5ac2611e0d7ac047ba1/audio_tokenizer/LICENSE),
including attribution, use restrictions and an expanded-license user threshold.
Public access is not unrestricted commercial permission.

The source plan keeps the main model FP32 on one GPU and the codec FP32 on CPU,
with math attention, local-only loading, Torch/Torchaudio 2.7.1+cu118 and a new
Transformers 5.3.0 overlay. Main FP32 parameter arithmetic is about **2.282 GiB**;
selected assets total **3,267,462,731 bytes**. A bounded-context working-memory
estimate of 3.0–3.8 GiB GPU and 6–8 GiB cgroup RAM is **not a fit measurement**.
Merged CPU imports, codec/device behavior, bounded native load and actual
listening remain gates. The inspected API returns a full waveform, so it has
no native first-audio streaming claim. The preparation does not implement
transfer of the current source fragment's prosody.

[Qwen Ukrainian styles](https://huggingface.co/aloudreader/qwen3-tts-0.6b-uk-styles/tree/117473bc495a17cde8d3198804d28dfa8a57d4a7)
offers publisher-described reference conditioning and 40 instruction styles,
including whisper and laughter. That is a useful expression-control hypothesis,
not evidence of source-expression or voice-identity preservation. Its card uses
`language="russian"` as the Ukrainian fine-tune's training label and
`non_streaming_mode=True`. Despite the “0.6B” family name, the API reports
914,643,008 BF16 main parameters: widening that set alone requires about
**3.407 GiB**, before activations, CUDA state or the separate codec. Apache-2.0
metadata does not waive the card's explicit training-participant impersonation
restriction. An isolated Transformers 4.57.3 placement plan and native fit test
are still needed; none ran. See the existing
[candidate triage](UK_VOICE_CANDIDATE_TRIAGE.md) for the inspected full-wave API.

The [Ukrainian OmniVoice LoRA](https://huggingface.co/dkaraush/omnivoice-lora-uk/tree/d0087b8fe4100d9a16cdabdc8f29f8b19ef22efe)
is a 107,596,368-byte rank-16 adapter whose author reports approximately
350 hours of Ukrainian stress training. This is a pronunciation/stress
hypothesis. Its repository supplies no adapter license; record **NOASSERTION**,
while retaining the base model and codec restrictions. A separate PEFT/merge
plan would be required. It has not been installed or run and is not included
in the base OmniVoice comparator. None of these source studies changes the
existing quality rejection or the unpassed real-audio acceptance.

### Same-corpus Small/Turbo and CPU translation comparison

The subsequent comparison did run both ASR candidates on GPU 1 under the same
CT2 4.4.0 configuration, requesting and actually using `int8_float32`. Each
completed 30 warm calls: three
repetitions of nine FLEURS clips plus the separate 19.88-second permitted
recording. Initial standalone attempts aborted because their launch environment
omitted the pinned cuDNN library path. Those failed receipts are preserved;
the corrected run supplies the verified R02 cuBLAS/cuDNN paths explicitly and
does not modify the working service or system libraries.

| Complete-clip ASR measurement | Small | Large-v3 Turbo |
| --- | ---: | ---: |
| FLEURS weighted WER, nine unique clips | 9.94% | 4.35% |
| FLEURS warm ASR P50 / P95 | 0.841 / 0.996 s | 2.683 / 2.814 s |
| Permitted mixed recording, warm ASR P50 | 1.132 s | 2.925 s |
| Warm calls completed | 30 / 30 | 30 / 30 |

These are complete-clip timings, not streaming input-to-playback times.
Percentiles use nearest rank. Repetitions are not new independent speakers or
new sentences. The operator recording has no independently verified transcript;
its WER/CER remain null, and both observed transcripts still contain language
switching errors. Turbo is an accuracy/latency tradeoff, not an automatic
replacement for the faster live Small profile.

Marian and M2M100 each completed 44 warm CPU translation cases and eight
incremental comparisons with beams 1 and 4. Their stored weights and requested
compute type were INT8; both native load receipts report actual
`int8_float32`. On the fixed small text groups,
Marian's per-pair beam-1 P50 was approximately 48–79 ms, compared with
485–751 ms for M2M100. Increasing Marian to beam 4 gave approximately
115–145 ms per-pair P50. No translation gold was designated, so no BLEU or
general semantic score is reported.

Reading the outputs found complete-sentence omissions in **both** models.
For example, the Russian greeting/meeting/continuation text became only the
meeting sentence in Marian RU→UK at both beams. Context helped two separately
labelled fragment diagnostics: cumulative Marian beam 4 retained the previously
lost verb in the ancient-China example, and cumulative translation retained
“scientific matters” before “including psychology.” The scientific example
still lost the source preposition “In”: the already emitted prefix
“All scientific” cannot be prepended or revised by this append-only experiment.
Restoring the noun did not repair that full fragment. These examples motivate a
bounded sentence/context policy; they do not prove that increasing beam alone
fixes translation. M2M100 also sometimes emits digits, which the current Holos
lexical frontend explicitly rejects. No output is silently dropped to conceal
that integration limit. The live runtime profile has not been switched by
these benchmarks.

The actual default three-second endpoint gate rejected late translated output.
A separately labelled six-second diagnostic admitted sound at approximately
4.67 s from the observed input onset. This is a real WASAPI loopback observation,
not a DAC timestamp or P95 claim. The first duplex and recovery tests failed.
After the guarded SoundCard render-count correction and asynchronous warning
logging, the repeated duplex case passed its scoped isolation checks: outgoing
Original correlation 0.99962, incoming first translated read-return at 4953 ms,
and independent incoming mute with outgoing activity retained. Eight recording
discontinuity warnings remain. These changes were applied together, so that
improvement cannot identify either one's individual contribution.

The repeated Original case illustrates why a two-second waveform check is
insufficient: its early correlation was 0.99872, but all seven discontinuity
warnings occurred during the useful source phrase near its fifth second.
The full six-second fixed-alignment comparison failed. The repeated recovery
case did exercise a successful worker stop, an actual approximately two-second
pause, and service restoration. The endpoint did not reconnect within that
case's ten-second observation window. Model readiness during that window was
not measured, and the next exponential retry lay beyond it. This remains a
failed, bounded observation, not a successful recovery claim. The original
failed results and all newer recordings are retained separately.

## Pascal compatibility and licenses

[NVIDIA lists GTX 1050 as compute capability 6.1](https://developer.nvidia.com/cuda/gpus/legacy).
[CTranslate2's compatibility table](https://opennmt.net/CTranslate2/quantization.html)
maps 6.1 to `int8_float32`; its FP16/BF16 configurations fall back to FP32. That
table describes CT2, not a universal rule that PyTorch cannot store FP16 tensors.
Any PyTorch FP16 path still requires actual kernel, accuracy and speed checks.

[cuDNN 9.11 removed Pascal support](https://docs.nvidia.com/deeplearning/cudnn/backend/v9.11.0/release-notes.html).
Do not install an unconstrained `nvidia-cudnn-cu12==9.*` on this target.
[PyTorch 2.8 cu128/cu129 builds omit Pascal](https://dev-discuss.pytorch.org/t/cuda-toolkit-version-and-architecture-support-update-maxwell-and-pascal-architecture-support-removed-in-cuda-12-8-and-12-9-builds/3128).
[CUDA 13 removes offline compilation for pre-7.5 architectures](https://developer.nvidia.com/blog/navigating-gpu-architecture-support-a-guide-for-nvidia-cuda-developers).
Read installed versions and enumerate actual devices first; never replace the
server's driver or system CUDA as a side effect of model installation.

SeamlessStreaming's 2.5B parameters imply **5 GB of FP16 weights alone** by
arithmetic, before activations, workspace or vocoder. This is not a measured VRAM
requirement. Two cards do not automatically provide one combined allocation.
SeamlessStreaming weights are CC-BY-NC-4.0; Expressive uses a gated
[noncommercial-research Seamless agreement](https://github.com/facebookresearch/seamless_communication/blob/main/SEAMLESS_LICENSE).
The repository's MIT code does not override weight restrictions.

CosyVoice code/weights are Apache-2.0; Chatterbox code/weights are MIT. Their
listed language sets do not include UK. The current Piper engine is GPL-3.0,
while the Ukrainian voice card separately records a CC0 dataset. Mova's card
declares Apache-2.0, but its NeuCodec dependency has an access gate. A corpus
consent-file digest records provenance integrity; it does not itself grant rights
or unlock model access. Source voice identity remains disabled by default.

Both NeuCodec repositories returned an anonymous `401 / GatedRepo` for the
required pinned files. Their public pages require login and agreement to
share Hugging Face account information. No gate was bypassed and no terms
were accepted by automation. On-server authorization was checked without
printing credentials; the exact login procedure is kept with the Mova
qualification notes.

The completed scoped server audit found no active credential in the current
root environment or selected default/legacy/R02 service caches. It did not
search arbitrary private directories. The existing Cosy environment provides
`hf` from Hub 0.36.2; the older main R02 environment has no `hf` command. See
[HF_ACCESS.md](HF_ACCESS.md) for private interactive login and separate gate
verification. The separate private directory and verifier are now staged on
the target; `hf auth login --help` passed and the verifier explicitly reported
the missing token. No login, gate acceptance or credential upload was performed.

[HolosTTS](https://huggingface.co/patriotyk/HolosTTS) is an additional open-access
Ukrainian candidate under MIT, with separate model and voice-encoder weights.
Its custom voice is a 256-value reference embedding; this is not evidence that
all source emotion, pitch dynamics or pauses are transferred. The upstream
card states that the packaged preset voices were obtained without their
owners' consent. This task therefore uses only the provided permitted sample,
with a locally empty preset collection. Upstream RTX 3090/5090 timings are not
measurements on the two Pascal cards.

See [HOLOS_CANDIDATE.md](HOLOS_CANDIDATE.md) and
[HOLOS_FRONTEND.md](HOLOS_FRONTEND.md) for the frozen reference and full-text
paths. [UK_VOICE_CANDIDATE_TRIAGE.md](UK_VOICE_CANDIDATE_TRIAGE.md) also records
the public Ukrainian Qwen3-TTS candidate and OpenVoice V2. Neither has a target
inference result here. Qwen's nominal streaming layout option does not make
its inspected whole-waveform API yield audio incrementally. OpenVoice is a
tone-conversion candidate requiring a separate Ukrainian synthesizer; it
cannot be credited with source emotion or native Ukrainian TTS coverage merely
because its converter accepts a waveform.

## Separate runtime environments

`requirements-asr-pascal.txt` pins an isolated **source-compatible candidate**:
Python 3.11, Faster-Whisper 1.1.1, CT2 4.4.0, cuBLAS 12.1.3.1, cuDNN 8.9.7.29.
The [Faster-Whisper GPU instructions](https://github.com/SYSTRAN/faster-whisper#gpu)
explicitly pair CT2 4.4.0 with CUDA 12/cuDNN 8. The exact
[CT2](https://pypi.org/project/ctranslate2/4.4.0/),
[cuBLAS](https://pypi.org/project/nvidia-cublas-cu12/12.1.3.1/), and
[cuDNN](https://pypi.org/project/nvidia-cudnn-cu12/8.9.7.29/)
packages are published. This seed requirements file pins principal
dependencies, not every transitive package. The actual R02 target uses Python
3.12.3 and has completed the Small/Base GPU tests reported above; do not
confuse that deployment receipt with these illustrative Python 3.11 commands.
Archive the complete resolved `pip freeze` and probe output with each run;
promote to an immutable hashed lock only after a successful test.

Illustrative staging commands, to execute on the verified GPU host through
JediControl after capacity checks:

```bash
python3.11 -m venv /opt/emergmesh/venvs/asr-pascal-r02
/opt/emergmesh/venvs/asr-pascal-r02/bin/python -m pip install -r labs/voice_translation/requirements-asr-pascal.txt
/opt/emergmesh/venvs/asr-pascal-r02/bin/python -m pip freeze
```

Expose the **venv's** NVIDIA library directories to the ASR process before it
starts; do not copy them into system directories. For example, from that venv:

```bash
emerg_asr_libraries="$(python -c 'import nvidia.cublas, nvidia.cudnn; from pathlib import Path; print(str(Path(nvidia.cublas.__path__[0]) / "lib") + ":" + str(Path(nvidia.cudnn.__path__[0]) / "lib"))')"
LD_LIBRARY_PATH="$emerg_asr_libraries${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" python -m labs.voice_translation.hardware_probe --runtime
```

TTS environments must be independent:

- CosyVoice's [requirements](https://github.com/QwenAudio/CosyVoice/blob/main/requirements.txt)
  specify Torch/Torchaudio 2.3.1 with cu121. Start with its plain inference path;
  optional TensorRT/vLLM acceleration is not qualified for GTX 1050. Do not copy
  every upstream training/accelerator dependency into the ASR venv.
- Chatterbox's [pyproject](https://raw.githubusercontent.com/resemble-ai/chatterbox/master/pyproject.toml)
  specifies Torch/Torchaudio 2.6.0 for Python <3.14. Choose a Pascal-capable wheel
  and preserve the matching model revision. Test synthesis, not merely import.
- Mova's GGUF is only one part of memory consumption; its codec and frontend
  must be loaded and measured too. Prefer a permitted preset voice for baseline.

Do not interpret the upstream CosyVoice 150 ms claim, the Faster-Whisper RTX
3070 Ti benchmark, or Mova's RTX 4090/i9 results as GTX 1050 results.

## Read-only hardware inventory

```bash
python -m labs.voice_translation.hardware_probe
python -m labs.voice_translation.hardware_probe --runtime
```

The probe reports actual system RAM, PCI display devices, installed package
versions, and `nvidia-smi` UUID/bus/VRAM/utilization per card. Optional Torch/CT2
enumeration runs in a subprocess with a timeout. Missing tools and failed reads
are explicitly unavailable; no synthetic GPU configuration or combined VRAM is
reported. Runtime CUDA indices can be remapped and must be matched to physical
devices in deployment. Enumeration is not a successful inference test.

## Immutable corpus manifest

`benchmark.py` accepts **local integer-PCM WAV files only**. All paths are
relative to and contained in the manifest directory. URLs, absolute/drive paths,
traversal and escaping symlinks are rejected. Limits: 128 samples, 32 MiB/WAV,
60 s/sample, 600 s total, mono/stereo, 8–48 kHz, PCM8/16/24/32. The source bytes
are read once, hashed, decoded and resampled once; all models reuse the same
read-only 16 kHz inference array. The source recording is never overwritten.

Each sample needs a verbatim ASR reference and its UTF-8 SHA256, plus a local
permission/license record and its SHA256. A recording intentionally containing
silence can have an empty reference; its WER/CER remain null, while hallucinated
words are counted. The example uses placeholders that **must** be replaced by
actual file/text hashes:

```json
{
  "schema": "emergmesh.voice-corpus.v1",
  "samples": [
    {
      "id": "uk_conversation_001",
      "path": "audio/uk_conversation_001.wav",
      "sha256": "<SHA256 of exact WAV bytes>",
      "language": "uk",
      "direction": "uk->en",
      "scenario": "conversation",
      "reference": "Доброго дня! Як ваші справи?",
      "reference_sha256": "<SHA256 of exact UTF-8 reference string>",
      "consent": {
        "basis": "speaker_permission",
        "file": "permissions/speaker_001.txt",
        "sha256": "<SHA256 of exact permission record bytes>",
        "voice_identity_allowed": false
      }
    }
  ]
}
```

Allowed language tags: `ru`, `uk`, `en`, `mixed`, `surzhyk`. Direction is
`<language>->ru|uk|en`. Scenarios: `conversation`, `fast`, `emotional`, `whisper`,
`shout`, `noise`, `youtube`, `two_way`, `reconnect`, `code_switch`, `surzhyk`,
`control`. Consent bases: `speaker_permission`, `self_recorded`,
`licensed_dataset`, `synthetic`. Synthetic fixtures must remain labelled
synthetic and cannot satisfy real speech/audio-route acceptance.

The target-language direction is provenance metadata in this ASR-only tool;
it does not cause translation. Run ASR with `task=transcribe` so the source
reference stays comparable across models. A full-pipeline corpus should carry
separate translation/voice judgments in its own report.

## Run a comparison

The models must already be staged or cached. Offline loading requires
`model.bin`, `config.json`, `tokenizer.json`, and `preprocessor_config.json`.
Aliases `base` and `small` resolve only existing HF cache snapshots; the tool
never downloads a model or falls back to fetching a tokenizer.

```bash
python -m labs.voice_translation.benchmark validate /srv/emergmesh-evidence/corpus/manifest.json
python -m labs.voice_translation.benchmark run \
  --manifest /srv/emergmesh-evidence/corpus/manifest.json \
  --model base=/srv/models/faster-whisper-base \
  --model small=/srv/models/faster-whisper-small \
  --model old=/srv/models/existing-r01-whisper \
  --device cuda --device-index 0 --compute-type int8_float32 \
  --beam-size 1 --warmup 1 --repetitions 3 \
  --out /srv/emergmesh-evidence/r02-asr-comparison-001.jsonl
```

`old=` can compare an existing CT2 Whisper directory. If R01 uses another model
family, this CLI cannot impersonate it; use that implementation and the same
corpus through its adapter. Model file hashes, corpus hashes, preprocessing,
versions and decode options are written into the JSONL. Outputs are created
exclusively; an existing report is never overwritten.

Each model has separate load timing, its first inference, warmup rows, and warm
repetitions. "Cold" means first inference after loading that model in the current
process; OS file cache and CUDA context are uncontrolled. Model hashing itself
may warm the file cache. This is not a cold machine boot benchmark. Warmup and
the first inference are excluded from warm summary percentiles.

The transcription generator is fully consumed **inside** the timed stage.
RTF is ASR elapsed time divided by input recording duration. Normalized WER/CER
are calculated after that timer. P50/P95 use nearest-rank percentiles and expose
sample counts and a small-sample warning. They are **ASR stage percentiles**,
never the 1–2 s / P95 3 s end-to-end target. The output explicitly sets
`end_to_end_latency_ms: null`, `real_audio_path_verified: false`, and
`acceptance_status: not_evaluated`.

GPU samples carry UTC and local monotonic start/end timestamps, UUIDs, used/total
VRAM and utilization independently for each GPU. They cover whole devices,
including other workloads. Sampling can miss transient peaks. An unavailable
sample is an error/unknown, not zero usage. CPU runs remain valid ASR-stage runs
when GPU sampling is unavailable, with the absence visible in the report.

## Remaining live acceptance

### Actual Chatterbox V2 result on VM105

The operator's 2026-12-18 VM105 run completed the fixed RU/EN text corpus with
`chatterbox-tts==0.1.7`, Torch/Torchaudio 2.6.0+cu118, the 123-wheel lock and
the reviewed RU/EN lazy-Chinese-initialization patch. This is the named
`chatterbox-v2-r02-ru-en-lazy-chinese` variant. It used the packaged default
conditioning, with no FLEURS or external human voice prompt. The old worker
on physical GPU1 was temporarily stopped for the measurement and restored
afterwards by the operator's supervisor.

| Actual metric | Result | Scope |
|---|---:|---|
| Model load | 39.590 s | Filesystem was warmed by the preceding hash inventory |
| First call after load: first native output | 17.182 s | One RU utterance, completed waveform |
| Warm first native output P50 / P95 | 4.990 / 7.315 s | Six RU/EN fixed texts, nearest-rank percentiles |
| Warm output RTF P50 / P95 | 1.306 / 1.448 | Synthesis time / generated audio duration |
| Physical GPU1 sampled peak | 3717 MiB / 4096 MiB | Whole-device samples, not exact process allocator peak |
| Physical GPU1 sampled utilization maximum | 99% | Sampled device utilization |

The model **did fit and synthesize on one four-GiB GTX 1050 Ti** in this
configuration. On the tested utterance lengths, synthesis alone exceeded the
entire requested 1–2 second voice-to-voice budget and three-second P95 target.
It is therefore not the default low-latency choice from these results. This is
not a measured E2E latency, and reducing the utterance length would define a
new quality/latency experiment. The public `generate()` API returned a full
utterance; slicing that result into network packets does not alter this limit.
There are only six warm observations, so the P95 is a small-sample statistic.

Evidence: archived target TTS measurements and a reviewed private compact
export, SHA256
`163ae6093bc62ab1a773fc0df3ed79cc528c0069ed0e05218834ae81b2343d06`.
Its individual WAV records carry their own hashes. Naturalness, source-prosody
transfer, mixed-language speech and the user-device audio path are not qualified
by these text-to-WAV stage timings. The contemporaneous Piper UK run contained
missing-phoneme warnings; its speed must not be presented as a clean Ukrainian
quality result before the guarded frontend correction and rerun.

### Incremental ASR correction after the first real route trial

Independent short-window decoding was not accepted as a streaming solution.
`streaming_asr.py` now retains up to eight seconds of original PCM separately
for each direction and epoch. It decodes the retained window and confirms the
common prefix of two hypotheses produced after distinct audio updates. Word
timestamps constrain agreement and remove already committed source spans. The
policy is based on the published LocalAgreement approach described by
[Whisper-Streaming](https://github.com/ufal/whisper_streaming) and its
[primary paper](https://aclanthology.org/2023.ijcnlp-demo.3/); this helper is an
independent implementation and does not vendor that project.

The adapter uses the local Silero CPU assets bundled with faster-whisper as a
speech/no-speech guard. It does not remove silence before recognition or
compress the source clock. See the pinned
[1.1.1 VAD source](https://github.com/SYSTRAN/faster-whisper/blob/v1.1.1/faster_whisper/vad.py)
and [1.2.1 VAD source](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/faster_whisper/vad.py).
Segments rejected by the model's confidence/no-speech checks are not converted
into translation. Those checks cannot prove semantic correctness.

Default settings require three stable words or a confirmed punctuation boundary,
retain 200 ms of right context, and allow explicit end-of-input or 180 ms of
Silero-detected trailing silence to finalize the remaining hypothesis. A final
single-hypothesis flush is labeled separately from two-update agreement.
Replaying the same audio does not count as a second confirmation. If early
hypotheses are unstable, first output can exceed the 1–2 second target; there is
no latency guarantee or claimed quality improvement until the same real corpus
is rerun.

The worker captures a context reference in each input job, replaces that object
on configuration/mute, and finalizes after the last input frame even when the
segmenter emits nothing for `flush`. A committed result carries its own source
PCM span for metadata, prosody and playback; it must not be assigned the most
recent chunk's timestamp. Bounded ASR and synthesis queues are separate so
playout pacing does not block the next recognition pass. Cancellation/deadline
and queue-overflow drops remain explicit failures, not delivered translations.

The energy segmenter can omit quiet frames before the ASR helper sees them.
Short omitted spans therefore use explicitly counted zero padding in the ASR
context; this preserves source positions but is not an assertion that the
original missing waveform was recovered. Long gaps finalize the prior pending
hypothesis and start a new window. When the eight-second budget would discard
unconfirmed context, diagnostics count the discarded source frames. Record
`asr_stream` with actual results and do not conceal these limits.

`FasterWhisperASR.transcribe(frame, language)` and the existing ASR-only benchmark
retain their nonincremental behavior for baseline comparability. Incremental
recognition uses `Pipeline.new_asr_context(direction, epoch)` and
`Pipeline.prepare(frame_or_None, source, target, context, final)`. A final
`None` input is valid and idempotent after the tail has been emitted. Context RTF
and newly received audio RTF have separate denominators. Neither is E2E.

Eight deterministic policy tests verify source-clock, replay, epoch, VAD and
final-tail behavior; fake hypotheses are explicitly identified in the tests.
They do not qualify Russian, Ukrainian, mixed speech, speech recognition
accuracy or real GPU throughput.

Before enabling an R02 route, compare the same permitted ordinary/fast/emotional/
whisper/shout/noisy/YouTube recordings against R01, test both directions under
load and disconnect/reconnect, and capture actual virtual-device playback.
Measure onset and first rendered playback using the same client monotonic clock.
Server first-byte time alone cannot supply this metric. Preserve original,
R01 output, and candidate output WAVs without extra lossy transcoding.

The prosody sidecar should carry normalized pitch contour/confidence, relative
energy, pauses, rate, semantic emphasis and boundary/emotion hypotheses without
a speaker embedding by default. A missing pitch estimate for whisper or silence
stays missing. Synthesis instructions are not proof that source prosody was
preserved; that needs listening and separate expressive-speech evaluation.

## Verification of the measuring code

```bash
python -m unittest labs.voice_translation.tests.test_benchmark -v
```

These tests cover alias rejection during resampling, PCM24 sign extension,
unsigned PCM8, duration/byte limits, truncated WAV rejection, path confinement,
audio/reference/consent hashes, one-read corpus preparation, immutable inference
arrays, generator timing, null E2E, WER edge cases and separate GPU metrics.
They use synthetic data and fake inference only to test measurement mechanics;
their success does not qualify any model, hardware, language or real audio path.
