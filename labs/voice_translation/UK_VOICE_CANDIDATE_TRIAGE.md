# Additional Ukrainian voice candidates: source-only triage

Checked 2026-12-18. Public metadata and pinned source/configuration files were
read; **neither model's weights were downloaded or inferred**. No environment,
service or device was changed. This does not replace the scheduled Holos trial.

## Decision

Keep Holos and its new offline Ukrainian frontend first in the actual test
queue. Neither additional candidate has demonstrated better quality, latency or
memory use on VM105. Qwen UK is the more interesting expressive-quality candidate
because its author trained Ukrainian styles and reference conditioning together.
OpenVoice V2 is the smaller additional timbre-conversion experiment, useful if
Holos does not satisfy identity quality, but it does not supply the missing
source-prosody transfer on its own. These are engineering priorities inferred
from the interfaces and asset budgets, not benchmark conclusions.

## Qwen3-TTS Ukrainian styles

[Author's model card](https://huggingface.co/aloudreader/qwen3-tts-0.6b-uk-styles)
declares Apache-2.0, Ukrainian reference cloning from a 5–10 second clip with its
matching transcript, explicit stress marks and 40 styles including whispering
and laughing. The model was trained using `language="russian"` as the Ukrainian
language ID and `non_streaming_mode=True`. This ID must remain an internal
adapter detail; it does not establish Russian synthesis quality for this
fine-tune. Style instruction capability is not automatic extraction or exact
transfer of the original speaker's prosody. The author also prohibits cloning
identifiable participants of the named training dataset; the current operator's
separately approved reference would be the intended experiment.

The immutable public model revision returned by the
[official API](https://huggingface.co/api/models/aloudreader/qwen3-tts-0.6b-uk-styles?blobs=true)
is `117473bc495a17cde8d3198804d28dfa8a57d4a7`, `gated=false`.

| Asset | Bytes | LFS SHA256 |
|---|---:|---|
| `model.safetensors` | 1,829,344,272 | `c7b4344119458d6d1fe0131525bec99a1255f87f108875517cd354429cdff622` |
| `speech_tokenizer/model.safetensors` | 682,293,092 | `836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258` |

These two files total 2,511,637,364 bytes before text-tokenizer/configuration
files. Hub metadata counts 914,643,008 BF16 parameters in the main file, despite
the family name containing “0.6B”. Its FP32 parameter arithmetic alone is
3,658,572,032 bytes, leaving little of one independent 4 GiB GPU for the speech
codec, activations and CUDA state. This is a static estimate, not observed VRAM.

The inspected official Qwen source revision is
`022e286b98fbec7e1e916cb940cdf532cd9f488e`, code Apache-2.0. Its
[package metadata](https://github.com/QwenLM/Qwen3-TTS/blob/022e286b98fbec7e1e916cb940cdf532cd9f488e/pyproject.toml)
pins Transformers 4.57.3 and Accelerate 1.12.0, with Python >=3.9. It therefore
does not match the borrowed Transformers 4.53.3 environment unchanged; an
isolated reviewed dependency selection is needed. A Pascal experiment must
explicitly test the chosen FP16/FP32 path and math/eager attention. The card's
BF16 example and FlashAttention configurations cannot be assumed appropriate
for GTX1050Ti. No fit or latency promise is justified by file sizes.

The official
[high-level API](https://github.com/QwenLM/Qwen3-TTS/blob/022e286b98fbec7e1e916cb940cdf532cd9f488e/qwen_tts/inference/qwen3_tts_model.py)
first completes `model.generate`, then decodes all codec tokens and returns a
list of complete waveforms. Its own docstring explains that setting
`non_streaming_mode=False` only simulates the text layout, without enabling real
streaming generation. This route must be labeled full-fragment synthesis;
dividing its returned WAV into packets would not reduce first-audio synthesis
latency. The author's
[style helper](https://huggingface.co/aloudreader/qwen3-tts-0.6b-uk-styles/blob/117473bc495a17cde8d3198804d28dfa8a57d4a7/uk_style.py)
temporarily replaces `model.generate`; concurrent requests would need explicit
serialization and guaranteed restoration to avoid request-style contamination.

The
[loader source](https://github.com/QwenLM/Qwen3-TTS/blob/022e286b98fbec7e1e916cb940cdf532cd9f488e/qwen_tts/core/models/modeling_qwen3_tts.py)
can fetch speech-tokenizer assets for a remote repository ID. Any future runner
must use a fully populated checked local directory and offline environment,
including the codec, processor and generation configuration. No closed model
or alternative mirror is needed for the inspected revision. First useful test:
one short licensed Ukrainian sentence, approved transcript-matched reference,
bounded generation, actual output WAV/identity listening and peak memory; only
then the shared text suite. No bootstrap was created for this triage.

## OpenVoice V2 tone-color converter

The [official repository](https://github.com/myshell-ai/OpenVoice) and
[official weight card](https://huggingface.co/myshell-ai/OpenVoiceV2) declare MIT.
The supplied native TTS languages are English, Spanish, French, Chinese,
Japanese and Korean, excluding Russian and Ukrainian. The converter operates
on audio and a reference embedding, so using existing Piper-generated Ukrainian
or Russian is a plausible separate experiment, not evidence that native
OpenVoice TTS supports those languages.

The
[official metadata API](https://huggingface.co/api/models/myshell-ai/OpenVoiceV2?blobs=true)
reports `gated=false` and revision
`f36e7edfe1684461a8343844af60babc2efbb727`:

| Selected converter asset | Bytes | SHA256 |
|---|---:|---|
| `converter/checkpoint.pth` | 131,320,490 | `9652c27e92b6b2a91632590ac9962ef7ae2b712e5c5b7f4c34ec55ee2b37ab9e` |
| `converter/config.json` | 838 | `9dfff60350b8c63f2c664efd92a61b2516efb22671466960f0e5dfebd881fa47` |

The configuration selects 22,050 Hz and a 256-channel speaker embedding. Its
size suggests a materially smaller experiment than Qwen, but checkpoint size
does not measure working memory, RTF or streaming behavior.

Inspected source revision:
`74a1d147b17a8c3092dd5430504bd83ef6c7eb23`. The
[converter API](https://github.com/myshell-ai/OpenVoice/blob/74a1d147b17a8c3092dd5430504bd83ef6c7eb23/openvoice/api.py)
loads a complete input waveform, converts its complete spectrogram and returns
the complete waveform. It is not a native incremental audio generator.
`extract_se` derives and averages reference embeddings; no time-varying original
prosody track is passed to `convert`. A Piper-to-converter cascade would retain
the synthetic source's phrasing unless another stage explicitly supplies
prosody. Whisper/laughter and exact timbre preservation remain to be tested.

Concrete preparation issues:

- The official
  [requirements](https://github.com/myshell-ai/OpenVoice/blob/74a1d147b17a8c3092dd5430504bd83ef6c7eb23/requirements.txt)
  pin NumPy 1.22.0, librosa 0.9.1 and faster-whisper 0.9.0. This Python 3.9-era
  install recipe must not be pip-installed into the existing Python 3.12 runtime.
  A converter-only compatible overlay needs independent import/API checks.
- The default constructor invokes `wavmark.load_model()`. Offline preparation
  must account explicitly for its model and dependencies. Passing the apparently
  available `enable_watermark` keyword is broken at the inspected pin: it reaches
  the base constructor, whose signature rejects it. A no-model AST constructor
  check reproduced the `TypeError`; no weights or Torch were imported for it.
- The stock
  [reference helper](https://github.com/myshell-ai/OpenVoice/blob/74a1d147b17a8c3092dd5430504bd83ef6c7eb23/openvoice/se_extractor.py)
  can initialize a new Whisper medium model or invoke Silero VAD. Existing
  consent-bounded approved clips can instead call the converter's explicit
  `extract_se` path; no additional ASR or reference download should happen.
- Future inference should verify checkpoint keys strictly, stage weights on
  CPU before the chosen GPU, preserve output provenance and keep each speaker's
  embedding behind the current lease/revoke policy. Chunking would require a
  separately tested overlap/state strategy; packetization alone is insufficient.

The decisive additional comparison would be **same approved reference and same
Ukrainian text**: Piper alone, Piper plus converter and Holos. Include output
identity similarity, artifacts, source prosody loss and added first-audio time.
Until that exists, OpenVoice is a lower-size candidate, not an accepted solution
to the full voice-preserving translation requirement.
