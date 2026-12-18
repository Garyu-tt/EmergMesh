# TTS candidate environments and reproducible attempts

Status: **environment preparation and inference are separate gates.** Actual
VM105 Piper and Chatterbox measurements are recorded in `MODEL_RESEARCH.md`;
CosyVoice3 below is a staged candidate pending its own target attempt. An
available Python wheel is not proof of Pascal kernels, memory or useful latency.
The eight `test_tts_benchmark` tests exercise artifacts/failures with explicit
stubs; they are not model performance results.

The infrastructure session found two GTX 1050 Ti cards with **4096 MiB each**,
driver **580.196.07**, passed through to VM105. The VM has 10 GiB RAM. Its old
workers occupied about 2093 MiB on each GPU at the observed snapshot. Memory
stays per device; a failed test under that contention does not establish that
a model cannot fit on an otherwise idle 4 GiB card. Preserve the existing
working environments; their observed Torch 2.7.1+cu118 / Transformers 4.53.3
and ASR environment are distinct from the candidates below.

## Checked pins and Python 3.12 facts

| Candidate | Checked pins / source | Python 3.12 / API result |
|---|---|---|
| Piper CPU control | `piper-tts==1.5.0` | Published Linux x86_64 `cp39-abi3`, manylinux 2.17/2.28 wheel; Python >=3.9. Ubuntu 24.04 / Python 3.12 meet those ABI tags. The hash-verified wheel exports `PiperVoice`, `SynthesisConfig`; `load` and `synthesize` preserve our arguments and chunk fields. Runtime dependencies: `onnxruntime>=1,<2`, `pathvalidate>=3,<4`. Actual synthesis was measured; Ukrainian phoneme normalization requires its separate regression/rerun. |
| Chatterbox Multilingual V2 | `chatterbox-tts==0.1.7`, `torch==2.6.0`, `torchaudio==2.6.0`, `transformers==5.2.0`, `numpy==1.26.4`, `librosa==0.11.0`, `diffusers==0.29.0`, `safetensors==0.5.3`, `conformer==0.3.2` | Published package supports Python >=3.10; Torch's official 2.6.0 CUDA 11.8 channel is a candidate for Pascal. The wheel's `from_local` accepts only `ckpt_dir, device`; it loads V2. Our adapter checks this signature. |
| Chatterbox V3 source option | Git `ab55923c27757c90cfcc407baa57dc25a7d25217` | This revision adds `from_local(..., t3_model=...)`. Its pyproject points Perth at moving `master`; a source install is **not fully pinned** until that transitive revision is resolved and recorded. Do not silently call V2 results V3. |
| CosyVoice3 | Git `06becc8476ae40d1cb9afe8143e7311e650a301c`; upstream `torch==2.3.1`, `torchaudio==2.3.1`, `transformers==4.51.3`, `numpy==1.26.4`, `onnxruntime-gpu==1.18.0` | Published Torch/Torchaudio and ORT 1.18.0 Linux x86_64 CPython 3.12 wheels exist. Matplotlib 3.7.5 also has a cp312 wheel. The complete upstream requirements additionally pin grpcio/grpcio-tools 1.57.0 and pyworld 0.3.4, for which the checked release files contain no Linux x86_64 cp312 wheels; those paths require source builds or a documented inference-only dependency selection. |

The selected Piper 1.5.0 wheel inspected has SHA256
`c3c88342559ab0c859163649f0ab77e31c123e4265516e72973ac9a265887de6`
and size 14,285,445 bytes. Piper 1.3.0's API was checked earlier, but the current
Russian Denis voice explicitly requires >=1.5; API compatibility alone does not
make those newer weights compatible with the earlier runtime.
The Chatterbox 0.1.7 wheel inspected has SHA256
`83782500e3ad4e7c919132e9d7eb8755f29f57c5bde5ec48c655ca23a4eb113c`.

Official channel indexes also explicitly list these Linux x86_64 **cp312**
artifacts (index metadata checked; the large binaries were not downloaded here):

