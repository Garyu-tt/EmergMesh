# General Ukrainian text frontend: pinned follow-up plan

This continues the fixed-text Holos experiment. It is an inspected, sized asset
plan, **not an installed or validated general-text frontend**. The first GPU
Holos benchmark uses the separate three-text fixture. No Stanza weights were
downloaded or inferred for this plan; the small accentor archive was downloaded,
hashed and inspected as ZIP/pickle metadata without executing it.

## Exact compatible upstream selection

`deploy/holos-frontend-plan-lock.json` records immutable sources, exact wheel
URLs/versions, sizes and SHA256 values. It cannot be passed to the existing
Holos bootstrap, whose schema and owned environment are deliberately different.

| Component | Pin | Role |
|---|---|---|
| Stanza code |1.10.1, Apache-2.0|CPU tokenization, multiword tokens and POS|
| Stanza resource metadata |1.10.0 at git`f402f269cbea36b6ab7180939408830259219bda`|Exact processor/package dependency map|
| Stanza UK weights |HF`ca515bd4943d75c6c94d2e93e04b142cb092669d` (`v1.10.0`)|Official model metadata declares Apache-2.0|
| ukrainian-word-stress |git`d5b37ea0abe9711930d9c3b0b13edec5a0675512`, MIT|Dictionary/POS stress selection|
| ukrainian-accentor |git`3dff5ecd2ac91e879086c0e2a7f1ce079603c9f1`, repository MIT|Small CPU fallback for unresolved words|
| ipa-uk |Existing Holos pin`3faf05ec50fd4880965b6c76f8e479a4f82117f5`, MIT|Stressed text to the model's IPA vocabulary|

The Stanza1.10.1 source explicitly uses resource version1.10.0. Current HF`main`
has changed tokenizer filenames (`iu_nocharlm.pt`/`iu_charlm.pt`); using it with
this older resource map would be incorrect. The plan selects the immutable
revision behind the official`v1.10.0` branch, which actually contains
`models/tokenize/iu.pt`.

## Download budget

The default stressifier needs tokenizer`iu`, MWT`iu`, POS`iu_charlm`, pretrain
`conll17` and both forward/backward`conll17` character models: **187754022bytes**.
The explicit no-character-model alternative keeps tokenizer/MWT/pretrain and
selects POS`iu_nocharlm`: **131166376bytes**. Its speed/accuracy difference has
not been measured. The default profile should be the first reference result.

The stress dictionary is12584944bytes (SHA256
`c84b7add428b9fc1698b3abdac5a13f53361114d687eaa9b5e6116f1ca4fbbec`).
The packaged accentor is1239286bytes (SHA256
`bae6a5919fd2bd1bbd7764f4691b5c9d95f8a4709f3f85cf0c0d693db6161f12`).
The75MB training dictionary in the accentor repository is not required by its
packaged inference entry point and is not selected.

Additional pinned wheels are Stanza1.10.1, emoji2.14.1, marisa-trie1.3.0,
protobuf5.29.4, six1.17.0, networkx3.4.2 and tqdm4.67.1. Their download size is
5100324bytes. They use the already selected Holos NumPy/scientific stack and
the borrowed Torch runtime. Complete declared requirements and hashes are in
the lock; final import compatibility is still a required actual-environment
check. Model file sizes do not predict peak host RAM.

## Offline implementation contract

1. Prepare a distinct owned `envs/holos-text-frontend/site` and
   `models/holos-frontend/stanza` directory. Do not edit the existing Holos owner
   lock or any old environment. The process prepends the new frontend site,
   checked Holos site and repository to the borrowed interpreter's import path.
2. Download only listed immutable assets with SHA256 checks. Place the exact
   resource map at`stanza/resources.json` and model files under`stanza/uk/...`.
   Record the selected default or fast profile in each result.
3. Use `stanza.Pipeline('uk', dir=local_resource_root, package=None,
   processors=the_explicit_processor_map, use_gpu=False,
   download_method=stanza.DownloadMethod.NONE)`. The hashed1.10.1 wheel exports
   `DownloadMethod` and `Pipeline` from its top-level namespace; this was checked
   directly. Missing resources must fail without reaching the network.
4. The upstream `Stressifier()` constructor hardcodes a Stanza pipeline with
   `REUSE_RESOURCES`. Do not call it unchanged. A narrow local subclass should
   initialize the checked dictionary, explicit offline CPU pipeline, combining
   acute marker and ambiguity policy, then reuse the upstream stress methods.
   Record this wrapper as an R02 variant; no upstream file needs modification.
5. `ukrainian_accentor` loads a Torch package containing its trained CPU model
   and inference code. Its ZIP was statically inspected: inference imports
   Torch/NumPy/six; pandas is a packaged mock used only by the training
   constructor. There is no model download in its inspected inference code.
   Load only the pinned archive through `PackageImporter.load_pickle` with
   explicit CPU mapping, call the object's CPU/eval methods, and test actual
   imports on Torch2.7.1 before reuse. The official2.7.1 method signature accepts
   `map_location`; its source was checked directly. This is serialized upstream code,
   not a generic untrusted user-uploaded checkpoint.
6. Bound Unicode input length and model work. Preserve wording while adding
   stresses; reject unsupported characters before model tokenization rather than
   silently dropping them. Numeric verbalization, abbreviations, Latin fragments
   and code-switch output need explicit rules and tests; they are not supplied
   by the current stress/IPA plan. A general-text claim must state its real scope.
7. Measure cold load, per-fragment stress/IPA time and CPU/RAM contention against
   resident ASR/MT, then include that time in first audio latency. Evaluate
   ambiguous words, proper names, question/exclamation punctuation and actual
   Ukrainian MT fragments, not just the three fixed benchmark texts.

Only after these checks should a live Holos adapter consume approved runtime
voice-profile leases. Identity output remains gated on a current consent/ready
binding; this frontend does not change speaker authorization or permit a preset
fallback. Per-fragment prosody transfer and similarity require independent
assessment even if the reference voice is audibly recognizable.

Primary sources:
[Stanza1.10.1](https://github.com/stanfordnlp/stanza/tree/v1.10.1),
[resource map](https://github.com/stanfordnlp/stanza-resources/blob/f402f269cbea36b6ab7180939408830259219bda/resources_1.10.0.json),
[official UK weights](https://huggingface.co/stanfordnlp/stanza-uk/tree/ca515bd4943d75c6c94d2e93e04b142cb092669d),
[stressifier](https://github.com/patriotyk/ukrainian-word-stress/tree/d5b37ea0abe9711930d9c3b0b13edec5a0675512),
[accentor](https://github.com/egorsmkv/ukrainian-accentor/tree/3dff5ecd2ac91e879086c0e2a7f1ce079603c9f1).
