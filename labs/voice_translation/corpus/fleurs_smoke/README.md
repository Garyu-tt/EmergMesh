# FLEURS smoke corpus — RU / UK / EN

Nine natural **read-speech** recordings: three distinct sentences per language,
91.8 seconds total. These are evaluation inputs, not evidence that the actual
EmergMesh audio route or its latency target has passed acceptance.

## Source, attribution and permitted use

Source: [Google FLEURS](https://huggingface.co/datasets/google/fleurs), revision
`70bb2e84b976b7e960aa89f1c648e09c59f894dd`, test split. Attribution:
**FLEURS, Conneau et al. (2022)**,
[paper](https://arxiv.org/abs/2205.12446).
The upstream dataset card declares
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
`license_evidence.json` records that declaration and the pinned source URLs.
Keep this attribution and the license information with any redistributed clips.

For this project these recordings are licensed evaluation inputs. All manifest
entries explicitly set `voice_identity_allowed: false`: do not use them as
speaker-identity or voice-cloning prompts.

## Files and transformations

- `originals/` contains the exact downloaded archive members, with SHA256 in
  each manifest entry. These particular originals are 16 kHz mono float32 WAV.
- `audio/` contains separate 16 kHz mono PCM16 WAV copies for the benchmark.
  Conversion rounds once; it does not normalize level, resample, denoise or
  use a lossy codec. No selected sample required clipping.
- `manifest.json` hashes every benchmark WAV, source transcript and license
  evidence file. It records archive member, upstream metadata URL/hash,
  original WAV hash, duration, direction and transformation.
- `reference` is the upstream source-language transcript. Where the same
  sentence ID has one unambiguous target-language transcript, it is included
  as `translation_reference`. One EN→UK entry has `null`; do not invent a
  target reference or score it as a translation match.

The selection is deterministic and independent of model output: the first
three distinct sentence IDs encountered in each pinned test archive whose
recordings last 2–20 seconds. This small set is a smoke comparison, not a
representative estimate of language-wide error rates.

## Reproduce and validate

`fetch_fleurs.py` streams only enough of each original test archive to obtain
the selected clips. It caps compressed reads at 32 MiB per language, bounds
individual WAV members and never extracts archive paths to the filesystem.
This acquisition read approximately 1.75 MB RU, 1.23 MB UK and 1.44 MB EN.
The complete 289–433 MB archives were not downloaded.

The public datasets-server `/rows` and `/first-rows` endpoints failed with a
Parquet row-group scan-size error during acquisition. The script therefore
uses the original archive plus TSV releases at the pinned revision; no
preview MP3 or undocumented substitute was used.

To reproduce, copy `fetch_fleurs.py` into a fresh output directory and run it
with Python, NumPy and SciPy installed. It refuses to overwrite an existing
manifest. Benchmark execution itself only reads local files.

From the EmergMesh repository root:

```bash
python -m labs.voice_translation.benchmark validate \
  labs/voice_translation/corpus/fleurs_smoke/manifest.json

python -m labs.voice_translation.benchmark run \
  --manifest labs/voice_translation/corpus/fleurs_smoke/manifest.json \
  --model base --model small \
  --device cuda --device-index 0 --compute-type int8_float32 \
  --warmup 1 --repetitions 3 --out /tmp/emergmesh-fleurs-asr-new.jsonl
```

The second command requires already present, complete local model snapshots.
For an existing converted checkpoint use `--model existing=/absolute/model/path`.
The benchmark records ASR-stage time/RTF, cold and warmed runs, per-GPU samples
and hashes. It does not report those stage timings as voice-to-voice latency.

## Coverage limits

These are read sentences, not spontaneous conversations. They do not establish
performance for emotion, whispers, shouting, noise, YouTube, surzhyk,
within-sentence language switching, duplex audio or server reconnection.
Their native 16 kHz recordings also do not demonstrate 48 kHz device capture.
Those acceptance cases still need their own permitted recordings and actual
capture-to-playback measurements.
