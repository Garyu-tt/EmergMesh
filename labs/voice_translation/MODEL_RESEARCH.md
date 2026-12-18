# Voice-to-Voice R02 — model qualification and reproducible ASR measurements

Research date: 2026-12-18. **No model has been qualified on the owner's GPU server
by this research.** `model_matrix.json` separates source claims, calculated
capacity limits, and measurements. Unknown measurements are `null`.

This work extends EmergMesh's existing R01 route under `PLAN.md`. The benchmark
is an **ASR-stage instrument**, not a second application and not evidence of
microphone-to-ear translation. TTS, MT, network transport, real endpoint routing,
subjective voice quality, and interruption recovery require separate live tests.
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
| Mova TTS | UK | Audio chunk generator | Experimental UK candidate with authorized codec and preset voice |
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
is a useful reference. The current benchmark calls complete local samples and
does not claim to implement that streaming scheduler.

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

## Separate runtime environments

`requirements-asr-pascal.txt` pins an isolated **source-compatible candidate**:
Python 3.11, Faster-Whisper 1.1.1, CT2 4.4.0, cuBLAS 12.1.3.1, cuDNN 8.9.7.29.
The [Faster-Whisper GPU instructions](https://github.com/SYSTRAN/faster-whisper#gpu)
explicitly pair CT2 4.4.0 with CUDA 12/cuDNN 8. The exact
[CT2](https://pypi.org/project/ctranslate2/4.4.0/),
[cuBLAS](https://pypi.org/project/nvidia-cublas-cu12/12.1.3.1/), and
[cuDNN](https://pypi.org/project/nvidia-cudnn-cu12/8.9.7.29/)
packages are published. **This is not a claim of a successful installation or GPU
inference test on the target.** The file pins principal dependencies, not every
transitive package. Archive the complete resolved `pip freeze` and probe output
with each run; promote to an immutable hashed lock only after a successful test.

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