- Torch 2.3.1+cu121: SHA256
  `b3c586f4ab25e83efffccfb97079e91325329bc228166555c4bb93957753d4ea`,
  [official CUDA 12.1 index](https://download.pytorch.org/whl/cu121/torch/).
- Torch 2.6.0+cu118: SHA256
  `9f7d170d6c78726945d95fcc3a3d7601f36aed0e6e0dc9ca377a64d6a8fd7b3a`,
  [official CUDA 11.8 index](https://download.pytorch.org/whl/cu118/torch/).
- ORT GPU 1.18.0 CUDA 12 build: SHA256
  `546fbf2dcb7a2830ca69bde0c38665a88a9454e923ebb76bedf85eaed33a6f4a`,
  [Microsoft CUDA 12 feed](https://aiinfra.pkgs.visualstudio.com/PublicPackages/_packaging/onnxruntime-cuda-12/pypi/simple/onnxruntime-gpu/).

Primary metadata/source:
[Piper 1.5.0](https://pypi.org/pypi/piper-tts/1.5.0/json),
[Chatterbox 0.1.7](https://pypi.org/pypi/chatterbox-tts/0.1.7/json),
[Chatterbox pinned pyproject](https://github.com/resemble-ai/chatterbox/blob/ab55923c27757c90cfcc407baa57dc25a7d25217/pyproject.toml),
[CosyVoice pinned requirements](https://github.com/QwenAudio/CosyVoice/blob/06becc8476ae40d1cb9afe8143e7311e650a301c/requirements.txt),
[Torch official version channels](https://pytorch.org/get-started/previous-versions/).

## Practical environment choices

For a Chatterbox V2 attempt, create a **new** Python 3.12 environment. The
following are package-provisioning commands, not commands run by the benchmark:

```bash
python3.12 -m venv /opt/emergmesh-r02-envs/chatterbox-v2
/opt/emergmesh-r02-envs/chatterbox-v2/bin/python -m pip install \
  torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu118
/opt/emergmesh-r02-envs/chatterbox-v2/bin/python -m pip install \
  numpy==1.26.4 scipy==1.13.1 chatterbox-tts==0.1.7
/opt/emergmesh-r02-envs/chatterbox-v2/bin/python -m pip check
/opt/emergmesh-r02-envs/chatterbox-v2/bin/python -m pip freeze --all \
  > /opt/emergmesh-r02-envs/chatterbox-v2/resolved-packages.txt
```

These are top-level candidate pins, not a fully hashed transitive lock. Preserve
the resolver report/freeze and actual loaded versions with the attempt. Do not
install Chatterbox's conflicting Torch/Transformers pins into the old S2ST env.

### Staged Chatterbox bootstrap for VM105

For the actual VM attempt, prefer the staged, fully selected wheel lock:
`deploy/bootstrap_chatterbox_v2.py`, `deploy/chatterbox-v2-lock.json` and
`deploy/chatterbox-v2-lazy-chinese.patch`. Run from the repository root:

```bash
/opt/emergmesh-speech/r02/venv/bin/python -m labs.voice_translation.deploy.bootstrap_chatterbox_v2 plan
/opt/emergmesh-speech/r02/venv/bin/python -m labs.voice_translation.deploy.bootstrap_chatterbox_v2 all --max-seconds 3600
```

`plan` is read-only. `all` creates only
`/opt/emergmesh-speech/r02/envs/chatterbox-v2`, installs 123 exact hashed wheels
with `--no-cache-dir --no-index --no-deps --require-hashes`, runs `pip check`,
applies the checked source patch and downloads only eight selected model/license
files. Separate `env`, `models` and `verify` commands support diagnosis/resume.
It neither imports Torch/the model nor starts GPU computation or changes
services. It refuses to modify an existing environment without its matching
ownership receipt. Complete provenance and child logs remain in
`/opt/emergmesh-speech/r02/.bootstrap/chatterbox-v2/`.

The lock was produced by a Python 3.12 Linux pip dry run, then every package
artifact was matched to its primary release metadata. SHA256 is required for
every wheel. Total compressed package download is 3,119,278,447 bytes; selected
model/license assets are 3,208,962,896 bytes. The 12-GiB free-space threshold
before environment installation is a conservative staging policy, not a
measured installed size. No source builds or implicit dependency resolution
occur on the target. Native CUDA execution, model loading and synthesis remain
separate gates after provisioning succeeds.

Two checked compatibility decisions distinguish this profile:

- `resemble-perth==1.0.1` imports `pkg_resources`; the fresh resolver chose a
  setuptools release that removed it. The lock instead uses
  `setuptools==75.8.2`, whose verified wheel includes it. The complete Linux
  Python 3.12 dependency closure was rechecked after this pin.
- Chatterbox 0.1.7 constructs its Chinese segmenter even for Russian/English.
  The segmenter's default constructor downloads a separate model outside the
  Hugging Face offline controls. The reviewed patch defers this unrelated
  construction until Chinese is explicitly requested. It changes no model
  weights or RU/EN text normalization. The source before/after hashes and the
  literal patch are retained in the lock and installation receipt. Benchmark
  this as **`chatterbox-v2-r02-ru-en-lazy-chinese`**, not pristine upstream.
  Our backend advertises RU/EN only; Chinese is not qualified or offered.

After the operator has selected the resource condition and freed the chosen
card if appropriate, the subsequent benchmark is an explicit separate command:

```bash
CUDA_VISIBLE_DEVICES=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
  /opt/emergmesh-speech/r02/envs/chatterbox-v2/bin/python \
  -m labs.voice_translation.tts_benchmark \
  --config /opt/emergmesh-speech/r02/.bootstrap/chatterbox-v2/tts-config.json \
  --texts labs/voice_translation/corpus/tts_fixed/manifest.json \
  --out /opt/emergmesh-speech/r02/results/chatterbox-v2-ru-en-attempt-01 \
  --warmup 0 --repetitions 1
```

This example maps physical GPU1 to runtime `cuda:0`. Verify that mapping and
contention for the actual attempt. The generated config contains no external
voice prompt: it uses the upstream packaged `conds.pt`. It cannot approve a
human's identity from an audio-dataset license.

For CosyVoice3, start from the pinned repository and its pinned submodules. Its
plain PyTorch path needs `CosyVoice3(..., load_trt=False, load_vllm=False,
fp16=False)` for this initial Pascal candidate. `load_jit` is not a CV3 argument.
Use the official Torch 2.3.1/Torchaudio 2.3.1 CUDA 12.1 channel. **ORT's build
matters:** ORT GPU 1.18.0 CUDA 12 uses cuDNN 8, whereas its PyPI 1.18.x builds
are CUDA 11.8. The pinned upstream requirements name Microsoft's CUDA 12
package feed. ORT 1.18.1 CUDA 12 changes to cuDNN 9, so it is not an invisible
substitution. See the [official ORT compatibility table](https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html).

Do not install upstream TensorRT/vLLM acceleration as a Pascal solution. The
initial adapter disables both. The selected inference dependency graph is now
recorded in `deploy/cosyvoice3-lock.json`; it is not the upstream training/demo
requirements bundle. Preserve a failed dependency/import/load attempt as such.
Avoid replacing a known working runtime with current unconstrained CUDA/cuDNN
packages; see `MODEL_RESEARCH.md` for the Pascal compatibility boundary.

Before a model attempt, record `torch.__version__`, `torch.version.cuda`,
`torch.backends.cudnn.version()`, `torch.cuda.get_arch_list()`, device capability
and available memory. Import success alone is not model qualification.
Run the TTS process with one explicitly selected GPU visible and runtime device
index 0. CosyVoice's ONNX frontend otherwise defaults to GPU0 independently of
a PyTorch `cuda:1` context.

### Staged CosyVoice3 bootstrap for VM105

The executable `deploy/bootstrap_cosyvoice3.py` creates only the isolated
`/opt/emergmesh-speech/r02/envs/cosyvoice3` environment and its owned source,
cache and model directories beneath the same R02 prefix. It makes no service
changes, constructs no model and never starts GPU inference. Run from the
repository root:

```bash
/opt/emergmesh-speech/r02/venv/bin/python -m labs.voice_translation.deploy.bootstrap_cosyvoice3 plan
/opt/emergmesh-speech/r02/venv/bin/python -m labs.voice_translation.deploy.bootstrap_cosyvoice3 all --max-seconds 3600
```

The lock contains **120 exact package artifacts**, totaling **3,302,180,479
compressed bytes**, and **15 selected model/card/config files**, totaling
**5,427,041,134 bytes**. Two source archives add 2,159,582 bytes. These totals
describe downloads; they are neither installed disk usage nor VRAM. A 12 GiB
free-space policy protects environment staging; model downloads additionally
reserve 1 GiB. CPU import errors stop `all` before the large model download.
Separate `sources`, `env`, `import`, `models-core`, `models` and `verify`
commands support diagnosis and verified resumable downloads.

The reviewed sources are the Apache-2.0 CosyVoice revision
`06becc8476ae40d1cb9afe8143e7311e650a301c` and its MIT Matcha-TTS submodule
`dd9105b34bf2be2230f4aa1e4769fb586a3c824e`. Hash-checked ZIPs are extracted with
bounded member sizes, traversal/symlink rejection, preserved license files,
and a per-file ownership inventory. A plain `.pth` file exposes those two
source directories only inside the candidate environment. No upstream source
patch is applied in this profile.

The dependency resolution is a completed Linux Python 3.12 pip **dry run**,
followed by primary artifact hash/size checks and dependency-closure validation.
Native target import and inference remain distinct checks. Four distributions
require source builds: the three pure Python packages
`openai-whisper==20231117`, `antlr4-python3-runtime==4.9.3`, `wget==3.2`, and
the C++ extension `pyworld==0.3.4`. The stock YAML imports its training
processor even during inference, so it also requires `pyarrow==18.1.0` and
PyWorld. Its training discriminator is constructed on CPU during full YAML
loading; this contributes to load-time RAM. These nodes and source are
preserved in the initial stock attempt.

The bootstrap checks for existing `gcc`, `g++` and `Python.h` before package
downloads, and stops explicitly if the build prerequisites are absent. It
does not install system packages. It first installs hash-pinned
`setuptools==75.8.2`, `wheel==0.45.1`, `numpy==1.26.4`, `Cython==3.0.12`, then uses
`--no-cache-dir --no-index --no-deps --require-hashes --no-build-isolation` for
the complete lock. This avoids the observed metadata failure where a fresh
isolated build chose setuptools without Whisper's required `pkg_resources`.
The setup source itself is pinned; there are no unbounded build-dependency
downloads. Package install reports and `pip check` output remain in
`.bootstrap/cosyvoice3/`.

A local isolated CPython 3.12.16 build of the exact PyWorld 0.3.4 source
succeeded with the pinned NumPy/Cython/setuptools seeds and the available
GCC/G++ toolchain. This verifies that source/build combination on the review
host, not on VM105. The generated local wheel is not deployed: VM105 builds
from the pinned sdist against its own Python headers and system C++ runtime.

The CUDA packages are Torch/Torchaudio **2.3.1+cu121**, cuDNN **8.9.2.26**, and
the specific Microsoft ORT **1.18.0 CUDA12/cuDNN8** artifact. `protobuf==4.25.0`
follows upstream's pin; `nvidia-nvjitlink-cu12==12.1.105` matches this CUDA
family. The lock fixes every package artifact URL and SHA rather than assuming
that two equal ORT version strings imply equal CUDA dependencies. Optional
TensorRT, vLLM, DeepSpeed, RPC and demo tools are omitted; training packages
required by the stock YAML's eager imports are retained.

The import check hides all GPUs, clears inherited `onnx_path`/`LOCAL_RANK`
and Python/library injection paths, uses isolated caches and offline flags,
and blocks Python socket connection calls. It imports the actual model
classes without constructing them. `cpu-import.log` reports the signatures,
compiled Torch CUDA version and advertised ORT providers. Provider availability
at import is not proof that its CUDA kernels can execute on Pascal.

`models-core` fetches only `llm.pt`, `flow.pt`, `hift.pt` (3,436,988,289 bytes)
and inventories their ZIP storage entries without unpickling or importing
Torch. This is a structural preflight and **cannot synthesize audio**. The
stock constructor also needs the local BlankEN weights, tokenizer, speech
tokenizer ONNX and other selected assets. It places the speech tokenizer on
the same visible GPU as Torch; the roughly 969 MB serialized tokenizer plus
the three core checkpoints make 4 GiB FP32 loading a serious memory risk.
Serialized size does not establish a measured peak or prove an OOM. A stock
load failure should be preserved as such; any later CPU-offload/quantization
variant requires its own named source/profile and repeatable measurements.

### Fixed synthetic prompt and separate Cosy inference

`deploy/make_synthetic_prompt.py` accepts **no source recording**. It verifies
the provisioned EN LJ Speech high model, sidecar and card against the runtime
lock, synthesizes the three fixed CC0 English control sentences on CPU, and
records the actual output hash, timing, package versions and license chain.
It requires the operator's reference to the existing authorization for this
fixed synthetic test voice. The approval explicitly makes no claim of human
speaker consent and authorizes no incoming-speaker identity transfer.

```bash
/opt/emergmesh-speech/r02/venv/bin/python -m labs.voice_translation.deploy.make_synthetic_prompt \
  --operator-ref 'existing authorization reference for the fixed synthetic test voice' \
  --out /opt/emergmesh-speech/r02/prompts/cosyvoice3-stock-en-01
```

Replace the example reference with the actual session/operation reference.
The output directory must be new. Only a successful complete WAV of 3–15 s
receives `provenance.json`, a hash-bound `approval.json`, and
`cosyvoice3-tts-config.json`. FLEURS recordings cannot be supplied to this
command; their dataset license is not speaker-identity permission.

Once the environment, model hashes and approved prompt are ready, and the
operator has assigned a physical GPU resource window, the existing benchmark
can make the actual bounded attempt:

```bash
CUDA_VISIBLE_DEVICES=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 MODELSCOPE_OFFLINE=1 \
  /opt/emergmesh-speech/r02/envs/cosyvoice3/bin/python \
  -m labs.voice_translation.tts_benchmark \
  --config /opt/emergmesh-speech/r02/prompts/cosyvoice3-stock-en-01/cosyvoice3-tts-config.json \
  --texts labs/voice_translation/corpus/tts_fixed/manifest.json \
  --out /opt/emergmesh-speech/r02/results/cosyvoice3-fp32-ru-en-attempt-01 \
  --warmup 0 --repetitions 1
```

Run this in the same externally bounded supervisor used for the other model
attempts; use a fixed wall-clock/RAM budget and preserve exit status even if
the supervisor kills the process before JSONL can be finalized. Clear
`onnx_path`, `LOCAL_RANK`, inherited Python/old-CUDA paths and keep caches under
the isolated R02 directory. Do not execute it alongside an unmeasured model
load on that GPU. GPU1 in this example becomes runtime index0. This is TTS
stage timing with native streamed chunks, not microphone-to-speaker latency.
Ukrainian is explicitly ineligible for this Cosy profile. Warm results are
useful only if the stock model loads and completes the first real synthesis.

## Provisioned assets and voices

Piper needs the chosen `.onnx` and its `.onnx.json` sidecar. Engine license is
GPL-3.0; each voice's own model/data license must be retained separately.
Current checked voice repository revision is
`890beba2eedb4aa016bdea94cd4f8b0b47dfd359` (repository metadata MIT). Prefer the
explicitly documented data licenses for this baseline:

- [RU Denis medium](https://huggingface.co/rhasspy/piper-voices/blob/890beba2eedb4aa016bdea94cd4f8b0b47dfd359/ru/ru_RU/denis/medium/MODEL_CARD): CC0 data, CC0 base voice, requires Piper >=1.5.
- [UK ukrainian_tts medium](https://huggingface.co/rhasspy/piper-voices/blob/890beba2eedb4aa016bdea94cd4f8b0b47dfd359/uk/uk_UA/ukrainian_tts/medium/MODEL_CARD): CC0 data, three packaged speakers, 22.05 kHz.
- [EN LJ Speech high](https://huggingface.co/rhasspy/piper-voices/blob/890beba2eedb4aa016bdea94cd4f8b0b47dfd359/en/en_US/ljspeech/high/MODEL_CARD): public-domain data, trained from scratch, sidecar confirms 22.05 kHz.

Do not treat repository MIT metadata as a substitute for these cards: current
RU Irina says its dataset license is unknown; RU Ruslan and EN Ryan list
CC BY-NC-SA 4.0; EN Lessac points to a separate named research-license
acceptance process. Those are not the selected unrestricted-data baseline.

Chatterbox's code/weights are MIT; complete V2 assets include `ve.pt`,
`t3_mtl23ls_v2.safetensors`, `s3gen.pt`, tokenizer JSON and `conds.pt` for the
packaged default voice. Preserve any tokenizer auxiliary assets too. The
tokenizer can try a Hugging Face lookup even from `from_local`, so runtime
offline flags must be set before imports. Missing assets are failures to fix
through explicit provisioning, not a reason to bypass offline mode.

CosyVoice3 code and the selected Fun-CosyVoice3 weights are Apache-2.0; preserve
their individual cards/licenses. The local checkpoint needs `cosyvoice3.yaml`,
LLM/flow/HiFT weights, ONNX tokenizer assets and local Qwen tokenizer assets.
The current `inference_instruct2` frontend takes the approved WAV path and
loads its own rate-specific copies. It does not take our preloaded Tensor.

No FLEURS recording is approved as a voice prompt. The text corpus's CC0 proof
also grants no voice-identity permission. A configured `voice_path` requires
`voice_sha256`, `permission_ref`, `voice_approval_file` and
`voice_approval_sha256`. That separate, genuine operator approval JSON must
contain matching `audio_sha256` and `permission_ref`, explicit
`voice_identity_allowed: true`, and a basis of `speaker_permission`,
`licensed_stock_voice` or `operator_owned_synthetic`. The helper never creates
that approval. A synthetic Piper prompt is possible only after its voice/output
license and operator approval have been documented. Chatterbox may use its
packaged `conds.pt` without an external prompt.

## Bounded VM105 load attempts after the baseline

The following inventory comes from Hugging Face's primary model API with
`blobs=true` on 2026-12-18. These are repository file sizes, **not measured RAM
or VRAM requirements**. No weights were downloaded to produce the inventory.

| Candidate | Pinned weights revision | Selected runtime assets | Download size |
|---|---|---|---|
| Chatterbox Multilingual V2 | `5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18` | `t3_mtl23ls_v2.safetensors`, `s3gen.pt`, `ve.pt`, `conds.pt`, `grapheme_mtl_merged_expanded_v1.json`, `Cangjie5_TC.json`, README | 3,208,961,829 bytes, about 2.99 GiB; auxiliary lookup must still be resolved for offline loading. |
| Fun-CosyVoice3 0.5B | `29e01c4e8d000f4bcd70751be16fa94bf3d85a18` | `llm.pt`, `flow.pt`, `hift.pt`, `speech_tokenizer_v3.onnx`, `campplus.onnx`, complete `CosyVoice-BlankEN/`, `cosyvoice3.yaml`, small configs/README | 5,427,041,134 bytes, about 5.05 GiB. |

Primary inventories:
[Chatterbox pinned API](https://huggingface.co/api/models/ResembleAI/chatterbox/revision/5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18?blobs=true),
[CosyVoice3 pinned API](https://huggingface.co/api/models/FunAudioLLM/Fun-CosyVoice3-0.5B-2512/revision/29e01c4e8d000f4bcd70751be16fa94bf3d85a18?blobs=true).
The complete current repositories are approximately 13.87 GB and 9.75 GB
respectively because they include alternative revisions/formats. A full
unfiltered snapshot wastes disk space for these attempts. The selected Cosy
constructor loads `llm.pt`; `llm.rl.pt`, batch tokenizer and the TensorRT flow
ONNX export are not needed by this plain PyTorch configuration. Do not silently
rename an alternative checkpoint over `llm.pt` and preserve the original hashes.

Use this sequence for each actual attempt:

1. Finish and retain the legacy baseline before changing GPU contention.
   Record current per-device memory, processes, free VM RAM and disk space.
   Complete only one model/environment at a time; the ten-GiB VM also needs
   space for temporary CPU checkpoint tensors during loading.
2. Resolve and record packages in its isolated environment. Verify the selected
   Torch CUDA build and cuDNN version, then run a small CUDA operation and
   synchronize it on the explicitly selected card. `get_arch_list()` and
   import success alone do not prove working Pascal execution. If this fails,
   retain that environment failure and do not call it a model OOM.
3. Explicitly provision only pinned local assets, retaining returned LFS SHA256
   values and hashing all files. Preserve the package resolver report and local
   model inventory. Allow disk space for both environment installation and
   download staging; do not estimate available space from the model label.
4. Perform one load under the intended resource condition. The observed legacy
   occupancy leaves roughly half of each card available, so a failed load in
   that condition only establishes a coexistence failure. For a useful idle
   four-GiB test, pause the existing worker on the chosen card through the
   operator's deployment workflow after its baseline is saved. Record that
   action and restore it afterwards. Do not stop or alter services inside the
   benchmark helper.
5. Launch one candidate process with `CUDA_VISIBLE_DEVICES` selecting that card
   and adapter `device_index: 0`. Run the fixed text manifest with `--warmup 0
   --repetitions 1`, recording load, first-call and resident results. Use the
   packaged Chatterbox default voice; run Cosy synthesis only with the separately
   approved prompt described above. An absent approved prompt is a blocked
   synthesis attempt, not a successful voice test.
6. Preserve an OOM/import/asset error and native logs without an automatic
   retry loop. Free the process before the next candidate. If the OS kills the
   process, preserve the supervisor exit status and memory evidence; do not
   manufacture a terminal benchmark record.

This sequencing deliberately produces evidence about one model on one real
card. The size of Cosy's LLM, flow and tokenizer checkpoints makes its default
FP32 path a high memory risk on four GiB; file sizes alone cannot establish the
actual peak or prove it will fail. Chatterbox is also a tight fit once working
buffers are included. Reduced precision or offload would be a separately named
configuration with fresh quality and latency measurements. Neither candidate
currently qualifies Ukrainian speech, and Chatterbox's waveform remains a
completed-utterance output even if the transport subsequently slices it.

## Run and interpret the TTS comparison

`tts_benchmark.py` accepts a flat local adapter config, or the existing
`emergmesh.voice.tts.v2` service config with `--voice ru|uk|en`. For example:

```bash
python -m labs.voice_translation.tts_benchmark \
  --config /absolute/local/tts-config.json --voice ru \
  --texts labs/voice_translation/corpus/tts_fixed/manifest.json \
  --out /absolute/new-results-directory --warmup 0 --repetitions 1
```

Use the same immutable text manifest for every candidate. A loaded RU/EN
backend skips UK with an explicit reason; it never manufactures UK support.
Piper eligibility is checked against the local voice sidecar's language code,
so changing a config label cannot turn an English voice into a Ukrainian one.
The first attempt can use zero warmups and one repetition; increase repetitions
only after load and output have actually succeeded. One model per process
avoids mixing incompatible TTS environments.

Outputs are `measurements.jsonl` and native-rate PCM16 WAVs. The JSONL records
local weight/config hashes, load time, first native chunk, total synthesis,
output-based RTF, actual streaming category and sampled per-GPU memory peaks.
Cold-first and warmup artifacts are separate. Weight hashing happens before
model loading and warms the filesystem cache; the load measurement is not a
cold-disk measurement. Chatterbox's first chunk is its
completed utterance, not native audio streaming. WAV file I/O occurs after the
synthesis timer. No transport/playback/E2E result is inferred.

Exceptions and reported OOMs are recorded; partial output is named
`.partial.wav`, marked incomplete and excluded from successful RTF results.
An OS kill or indefinitely blocked native call cannot be converted into a
successful measurement: absent terminal `run_end` means an incomplete run.
Retain an external supervisor's exit status/OOM evidence in that case. GPU peaks
are **observed samples including other processes**, not exact process allocator
peaks; missing data stays unknown and two cards' memory is never added together.
