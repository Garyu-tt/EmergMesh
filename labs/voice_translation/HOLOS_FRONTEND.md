# Holos: offline Ukrainian text frontend

Status: implementation prepared and locally tested. **The complete Stanza and
accentor models have not been loaded or timed by this preparation.** Their first
real CPU run and the subsequent Holos GPU run are separate explicit commands.
The earlier fixed three-text Holos experiment remains available unchanged.

The new candidate accepts Ukrainian lexical sentences beyond that fixture. It
adds stress marks, converts the result to IPA, checks the actual Holos symbol
vocabulary and invokes the reviewed native audio generator. This is a benchmark
adapter with an approved fixed voice reference; it is not registered in the live
worker and does not implement a runtime voice-profile lease.

## Files and pinned resources

Stage these new files together in the existing repository:

- `deploy/bootstrap_holos_frontend.py`
- `deploy/holos-frontend-lock.json`
- `holos_frontend.py`
- `holos_text_benchmark.py`
- `tests/test_holos_frontend.py`
- `tests/test_holos_text_benchmark.py`
- `HOLOS_FRONTEND.md`

They reuse the already reviewed `deploy/bootstrap_holos.py`,
`deploy/holos-torch-lock.json`, `deploy/fetch_runtime_models.py`,
`holos_benchmark.py`, `tts_benchmark.py`, `benchmark.py` and their existing local
dependencies. They do not change those files or the live backend registry.

The base Holos lock must have SHA256
`541cffa009dfac0a651959ee7c6d0016db3ced839ea5f8a5326a18d38bc9a72b`.
The new lock records each exact URL, size, SHA256 and destination. Model and code
license declarations are separate fields; the accentor repository has an MIT
license but no separate weight-card license was found.

| Component | Exact pin | Role and declared license |
|---|---|---|
| Stanza code | 1.10.1 | CPU tokenization, multiword tokens and POS; Apache-2.0 |
| Stanza resource map | 1.10.0, git `f402f269cbea36b6ab7180939408830259219bda` | Exact processor dependencies |
| Stanza Ukrainian weights | `ca515bd4943d75c6c94d2e93e04b142cb092669d` | Official model metadata declares Apache-2.0 |
| ukrainian-word-stress | `d5b37ea0abe9711930d9c3b0b13edec5a0675512` | Dictionary and POS selection; repository MIT |
| ukrainian-accentor | `3dff5ecd2ac91e879086c0e2a7f1ce079603c9f1` | Packaged CPU fallback; repository MIT |
| ipa-uk | `3faf05ec50fd4880965b6c76f8e479a4f82117f5` | Stressed text to IPA; MIT, provided by the base Holos overlay |

