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
| Fun-CosyVoice 3.0 | TTS: RU/EN; no official UK | Text-in/audio-out streaming | Plain PyTorch TTS comparison on GPU 1 |
| Chatterbox Multilingual | TTS: RU/EN; no official UK | Public `mtl_tts.generate()` returns complete audio | Compare phrase synthesis and quality; report non-streaming model |
| Mova TTS | UK | Audio chunk generator | Codec access gate; use the permitted test reference after authorized access |
| HolosTTS | UK | Whole-fragment text/prosody preparation, incremental audio decoder | Open-access alternative; qualify its custom-reference path on the target |
| Piper Ukrainian | UK | Sentence-level output | Light control route; does not satisfy expressive transfer |

Primary sources and exact code/weight licenses are in the machine-readable
matrix. The claims above come from [Faster-Whisper](https://github.com/SYSTRAN/faster-whisper),
[SeamlessStreaming](https://huggingface.co/facebook/seamless-streaming),
[Seamless languages](https://github.com/facebookresearch/seamless_communication/blob/main/docs/m4t/README.md),
[SeamlessExpressive](https://huggingface.co/facebook/seamless-expressive),
[CosyVoice3](https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512),
[Chatterbox languages](https://github.com/resemble-ai/chatterbox#supported-languages),
[Chatterbox inference code](https://github.com/resemble-ai/chatterbox/blob/master/src/chatterbox/mtl_tts.py),
[Mova](https://huggingface.co/Mikhailo/mova-tts), and
[Piper Ukrainian voice](https://huggingface.co/rhasspy/piper-voices/blob/main/uk/uk_UA/ukrainian_tts/medium/MODEL_CARD).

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
- The first plain-FP32 CosyVoice3 attempt was killed at its 5 GiB cgroup RAM
  limit before the model-loaded event. No WAV resulted. This proves that this
  bounded configuration failed; it is not a GPU-memory failure or proof that
  another precision/memory configuration cannot run. A separately recorded,
  capacity-checked retry is required before judging the candidate.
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

The actual default three-second endpoint gate rejected late translated output.
A separately labelled six-second diagnostic admitted sound at approximately
4.67 s from the observed input onset. This is a real WASAPI loopback observation,
not a DAC timestamp or P95 claim. Subsequent duplex and recovery tests failed;
their full limitations are retained in the acceptance report.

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
were accepted by automation. Existing on-server authorization is being checked
without printing credentials; the exact login procedure is kept with the Mova
qualification notes.

[HolosTTS](https://huggingface.co/patriotyk/HolosTTS) is an additional open-access
Ukrainian candidate under MIT, with separate model and voice-encoder weights.
Its custom voice is a 256-value reference embedding; this is not evidence that
all source emotion, pitch dynamics or pauses are transferred. The upstream
card states that the packaged preset voices were obtained without their
owners' consent. This task therefore uses only the provided permitted sample,
with a locally empty preset collection. Upstream RTX 3090/5090 timings are not
measurements on the two Pascal cards.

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

Evidence: VM105
`/opt/emergmesh-speech/r02/results/tts_candidates_20261218/chatterbox-v2/measurements.jsonl`.
The reviewed local compact export was
`private-evidence/tts-compact-results.json`, SHA256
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
