# Ukrainian identity synthesis: access and implementation review

Checked 2026-12-18. This is primary-source/package/access evidence, **not an
inference benchmark**. No gated weights were downloaded, no terms accepted,
and no account token was requested or printed by this review. The current
preferred practical candidate is HolosTTS; Mova remains a separate candidate
whose official codec access and runtime dependencies must be satisfied.

## Mova 0.2.4

The [official model](https://huggingface.co/Mikhailo/mova-tts) is a Ukrainian
NeuTTS-Air derivative with reference-conditioned synthesis. The
[official package](https://pypi.org/project/mova-tts/0.2.4/) supports Python
3.10–3.13 and declares Apache-2.0 for code/model; the vendored ipa-uk code is
MIT. Its 24 kHz streaming decoder emits an initial 0.2 s after 35 generated
codec tokens, then approximately one-second chunks. It processes long text
in sentences. RU/EN output and arbitrary code-switch output are not claimed.
Published RTX4090/i9-13900KF timings are upstream measurements, not GTX1050Ti
results. Source: [project](https://github.com/MykhailoMS/mova-tts).

### Actual access result

Both official codec pages require an authenticated Hugging Face account to
review/accept the displayed conditions and share account information:

- [neuphonic/neucodec](https://huggingface.co/neuphonic/neucodec)
- [neuphonic/neucodec-onnx-decoder](https://huggingface.co/neuphonic/neucodec-onnx-decoder)

Public Hub metadata for both reports `gated:"auto"`, with affiliation and role
fields. The Mova installation guide says approval is automatic after accepting
the conditions. This review did not perform that action or assert that a
particular operator account lacks access.

Anonymous HEAD requests against these **exact revisions/files** returned
HTTP401 and `X-Error-Code:GatedRepo`; downloaded model bytes were zero:

| Repository | Revision | File |
|---|---|---|
| neuphonic/neucodec | a940021324df13a07f44185f0a17c6dac3698179 | pytorch_model.bin |
| neuphonic/neucodec-onnx-decoder | ac01424f74ea25b245132252168e2191b3d859fa | model.onnx |

If an authorized profile already exists on the GPU VM, check it through the
normal Hugging Face client without exposing tokens in chat/logs. Otherwise
prepare `hf auth login` in the operator's private terminal; the operator must
review any account/terms step. Do not fetch a rehosted gated codec to avoid this
requirement. Account login and model access approval are separate operations.

### Exact public artifact metadata

These are Hub/PyPI metadata sizes and SHA256 values, not measured VRAM:

| Artifact | Bytes | SHA256 |
|---|---:|---|
| mova_tts-0.2.4-py3-none-any.whl | 274003 | a90b909a04dfbab65ab2c284a4126b5f08a2f1cb80ffa520adeaa743d94cacb4 |
| Mova Q4_K_M GGUF | 596267168 | 35c67dab5a95c915aa5a04c749d50fcba78c458ba5c2f8a2b8b00994e82c4d31 |
| Mova Q8_0 GGUF | 802658528 | 7c5bae961ae1c94b6f0b13cdce30b1310f3d23ae686d9c607d765ed8da5957da |
| NeuCodec pytorch_model.bin | 1160509432 | 30c3ea13ceeb2de693c56e5e33a1b7e00d44c95dcdd08a4ed0d552d0bf59ebdf |
| NeuCodec model.onnx | 782565930 | 2a43d034d7537a9251c547eba77204c3c77de7f1fb918ed494b6b71ba400ecd1 |

Mova model revision: `281164c6b17fff77d5fdcc28db20ea19ee4c812b`.
Metadata endpoints: [Mova](https://huggingface.co/api/models/Mikhailo/mova-tts?blobs=true),
[codec](https://huggingface.co/api/models/neuphonic/neucodec?blobs=true),
[decoder](https://huggingface.co/api/models/neuphonic/neucodec-onnx-decoder?blobs=true),
[package](https://pypi.org/pypi/mova-tts/0.2.4/json).

### Reproducible bootstrap plan and blockers

The small public wheel was downloaded and SHA-checked for source inspection
without installing/importing it. Its implementation makes `device="cpu"` the
conservative first trial on this VM: CUDA mode forces llama.cpp flash attention
and places the complete Torch codec on CUDA. A small GGUF alone does not show
that the complete stack fits 4 GiB. Never pool the two cards' memory.

The reviewed `neucodec==0.0.4` package requires NumPy>=2.0.2, Torch/Torchaudio>=2.5.1,
torchao>=0.12.0 and torchtune>=0.3.1. Mova additionally caps torchao<0.18.
These constraints do not fit the existing Chatter/Cosy NumPy1.x environments.
Use a separate environment and resolve a complete hashed CPU runtime before
installation; no compatible complete package lock has been certified here.
NeuCodec also eagerly loads `facebook/w2v-bert-2.0` and its feature extractor.
Those additional weights must be counted, pinned and provisioned. Neither the
GGUF size nor the two codec file sizes above describe the full runtime.

The bootstrap sequence, after normal account access is established, is:

1. Pin all selected model revisions and files, including the semantic encoder,
   `Mikhailo/naholos-tagger`, and the numeric verbalizer/tokenizer if digits will
   be accepted. Hash cards/licenses as well as weights.
2. Resolve a separate Python3.12 CPU environment, build/hash llama-cpp-python
   for the actual CPU instruction set, and test imports without GPU/model load.
3. Fetch only the approved official files using the authorized HF profile;
   never copy its token into model configuration or benchmark evidence.
4. Run offline with local paths, fixed seeds, `device="cpu"` and bounded
   thread/memory/time limits. Do not let unseen numeric text trigger a lazy
   model download. No package/model installation occurs inside the old envs.
5. Use the already permitted operator recording and an accurate source
   transcript. The current live profile snapshot has PCM but no verified
   reference transcript, so Mova needs an additional typed transcript contract
   before live enrollment can be enabled. Do not silently substitute MT text.
6. Measure voice encoding, first native chunk, total time, output RTF, memory
   and similarity separately; no transport or playback latency is inferred.

This plan is intentionally not an executable unpinned `pip install mova-tts`.
The access check and source review found concrete additional assets and
dependency conflicts; a complete working bootstrap must resolve those first.

## Open-access alternatives

### HolosTTS: first practical Ukrainian candidate

[HolosTTS](https://huggingface.co/patriotyk/HolosTTS) has a direct Ukrainian
reference-voice encoder and native decoder-window streaming at 24 kHz. Code
and weights declare MIT. Its [0.4 wheel](https://pypi.org/project/holos-tts/0.4/)
declares ordinary Torch/Torchaudio/NumPy/SciPy/librosa/Transformers dependencies,
making a read-only borrowed cu118 runtime plausible after exact import checks.

Public metadata returned `gated:false`; anonymous HEAD on both `holos.pt` and
`voice_encoder.pt` at revision `5d40fbaa99e55ebd3359a161bc86728ffdbd5c5f` returned
HTTP200. The respective files are 542470875 and 192376731 bytes. This is access
evidence, not a loaded model or Pascal memory result.

The model card explicitly states its preset voices were obtained without
their owners' consent. R02 will use only the operator's already authorized
recording, with no preset selection. A local empty voice dictionary satisfies
the stock constructor while an explicitly supplied custom tensor selects the
permitted voice. Source/package inspection is from
[the official repository](https://github.com/patriotyk/HolosTTS).

The ONNX package's current Linux dependency installs ORT-GPU>=1.28 with CUDA
extras; its TensorRT extra uses CUDA13. Do not infer Pascal support or install
those extras automatically. The plain Torch path is the initial candidate.
Whole-fragment text/prosody encoding precedes native decoder chunks; this is
not incremental text ingestion. Independent timing and listening are still
needed for naturalness, voice similarity and expression.

### OpenVoice V2 plus Ukrainian base TTS

[Official QA](https://github.com/myshell-ai/OpenVoice/blob/main/docs/QA.md)
describes language-independent tone conversion when a base speaker TTS exists
in the target language. Code and
[official V2 weights](https://huggingface.co/myshell-ai/OpenVoiceV2) declare MIT.
The converter checkpoint is 131320490 bytes; Hub metadata is ungated. This is
a plausible Piper-UK → tone-conversion alternative using the permitted target
reference, not proof of Ukrainian recognition or translated expression.
The official install uses Python3.9; Python3.12 compatibility and all optional
watermark/VAD dependencies require a separate checked setup. Conversion adds a
stage, preserves the base speech's content/timing to its extent, and cannot be
assumed to recover the original speaker's missing emotional prosody.

### Seed-VC and OmniVoice: reserve candidates

[Seed-VC](https://github.com/Plachtaa/seed-vc) has a genuine real-time conversion
path. Its 25M converter still needs the XLSR content model, speaker features
and HIFT vocoder; converter parameter count alone is not the memory footprint.
The [official weights](https://huggingface.co/Plachta/Seed-VC) and code use
GPL-3.0. Claimed algorithm/device delays are upstream, not these GTX1050Ti
measurements. It remains a separate stage after Ukrainian TTS until tested.

[OmniVoice](https://huggingface.co/k2-fsa/OmniVoice) explicitly lists Ukrainian
and supports reference cloning. Its code is Apache-2.0, but its model card says
the pretrained model is CC-BY-NC because of training-data restrictions. The
main FP32 weights plus audio tokenizer total approximately 3.26GB on disk,
before activations. Its recommended Torch2.8+cu128/FP16 setup cannot simply be
assumed suitable for Pascal. The Ukrainian LoRA introduces another asset and
does not cure these runtime/license uncertainties. No candidate in this file
is advertised as an accepted identity-preserving Ukrainian route yet.
