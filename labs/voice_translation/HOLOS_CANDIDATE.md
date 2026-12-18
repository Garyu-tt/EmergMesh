# HolosTTS0.4: Ukrainian reference-voice experiment

Status: prepared and locally checked; **no Holos model/GPU inference was performed
by this preparation**. The first run uses the operator's separately approved
reference, the same three CC0 Ukrainian texts as other TTS candidates, and actual
native audio chunks. This candidate is not registered in the production worker.

## Sources, licenses and selected bytes

- Code: <https://github.com/patriotyk/HolosTTS>, MIT, publishing source revision
  `06d4a50610f781a217f38c465d8e0f96ddda6537` (`v0.4`). The
  [PyPI publishing provenance](https://pypi.org/integrity/holos-tts/0.4/holos_tts-0.4-py3-none-any.whl/provenance)
  identifies this revision and the downloaded wheel hash.
- Weights/card: <https://huggingface.co/patriotyk/HolosTTS>, MIT, revision
  `5d40fbaa99e55ebd3359a161bc86728ffdbd5c5f`.
- Phonetic transcription: <https://github.com/patriotyk/ipa-uk>, MIT, revision
  `3faf05ec50fd4880965b6c76f8e479a4f82117f5`.
- The model card warns that its preset voices were collected without their
  speakers' consent. R02 selects **no preset asset or preset speaker**. A local
  empty dictionary satisfies the stock constructor; each synthesis receives
  only the explicit approved reference's256-value voice tensor.

| Selected file | Bytes | SHA256 |
|---|---:|---|
| holos.pt |542470875|ecb427ea9dce0ec5d3587e36016cfd25f447581eb1eb9579d35d28cef5d7dda6|
| voice_encoder.pt |192376731|81d6134dbfe105131d908333f5132a01c471e80d9070f5f381745eabdd48fe74|
| holos_tts-0.4-py3-none-any.whl |25448|d819be27c38f40c9e18cd7abcc957eb5f13f3f47d30db88bcb8ba8c41edff309|

Anonymous HEAD succeeded for both pinned weight files. The selected weights,
README and license total734865205bytes. All27 package wheels total117185352bytes;
the importable overlay expands to approximately381MB. The bootstrap requires
2GiB free disk. Disk sizes are not estimates of GPU resident memory. Each
GTX1050Ti has its own4096MiB; neither the loader nor this estimate pools memory.

The immutable URLs, complete package versions, hashes, sizes and license/card
files are in `deploy/holos-torch-lock.json`.

## Runtime isolation and compatibility

The actual read-only VM105 preflight reported Python3.12.3,
Torch2.7.1+cu118, Torchaudio2.7.1+cu118, Transformers4.53.3 and Hub0.36.2 in
`/opt/emergmesh-s2st/venv`. SciPy and librosa were absent. This bootstrap borrows
that interpreter and those four packages **without executing pip in it or
changing any old file**.

The new import overlay is `/opt/emergmesh-speech/r02/envs/holos-torch/site`.
It pins NumPy2.2.6, SciPy1.15.3, librosa0.11.0, Numba0.61.2,
llvmlite0.44.0, scikit-learn1.6.1 and SoundFile0.13.1 (bundled libsndfile),
plus their exact wheel dependencies. This process deliberately shadows the
base NumPy2.5.5/SoundFile0.14.0; it does not replace them in the old environment.

Wheel extraction rejects path escapes, symlinks, executable `.pth` startup files
and unreviewed wheel data schemes. It omits only Numba's optional CLI script;
all importable package files and license metadata remain intact. Existing
different files are refused. Verification rechecks installed file bytes against
the hashed wheels. An isolated `-I -B` child prepends only this owned overlay and
the deployed repository, verifies package requirements/versions/imports, and
executes a bounded CPU resampling example. Cache paths belong to R02. Provisioning
hides CUDA and never loads Holos weights or changes service state.

The exact scientific overlay was unpacked and imported in the local workspace
under Python3.12.16; NumPy/SciPy/librosa/Numba/llvmlite/SoundFile/scikit-learn/soxr
imports passed and a4800-frame48kHz signal resampled to2400frames24kHz. This
checks those binaries and their dependency combination on the review host. It
does not validate the borrowed VM Torch or GPU kernels; the bootstrap repeats
the full actual VM preflight before running inference.

## First benchmark and interpretation

`holos_benchmark.py` temporarily registers the adapter only inside its own
process and reuses `tts_benchmark.py` for licensed text hashes, model inventory,
explicit voice permission, real WAV artifacts, first native chunk, total time,
RTF and independent per-GPU `nvidia-smi` observations. Registry changes are
restored when it returns. Importing it does not import Torch or load models.

The fixed frontend is `corpus/tts_fixed/holos_frontend.json`, SHA256
`dc1b3ae7b37ce39b4d402eba0fd09dca8f8b73f416db43c644805a32f151cddc`.
It retains the original three CC0 texts, adds explicit Ukrainian stress marks,
and records the exact pinned IPA output. The dictionary stress positions were
checked against the upstream stress.trie at revision
`d5b37ea0abe9711930d9c3b0b13edec5a0675512`; ambiguous forms were explicitly
selected for these sentences. There has been no independent native-listener
review of those selections. Any other input text fails explicitly.

The model consumes a complete phoneme fragment, predicts duration/F0/energy for
that fragment, then decodes real overlapping windows. With `chunk_frames:20`,
each normal yielded chunk represents approximately0.5s of native24kHz audio.
It does not accept additional text while decoding the same fragment. The
benchmark includes reference encoding on every synthesis call; a live enrollment
cache could differ but is not assumed. Frontend timing is a fixed fixture lookup,
not an arbitrary-text Stanza measurement. Additional diagnostics record the
reference-encoding time, fixed phoneme hash, seed, FP32 precision, output peak
and the number of samples clipped during PCM16 conversion. No loudness
normalization or dynamics compression is applied.

The approved reference must be mono,2–12s, at16/22.05/24/44.1/48kHz. A clean
subclip requires matching audio/approval hashes; a dataset license alone is
insufficient. Reference identity is conditioned; similarity, emotion, whisper,
laughter and cross-language naturalness still require listening/measurement.
`identity_quality_validated` and `source_prosody_transfer_validated` remain false.
This trial has no end-to-end playback result and no worker/live-profile route.

## Commands for the authorized hardware operator

Run from the actual deployed repository directory. The first command is read-only:

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos plan
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos all --max-seconds 1800
```

`all` has no GPU/model-load action. It downloads only pinned public assets and
prepares/verifies the owned overlay. It never authenticates to HF or selects
other speakers. Run a benchmark only in the hardware slot scheduled by the root
operator, with the existing bounded process supervisor and its service-restore
procedure.

Create a separate private configuration using the already approved prompt and
approval file from the operator identity experiment. Required fields:

```json
{
  "backend": "holos",
  "model_path": "/opt/emergmesh-speech/r02/models/holos-torch",
  "device": "cuda:1",
  "threads": 2,
  "chunk_frames": 20,
  "seed": 20261218,
  "voice_path": "/absolute/private/approved-mono-prompt.wav",
  "voice_sha256": "EXACT_SHA256_OF_THIS_PROMPT",
  "voice_approval_file": "/absolute/private/matching-approval.json",
  "voice_approval_sha256": "EXACT_SHA256_OF_THIS_APPROVAL",
  "permission_ref": "MATCHING_EXISTING_OPERATOR_PERMISSION_REF"
}
```

These capitalized placeholders are deliberately invalid. No permission is
created by copying this example. If the supervisor exposes only physicalGPU1
through `CUDA_VISIBLE_DEVICES=1`, configure logical`cuda:0` instead. Do not select
both devices or infer that one card's spare memory can serve the other.

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos benchmark --max-seconds 600 -- --config /absolute/private/holos-operator.json --texts /absolute/deployed/repo/labs/voice_translation/corpus/tts_fixed/manifest.json --out /opt/emergmesh-speech/r02/results/holos_operator_FIRST_NEW_RUN --warmup 1 --repetitions 2
```

The output directory must be new. A model-load/OOM/runtime failure remains a
failure record. The local tests cover fixed-text integrity, explicit permission
requirement, restored registration, native chunk exhaustion and actual PCM WAV
duration, clipping accounting, locked source selection and safe wheel extraction.
They use synthetic model stubs and make no claim of neural performance.

## Next stage after an actual fit/quality result

The official general-text recipe calls `Stressifier()` from the pinned
ukrainian-word-stress fork. Its constructor initializes Stanza UK with
`REUSE_RESOURCES` and calls ukrainian-accentor for unresolved words. Those assets
must be separately pinned and provisioned; simply invoking it would permit
additional downloads. The fixed benchmark does not install or invoke it.

The follow-up frontend must run on CPU with explicit local resource paths and
`DownloadMethod.NONE`, provision tokenization/multiword/POS/pretrain assets plus
the small accentor module/checkpoint, and fail closed if any asset is missing.
Its accuracy and timing must then be measured on arbitrary MT output, numerals,
abbreviations and ambiguous stresses before adding a live Holos route. Streaming
profile leases/revocation must be integrated and tested separately; this benchmark
does not relax the existing live consent policy.
