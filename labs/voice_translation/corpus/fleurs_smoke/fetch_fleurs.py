"""Fetch nine small licensed FLEURS read-speech fixtures, without whole archives.

Run only when deliberately acquiring/reproducing this public corpus. Benchmark
itself never downloads anything. Selection is deterministic: first three
distinct sentence IDs in each pinned test archive with 2..20 s recordings.
Only regular archive members are read; nothing is extracted by tar paths.
"""
from __future__ import annotations

import concurrent.futures
import csv
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
import urllib.request
import wave

REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
BASE = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}"
CONFIGS = {"ru": "ru_ru", "uk": "uk_ua", "en": "en_us"}
TARGETS = {"ru": ("en", "uk", "en"), "uk": ("en", "ru", "en"), "en": ("ru", "uk", "ru")}
ROOT = Path(__file__).resolve().parent
MAX_READ = 32 * 1024 * 1024
MAX_WAV = 4 * 1024 * 1024


def sha(data):
    return hashlib.sha256(data).hexdigest()


def download(url, limit):
    with urllib.request.urlopen(url, timeout=30) as response:
        content = response.read(limit + 1)
    if len(content) > limit:
        raise ValueError("download exceeds explicit byte limit")
    return content


class BoundedStream:
    def __init__(self, source):
        self.source, self.count = source, 0

    def read(self, size):
        if size < 0 or self.count + size > MAX_READ:
            raise ValueError("archive prefix exceeded 32 MiB cap")
        data = self.source.read(size)
        self.count += len(data)
        return data