Stanza 1.10.1 uses resources 1.10.0. The immutable Ukrainian revision is selected
because current repository `main` has different tokenizer filenames. The
bootstrap verifies the exact dependency graph rather than substituting those
newer files. Primary sources:
[Stanza 1.10.1](https://github.com/stanfordnlp/stanza/tree/v1.10.1),
[resource map](https://github.com/stanfordnlp/stanza-resources/blob/f402f269cbea36b6ab7180939408830259219bda/resources_1.10.0.json),
[Ukrainian weights and card](https://huggingface.co/stanfordnlp/stanza-uk/tree/ca515bd4943d75c6c94d2e93e04b142cb092669d),
[stress source](https://github.com/patriotyk/ukrainian-word-stress/tree/d5b37ea0abe9711930d9c3b0b13edec5a0675512),
[accentor source](https://github.com/egorsmkv/ukrainian-accentor/tree/3dff5ecd2ac91e879086c0e2a7f1ce079603c9f1).

| Profile | Stanza model bytes | Total additional download bytes |
|---|---:|---:|
| `official_default` | 187,754,022 | 207,126,496 |
| `cpu_fast_candidate` | 131,166,376 | 150,538,850 |

Both use tokenizer `iu`, MWT `iu` and pretrain `conll17`. The default selects POS
`iu_charlm` and both `conll17` character models. The explicit fast candidate
selects `iu_nocharlm`; its speed and accuracy have not been measured. Start with
the default profile. Only the chosen profile's weights are downloaded.

The additional seven wheels are Stanza 1.10.1, emoji 2.14.1, marisa-trie 1.3.0,
protobuf 5.29.4, six 1.17.0, networkx 3.4.2 and tqdm 4.67.1. Together they are
5,100,324 bytes. The stress dictionary is 12,584,944 bytes; the accentor archive
is 1,239,286 bytes. Its training dictionary is not selected. The bootstrap
requires at least 512 MiB free disk; downloaded sizes do not establish peak RAM.

## Isolation and offline construction

Provisioning writes only the owned R02 frontend overlay, resource and cache
paths. It never runs pip, modifies the old environment, starts a service or
loads a GPU model. Wheels are unpacked by the existing checked Holos helper and
verified against their archives. Each selected source, model and card is hashed
before neural imports. A missing resource is an explicit failure.

The child uses `/opt/emergmesh-s2st/venv/bin/python -I -B` with these import paths
prepended in order:

1. `/opt/emergmesh-speech/r02/envs/holos-text-frontend/site`
2. `/opt/emergmesh-speech/r02/envs/holos-torch/site`
3. The deployed existing repository.

The old Python 3.12 / Torch 2.7.1+cu118 runtime is borrowed read-only. The checked
base Holos scientific overlay supplies NumPy 2.2.6 and its scientific dependencies.
The import preflight verifies combined versions and declared requirements in
the actual interpreter. It hides CUDA and imports packages without constructing
Stanza, accentor or Holos models. Profile choice is recorded and the TTS config
must match the bootstrap's selected profile.

The runtime deliberately does not import the upstream stress package or invoke
its `Stressifier()` constructor: their top-level loading and
`REUSE_RESOURCES` path would permit implicit model initialization. Instead it
AST-selects only four checked pure definitions from the pinned source
(`StressSymbol`, `OnAmbiguity`, `find_accent_positions`,
`_parse_dictionary_value`) and uses the checked tags table. Original installed
files are unchanged. Ambiguous dictionary results use the explicit fallback.

The fallback is deserialized from the pinned upstream Torch package with
`PackageImporter.load_pickle(..., map_location='cpu')`; its CPU path and every
model parameter/buffer are verified. This is reviewed serialized upstream code,
not an arbitrary uploaded checkpoint. Stanza is constructed with explicit
processors, `device='cpu'`, `use_gpu=False`, the exact resource map and
`DownloadMethod.NONE`. Processor/device inventories and source hashes are
recorded. The implementation uses no model-download or runtime-install API.

## Real text boundary

The declared language must be `uk`. Russian and English are rejected explicitly;
this frontend has no language identification and cannot prove that text using
only shared Cyrillic characters is actually Ukrainian. It does not claim surzhyk
or code-switch support.

The input is bounded to 512 characters / 4,096 UTF-8 bytes, 64 characters per
word and 160 NLP tokens. It permits Ukrainian letters, apostrophes, explicit
combining acute accents and documented sentence punctuation. It canonicalizes
NFC, typographic apostrophes/quotes/dashes/ellipsis and whitespace, recording
the changes. Digits, Latin fragments, Russian-only letters, unsupported symbols
and controls are rejected before NLP. Numeric verbalization and abbreviation
expansion are not implemented. Detected abbreviations are rejected.

Token offsets and lexical coverage are checked; a model cannot silently omit a
word. Stress processing must preserve wording. Stress marks must follow a vowel,
and each polysyllabic word must receive a stress. These checks do not prove the
linguistic correctness of the selected stress. Unknown Holos IPA characters are
reported by Unicode codepoint and rejected before synthesis instead of being
silently dropped. Errors and default diagnostics contain hashes/counts, not raw
private sentences. The frontend-only CLI includes source/stressed text and IPA
only with `--include-text`.

This boundary is deliberately visible for arbitrary MT output: a fragment with
digits or a mixed script currently fails and needs an explicit next-stage
verbalizer or routing decision. It must not be presented as complete arbitrary
Unicode support.

## Operator commands

Run from the actual deployed source directory
`/opt/emergmesh-speech/r02/src`. The base Holos overlay must already be prepared.

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_frontend plan
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_frontend all --profile official_default --max-seconds 1200
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_frontend verify --profile official_default
```

The next command explicitly loads the CPU text models once and processes the
existing licensed nine-text corpus. RU/EN records must be `expected_rejection`;
the three Ukrainian records must succeed. It generates no audio. Use a new
output directory on every invocation.

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_frontend smoke --profile official_default --max-seconds 300 -- --texts /opt/emergmesh-speech/r02/src/labs/voice_translation/corpus/tts_fixed/manifest.json --out /opt/emergmesh-speech/r02/results/holos_frontend_NEW_RUN --repetitions 2 --include-text
```

For audio, copy the existing approved Holos private config to a new private
file. Keep the exact approved prompt/approval hashes and permission reference;
set `backend` to `holos_uk` and add `frontend_profile: "official_default"`.
Keep the already selected logical CUDA index, bounded thread count and native
chunk size. This does not grant new speaker permission or enable preset voices.

Run only in the separately scheduled GPU slot and bounded supervisor that
restores service state:

```bash
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.deploy.bootstrap_holos_frontend benchmark --profile official_default --max-seconds 600 -- --config /absolute/private/approved-holos-uk.json --texts /opt/emergmesh-speech/r02/src/labs/voice_translation/corpus/tts_fixed/manifest.json --out /opt/emergmesh-speech/r02/results/holos_uk_NEW_RUN --warmup 1 --repetitions 2
```

Additional Ukrainian MT outputs can use the existing hashed/licensed text
manifest schema; no fixed phoneme lookup is required. Preserve actual MT output
and its provenance instead of silently rewriting difficult text to pass. Use
the CPU-only smoke first to inspect explicit failures.

## Measurements, verification and remaining acceptance

`holos_text_benchmark.py` registers `holos_uk` only inside its process and
restores the original registry afterwards. It reuses the shared voice-approval,
native-WAV, first-chunk, total-time, RTF and per-GPU telemetry code. Text
tokenization, stress and IPA occur inside each measured synthesis call. Model
load includes resource integrity checks and records that fact. Each result adds
frontend stage times, counts, source hashes and actual CPU tensor inventories.
The per-call text-to-IPA map is removed in `finally`, including cancellation.

Fifteen targeted local tests passed: ten for the new frontend/adapter and five
for the reused base Holos path. They cover RU/EN rejection before NLP, text and
symbol bounds, wording/stress preservation, token offsets/coverage, abbreviation
rejection, unknown IPA rejection, missing-resource failure before neural import,
exclusion of upstream auto-loading code, exact profiles, native PCM WAV duration,
map cleanup and process-local registry restoration. Neural models in those tests
are synthetic stubs. Separately, the actual pinned dictionary, helper source and
IPA converted `Вітаю, друже!` to `Віта́ю, дру́же!` and
`ʋʲiˈtajʊ, ˈdruʒe!` using synthetic token boundaries, without importing Torch,
Stanza, the original stress package or accentor. This is a helper check only.

Still required on VM105: actual model construction, arbitrary Ukrainian and MT
fragments, ambiguous stresses/names, CPU contention with resident ASR/MT, memory,
WAV listening and reference-voice similarity. First native audio timing is not
mouth-to-ear latency. Identity quality, source prosody/emotion/whisper/laughter
transfer and the live audio route remain unvalidated by this bundle. A future
live integration must consume current consent-bound profile leases and preserve
revocation fencing; this experiment does not weaken the existing policy.