def pcm16(original):
    """Preserve original bytes; make a separate PCM16 benchmark copy if needed."""
    try:
        with wave.open(io.BytesIO(original)) as reader:
            if reader.getsampwidth() == 2 and reader.getcomptype() == "NONE":
                return original, reader.getframerate(), reader.getnframes(), reader.getnchannels(), "unchanged_PCM16"
    except wave.Error:
        pass
    import numpy as np
    from scipy.io import wavfile
    rate, samples = wavfile.read(io.BytesIO(original))
    if samples.ndim != 1 or not np.isfinite(samples).all():
        raise ValueError("expected finite mono original WAV")
    source_dtype = str(samples.dtype)
    if np.issubdtype(samples.dtype, np.floating):
        floats = samples.astype(np.float64)
    elif samples.dtype == np.uint8:
        floats = (samples.astype(np.float64) - 128) / 128
    else:
        floats = samples.astype(np.float64) / (2 ** (samples.dtype.itemsize * 8 - 1))
    clipped = int(np.count_nonzero((floats < -1) | (floats > 32767 / 32768)))
    if clipped:
        raise ValueError("fixture would clip on PCM16 conversion; choose another original")
    converted = np.rint(floats * 32768).astype("<i2").tobytes()
    output = io.BytesIO()
    with wave.open(output, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        writer.writeframes(converted)
    return output.getvalue(), rate, len(samples), 1, f"{source_dtype}_to_PCM16_round_once_no_normalization_no_resample"


def get_metadata(language):
    config = CONFIGS[language]
    url = f"{BASE}/data/{config}/test.tsv"
    raw = download(url, 2 * 1024 * 1024)
    rows = list(csv.reader(io.StringIO(raw.decode("utf-8")), delimiter="\t"))
    by_name = {r[1]: r for r in rows if len(r) == 7}
    if len(by_name) < 3:
        raise ValueError("unexpected upstream TSV schema")
    return {"url": url, "sha256": sha(raw), "rows": by_name}


def fetch_language(language, metadata):
    config = CONFIGS[language]
    archive_url = f"{BASE}/data/{config}/audio/test.tar.gz"
    selected, seen_ids = [], set()
    with urllib.request.urlopen(archive_url, timeout=30) as response:
        stream = BoundedStream(response)
        with tarfile.open(fileobj=stream, mode="r|gz") as archive:
            for member in archive:
                name = PurePosixPath(member.name).name
                if not member.isfile() or not re.fullmatch(r"\d+\.wav", name) or not 44 < member.size <= MAX_WAV:
                    continue
                row = metadata[language]["rows"].get(name)
                if row is None or row[0] in seen_ids or not 2 <= int(row[5]) / 16000 <= 20:
                    continue
                original = archive.extractfile(member).read(MAX_WAV + 1)
                if len(original) != member.size:
                    raise ValueError("truncated original archive member")
                try:
                    prepared, rate, frames, channels, conversion = pcm16(original)
                except ValueError:
                    continue
                if rate != 16000 or channels != 1 or frames != int(row[5]):
                    raise ValueError("original audio does not match the pinned TSV")
                sample_id = f"fleurs_{language}_{row[0]}_{name[:-4]}"
                filename = sample_id + ".wav"
                (ROOT / "originals" / filename).write_bytes(original)
                (ROOT / "audio" / filename).write_bytes(prepared)
                target = TARGETS[language][len(selected)]
                translations = {r[2] for r in metadata[target]["rows"].values() if r[0] == row[0]}
                translation = next(iter(translations)) if len(translations) == 1 else None
                selected.append({
                    "id": sample_id, "path": "audio/" + filename, "sha256": sha(prepared),
                    "language": language, "direction": f"{language}->{target}",
                    "scenario": "control", "scenario_detail": "natural_read_speech_FLEURS_test",
                    "reference": row[2], "reference_sha256": sha(row[2].encode("utf-8")),
                    "translation_reference": translation,
                    "translation_reference_sha256": sha(translation.encode("utf-8")) if translation else None,
                    "consent": {"basis": "licensed_dataset", "file": "license_evidence.json",
                                "sha256": None, "voice_identity_allowed": False},
                    "source": {"dataset": "google/fleurs", "revision": REVISION,
                               "config": config, "split": "test", "sentence_id": int(row[0]),
                               "archive_url": archive_url, "archive_member": member.name,
                               "metadata_url": metadata[language]["url"],
                               "metadata_sha256": metadata[language]["sha256"],
                               "original_path": "originals/" + filename,
                               "original_sha256": sha(original), "conversion": conversion,
                               "sample_rate": rate, "channels": channels, "frames": frames,
                               "duration_seconds": frames / rate,
                               "preview_or_lossy_transcode_used": False},
                })
                seen_ids.add(row[0])
                if len(selected) == 3:
                    break
        prefix_bytes = stream.count
    if len(selected) != 3:
        raise ValueError(f"only {len(selected)} bounded fixtures found for {language}")
    return language, selected, prefix_bytes


def main():
    if (ROOT / "manifest.json").exists():
        raise SystemExit("manifest already exists; preserve evidence or select a fresh destination before reacquiring")
    (ROOT / "audio").mkdir(exist_ok=True)
    (ROOT / "originals").mkdir(exist_ok=True)
    info_url = f"https://huggingface.co/api/datasets/google/fleurs/revision/{REVISION}"
    info = json.loads(download(info_url, 4 * 1024 * 1024))
    if "cc-by-4.0" not in info["cardData"]["license"]:
        raise ValueError("upstream license differs from the expected acquisition basis")
    evidence = {"dataset": "google/fleurs", "dataset_revision": REVISION,
                "dataset_card": f"https://huggingface.co/datasets/google/fleurs/blob/{REVISION}/README.md",
                "metadata_api": info_url, "observed_card_license": info["cardData"]["license"],
                "license": "CC-BY-4.0", "license_url": "https://creativecommons.org/licenses/by/4.0/",
                "attribution": "FLEURS, Conneau et al. (2022), https://arxiv.org/abs/2205.12446; Google dataset release.",
                "permitted_use_for_this_corpus": "ASR/translation evaluation of licensed read-speech recordings",
                "voice_identity_allowed": False,
                "restriction_in_this_project": "Do not use these recordings as a voice-cloning or speaker-identity prompt.",
                "modifications": "Original archive members retained; separate PCM16 copies only where required, with transformation recorded per sample."}
    evidence_bytes = (json.dumps(evidence, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    (ROOT / "license_evidence.json").write_bytes(evidence_bytes)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        metadata = dict(zip(CONFIGS, pool.map(get_metadata, CONFIGS)))
        results = list(pool.map(lambda language: fetch_language(language, metadata), CONFIGS))
    entries, fetched = [], {}
    for language, selected, prefix_bytes in results:
        fetched[language] = prefix_bytes
        for sample in selected:
            sample["consent"]["sha256"] = sha(evidence_bytes)
            entries.append(sample)
    manifest = {"schema": "emergmesh.voice-corpus.v1", "name": "FLEURS nine-clip read-speech smoke corpus",
                "retrieved_client_date": "2026-12-18", "archive_prefix_bytes_read": fetched,
                "selection": "first three distinct test sentence IDs per pinned archive; 2..20 seconds; no model-dependent selection",
                "coverage_limitations": "Read speech only; not conversational, emotional, whisper, shout, noise, code-switch, surzhyk, YouTube, duplex or real audio-path acceptance.",
                "samples": entries}
    (ROOT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"manifest": str(ROOT / "manifest.json"), "samples": len(entries),
                      "duration_seconds": sum(e["source"]["duration_seconds"] for e in entries),
                      "archive_prefix_bytes_read": fetched}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
