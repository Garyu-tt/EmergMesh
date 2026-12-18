"""Reproducible, offline ASR-stage comparison on one immutable local WAV corpus.

This CLI does NOT measure microphone-to-playback latency, MT or TTS quality.
It never downloads models. ``base``/``small`` must already be in the HF cache;
alternatively use ``--model old=/absolute/path/to/converted-whisper``.
See MODEL_RESEARCH.md for the manifest, dependency environment, and commands.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import gc
import hashlib
import io
import json
import math
from pathlib import Path
import re
import sys
import threading
import time
import unicodedata
import wave

try:
    from .hardware_probe import GpuSampler, package_versions, utc_now
except ImportError:  # Direct invocation from this directory.
    from hardware_probe import GpuSampler, package_versions, utc_now


SCHEMA = "emergmesh.voice-corpus.v1"
MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_WAV_BYTES = 32 * 1024 * 1024
MAX_CONSENT_BYTES = 256 * 1024
MAX_SAMPLES = 128
MAX_TOTAL_SECONDS = 600.0
MAX_SAMPLE_SECONDS = 60.0
MAX_REFERENCE_CHARS = 4096
TARGET_RATE = 16000
LANGUAGES = {"ru", "uk", "en", "mixed", "surzhyk"}
SCENARIOS = {
    "conversation", "fast", "emotional", "whisper", "shout", "noise",
    "youtube", "two_way", "reconnect", "code_switch", "surzhyk", "control",
}
CONSENT_BASES = {"speaker_permission", "self_recorded", "licensed_dataset", "synthetic"}
MODEL_ALIASES = {"base": "Systran/faster-whisper-base", "small": "Systran/faster-whisper-small"}


class CorpusError(ValueError):
    pass


@dataclass(frozen=True)
class WavInfo:
    sample_rate: int
    channels: int
    sample_width: int
    frames: int

    @property
    def seconds(self):
        return self.frames / self.sample_rate


@dataclass
class Sample:
    metadata: dict
    info: WavInfo
    audio_16k: object
    inference_sha256: str


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_bounded(path: Path, maximum: int) -> bytes:
    if not path.is_file():
        raise CorpusError("not a regular local file: " + str(path))
    with path.open("rb") as handle:
        value = handle.read(maximum + 1)
    if len(value) > maximum:
        raise CorpusError("file exceeds byte limit: " + path.name)
    return value


def _local_path(root: Path, value, field: str) -> Path:
    if not isinstance(value, str) or not value or len(value) > 1024:
        raise CorpusError(f"{field} must name a local relative file")
    # Reject URLs, drive prefixes, UNC, traversal and absolute paths explicitly.
    if ":" in value or "\\" in value or Path(value).is_absolute() or ".." in Path(value).parts:
        raise CorpusError(f"{field}: only contained relative paths are allowed")
    path = (root / value).resolve()
    if not path.is_relative_to(root):
        raise CorpusError(f"{field}: symlink escapes corpus directory")
    return path


def _digest(value, field: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise CorpusError(f"{field} must be a lowercase SHA256 digest")
    return value


def inspect_wav(data: bytes, max_seconds: float = MAX_SAMPLE_SECONDS) -> tuple[WavInfo, bytes]:
    if not data or len(data) > MAX_WAV_BYTES:
        raise CorpusError("WAV byte limit exceeded or empty file")
    try:
        with wave.open(io.BytesIO(data), "rb") as reader:
            info = WavInfo(reader.getframerate(), reader.getnchannels(),
                           reader.getsampwidth(), reader.getnframes())
            if reader.getcomptype() != "NONE":
                raise CorpusError("only uncompressed integer PCM WAV is supported")
            if info.channels not in (1, 2) or info.sample_width not in (1, 2, 3, 4):
                raise CorpusError("WAV must be mono/stereo PCM8/16/24/32")
            if not 8000 <= info.sample_rate <= 48000:
                raise CorpusError("WAV sample rate must be 8000..48000 Hz")
            if info.frames <= 0 or info.seconds > max_seconds:
                raise CorpusError("WAV duration outside configured bounds")
            pcm = reader.readframes(info.frames)
    except (wave.Error, EOFError) as exc:
        raise CorpusError("invalid or unsupported PCM WAV") from exc
    if len(pcm) != info.frames * info.channels * info.sample_width:
        raise CorpusError("truncated WAV PCM payload")
    return info, pcm


def pcm_to_mono_float(pcm: bytes, info: WavInfo):
    import numpy as np  # Optional until actual corpus validation/inference.
    if info.sample_width == 1:
        values = (np.frombuffer(pcm, dtype=np.uint8).astype(np.float32) - 128) / 128
    elif info.sample_width == 2:
        values = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    elif info.sample_width == 3:
        octets = np.frombuffer(pcm, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        ints = octets[:, 0] | (octets[:, 1] << 8) | (octets[:, 2] << 16)
        ints = (ints ^ 0x800000) - 0x800000
        values = ints.astype(np.float32) / 8388608
    elif info.sample_width == 4:
        values = (np.frombuffer(pcm, dtype="<i4").astype(np.float64) / 2147483648).astype(np.float32)
    else:
        raise CorpusError("unsupported PCM width")
    return values.reshape(-1, info.channels).mean(axis=1, dtype=np.float32)


def resample_for_asr(mono, source_rate: int):
    """Anti-aliasing polyphase conversion of a separate inference copy.

    scipy.signal.resample_poly length is ceil(N * target/source). No destructive
    decimation, input overwrite, peak normalization, AGC, or lossy codec is used.
    """
    import numpy as np
    if source_rate == TARGET_RATE:
        return np.ascontiguousarray(mono, dtype=np.float32).copy()
    from scipy.signal import resample_poly
    divisor = math.gcd(source_rate, TARGET_RATE)
    result = resample_poly(
        mono, TARGET_RATE // divisor, source_rate // divisor,
        window=("kaiser", 8.6), padtype="constant",
    )
    return np.ascontiguousarray(result, dtype=np.float32)


def load_corpus(manifest: Path, max_seconds: float = MAX_SAMPLE_SECONDS) -> tuple[str, list[Sample]]:
    """Read and hash each WAV once; reuse the exact prepared array for all models."""
    if not 0 < max_seconds <= MAX_SAMPLE_SECONDS:
        raise CorpusError("max sample seconds must be >0 and <=60")
    manifest = manifest.resolve()
    root = manifest.parent
    raw_manifest = _read_bounded(manifest, MAX_MANIFEST_BYTES)
    try:
        document = json.loads(raw_manifest)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CorpusError("invalid JSON manifest") from exc
    if not isinstance(document, dict) or document.get("schema") != SCHEMA:
        raise CorpusError("unsupported corpus schema")
    entries = document.get("samples")
    if not isinstance(entries, list) or not 1 <= len(entries) <= MAX_SAMPLES:
        raise CorpusError("corpus must contain 1..128 samples")
    samples, identities, paths, proof_cache = [], set(), set(), {}
    total_seconds = 0.0
    for entry in entries:
        if not isinstance(entry, dict):
            raise CorpusError("sample must be an object")
        sample_id = entry.get("id")
        if not isinstance(sample_id, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", sample_id):
            raise CorpusError("invalid sample id")
        if sample_id in identities:
            raise CorpusError("duplicate sample id")
        identities.add(sample_id)
        language = entry.get("language")
        if not isinstance(language, str) or language not in LANGUAGES:
            raise CorpusError("unsupported corpus language tag")
        direction = entry.get("direction")
        if (not isinstance(direction, str)
                or direction not in {f"{language}->{target}" for target in ("ru", "uk", "en")}):
            raise CorpusError("direction must match language and a ru/uk/en target")
        if not isinstance(entry.get("scenario"), str) or entry.get("scenario") not in SCENARIOS:
            raise CorpusError("unsupported corpus scenario")
        reference = entry.get("reference")
        if not isinstance(reference, str) or len(reference) > MAX_REFERENCE_CHARS:
            raise CorpusError("reference must be a transcript of at most 4096 characters")
        if sha256(reference.encode("utf-8")) != _digest(entry.get("reference_sha256"), "reference_sha256"):
            raise CorpusError("reference transcript hash mismatch")
        consent = entry.get("consent")
        if (not isinstance(consent, dict) or not isinstance(consent.get("basis"), str)
                or consent.get("basis") not in CONSENT_BASES):
            raise CorpusError("consent basis must be explicitly recorded")
        if not isinstance(consent.get("voice_identity_allowed"), bool):
            raise CorpusError("consent.voice_identity_allowed must be explicit boolean")
        proof_path = _local_path(root, consent.get("file"), "consent.file")
        expected_proof = _digest(consent.get("sha256"), "consent.sha256")
        if proof_path not in proof_cache:
            proof_cache[proof_path] = sha256(_read_bounded(proof_path, MAX_CONSENT_BYTES))
        if proof_cache[proof_path] != expected_proof:
            raise CorpusError("consent evidence hash mismatch")
        path = _local_path(root, entry.get("path"), "path")
        if path in paths:
            raise CorpusError("duplicate WAV path: use one sample and benchmark repetitions")
        paths.add(path)
        data = _read_bounded(path, MAX_WAV_BYTES)
        input_digest = sha256(data)
        if input_digest != _digest(entry.get("sha256"), "sha256"):
            raise CorpusError("audio input hash mismatch: " + sample_id)
        info, pcm = inspect_wav(data, max_seconds)
        total_seconds += info.seconds
        if total_seconds > MAX_TOTAL_SECONDS:
            raise CorpusError("total corpus duration exceeds 600 seconds")
        audio = resample_for_asr(pcm_to_mono_float(pcm, info), info.sample_rate)
        audio.setflags(write=False)
        prepared_digest = sha256(audio.astype("<f4", copy=False).tobytes())
        samples.append(Sample(dict(entry), info, audio, prepared_digest))
    return sha256(raw_manifest), samples


def normalized_text(text: str) -> str:
    return " ".join(re.findall(r"\w+(?:['’]\w+)*", unicodedata.normalize("NFC", text).casefold()))


def edit_distance(reference, hypothesis) -> int:
    previous = list(range(len(hypothesis) + 1))
    for i, expected in enumerate(reference, 1):
        current = [i]
        for j, observed in enumerate(hypothesis, 1):
            current.append(min(current[-1] + 1, previous[j] + 1,
                               previous[j - 1] + (expected != observed)))
        previous = current
    return previous[-1]


def quality_scores(reference: str, hypothesis: str) -> dict:
    if len(hypothesis) > MAX_REFERENCE_CHARS:
        return {"wer": None, "cer": None, "reason": "hypothesis_character_limit"}
    ref, hyp = normalized_text(reference), normalized_text(hypothesis)
    ref_words, hyp_words = ref.split(), hyp.split()
    ref_chars, hyp_chars = ref.replace(" ", ""), hyp.replace(" ", "")
    return {
        "normalization": "unicode_NFC_casefold_words_no_punctuation",
        "wer": edit_distance(ref_words, hyp_words) / len(ref_words) if ref_words else None,
        "cer": edit_distance(ref_chars, hyp_chars) / len(ref_chars) if ref_chars else None,
        "reference_words": len(ref_words), "reference_characters": len(ref_chars),
        "empty_reference_hypothesis_words": len(hyp_words) if not ref_words else None,
    }


def percentile_nearest_rank(values: list[float], percentile: float) -> float | None:
    if not values:
        return None
    if not 0 < percentile <= 100:
        raise ValueError("percentile must be in (0,100]")
    return sorted(values)[math.ceil(len(values) * percentile / 100) - 1]


class JsonlWriter:
    def __init__(self, path: Path):
        # Exclusive create preserves previous measurements and corpus evidence.
        self.handle = path.open("x", encoding="utf-8")
        self.lock = threading.Lock()

    def emit(self, event: str, **fields):
        record = {
            "schema": "emergmesh.voice-benchmark.v1", "event": event,
            "time_utc": utc_now(), "monotonic_ns": time.monotonic_ns(), **fields,
        }
        with self.lock:
            self.handle.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
            self.handle.flush()

    def close(self):
        self.handle.close()


def resolve_model(spec: str) -> tuple[str, Path]:
    """Only a local folder or an already cached, explicitly supported alias."""
    if "=" in spec:
        label, value = spec.split("=", 1)
    else:
        label, value = spec, spec
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", label):
        if "=" not in spec and Path(spec).is_dir():
            label = "local"
        else:
            raise ValueError("model label must use letters/digits/_.- (label=/local/path)")
    path = Path(value).expanduser()
    if not path.is_dir():
        if value not in MODEL_ALIASES:
            raise ValueError("model must be base/small already cached or an existing local directory")
        from huggingface_hub import snapshot_download
        path = Path(snapshot_download(MODEL_ALIASES[value], local_files_only=True))
    path = path.resolve()
    # A missing tokenizer could cause upstream code to fetch its fallback.
    for name in ("model.bin", "config.json", "tokenizer.json"):
        if not (path / name).is_file():
            raise ValueError("incomplete offline model directory; missing " + name)
    return label, path


def model_inventory(path: Path) -> dict:
    """Hash the exact model and configuration bytes used by this run, once."""
    files = []
    for name in ("model.bin", "config.json", "tokenizer.json", "preprocessor_config.json"):
        if name == "preprocessor_config.json" and not (path / name).is_file():
            files.append({"name": name, "present": False,
                          "behavior": "faster_whisper_builtin_feature_extractor_defaults"})
            continue
        digest, size = hashlib.sha256(), 0
        with (path / name).open("rb") as handle:
            while block := handle.read(1024 * 1024):
                digest.update(block)
                size += len(block)
                if size > 16 * 1024**3:
                    raise ValueError("model file exceeds 16 GiB benchmark limit")
        files.append({"name": name, "present": True, "bytes": size, "sha256": digest.hexdigest()})
    return {"path": str(path), "files": files}


def measure_transcription(model, sample: Sample, options: dict) -> dict:
    started = time.monotonic_ns()
    segments, info = model.transcribe(sample.audio_16k, **options)
    # Faster-Whisper performs inference lazily; timing only transcribe() is wrong.
    segments = list(segments)
    ended = time.monotonic_ns()
    text = " ".join(segment.text.strip() for segment in segments).strip()
    elapsed_s = (ended - started) / 1e9
    return {
        "stage": "asr", "measurement_scope": "asr_stage_only",
        "started_monotonic_ns": started, "ended_monotonic_ns": ended,
        "elapsed_ms": elapsed_s * 1000, "input_seconds": sample.info.seconds,
        "rtf_input": elapsed_s / sample.info.seconds,
        "end_to_end_latency_ms": None,
        "audio_sha256": sample.metadata["sha256"],
        "inference_pcm_f32le_sha256": sample.inference_sha256,
        "source_sample_rate": sample.info.sample_rate, "model_sample_rate": TARGET_RATE,
        "source_channels": sample.info.channels,
        "downmix": "equal_channel_mean_on_inference_copy",
        "text": text, "detected_language": getattr(info, "language", None),
        "language_probability": getattr(info, "language_probability", None),
        "segments": [{"start_s": float(s.start), "end_s": float(s.end), "text": s.text}
                     for s in segments],
        "quality": quality_scores(sample.metadata["reference"], text),
    }


def benchmark(args) -> int:
    manifest_sha, samples = load_corpus(Path(args.manifest), args.max_sample_seconds)
    resolved = [resolve_model(spec) for spec in args.model]
    if len({label for label, _ in resolved}) != len(resolved):
        raise ValueError("model labels must be unique")
    from faster_whisper import WhisperModel  # Never needed for --help or validation.
    output = JsonlWriter(Path(args.out))
    failures = 0
    try:
        output.emit(
            "run_start", manifest_sha256=manifest_sha, packages=package_versions(include_all=True),
            measurement_scope="asr_stage_only", end_to_end_latency_ms=None,
            real_audio_path_verified=False,
            acceptance_status="not_evaluated", model_count=len(resolved),
            warmup_runs=args.warmup, repetitions=args.repetitions,
            device=args.device, runtime_device_index=args.device_index,
            compute_type=args.compute_type, cpu_threads=args.cpu_threads,
            cold_definition="first_inference_after_model_load; OS cache and GPU context uncontrolled",
            preprocessing="integer_PCM_to_float32; equal_channel_mean; polyphase_Kaiser8.6_16kHz",
            gpu_note="Sampled whole-device metrics include other processes; peaks may fall between samples.",
        )
        for sample in samples:
            meta = sample.metadata
            output.emit("corpus_sample", sample_id=meta["id"], audio_sha256=meta["sha256"],
                        language=meta["language"], direction=meta["direction"], scenario=meta["scenario"],
                        reference_sha256=meta["reference_sha256"], consent=meta["consent"],
                        input_seconds=sample.info.seconds, inference_sha256=sample.inference_sha256)
        with GpuSampler(lambda sample: output.emit("gpu_sample", **sample), args.gpu_interval) as sampler:
            for label, path in resolved:
                options = {"task": "transcribe", "beam_size": args.beam_size,
                           "multilingual": True, "word_timestamps": True,
                           "condition_on_previous_text": False, "vad_filter": False,
                           "max_new_tokens": 384, "temperature": 0.0}
                output.emit("model_start", model=label, inventory=model_inventory(path),
                            options=options, native_streaming=False)
                started = time.monotonic_ns()
                try:
                    model = WhisperModel(str(path), device=args.device, device_index=args.device_index,
                                         compute_type=args.compute_type, cpu_threads=args.cpu_threads,
                                         num_workers=1, local_files_only=True)
                except Exception as exc:
                    failures += 1
                    output.emit("model_error", model=label, phase="load", error=type(exc).__name__, detail=str(exc)[:2048])
                    continue
                output.emit("model_load", model=label, phase="cold_model_load",
                            elapsed_ms=(time.monotonic_ns() - started) / 1e6)
                warm_timings, warm_rtfs = [], []
                schedule = [("cold_model_first_inference", 0, samples[0])]
                schedule += [("warmup", i, samples[0]) for i in range(args.warmup)]
                schedule += [("warm", repetition, sample)
                             for repetition in range(args.repetitions) for sample in samples]
                for phase, repetition, sample in schedule:
                    meta = sample.metadata
                    try:
                        measurement = measure_transcription(model, sample, options)
                    except Exception as exc:
                        failures += 1
                        output.emit("model_error", model=label, sample_id=meta["id"], phase=phase,
                                    error=type(exc).__name__, detail=str(exc)[:2048])
                        break  # A failed CUDA context must not produce accepted warm rows.
                    output.emit("measurement", model=label, sample_id=meta["id"], phase=phase,
                                repetition=repetition, language=meta["language"], direction=meta["direction"],
                                scenario=meta["scenario"], **measurement)
                    if phase == "warm":
                        warm_timings.append(measurement["elapsed_ms"])
                        warm_rtfs.append(measurement["rtf_input"])
                output.emit(
                    "summary", model=label, phase="warm", measured_count=len(warm_timings),
                    expected_count=args.repetitions * len(samples),
                    complete=len(warm_timings) == args.repetitions * len(samples),
                    asr_stage_ms_p50=percentile_nearest_rank(warm_timings, 50),
                    asr_stage_ms_p95=percentile_nearest_rank(warm_timings, 95),
                    rtf_input_p50=percentile_nearest_rank(warm_rtfs, 50),
                    rtf_input_p95=percentile_nearest_rank(warm_rtfs, 95),
                    percentile_method="nearest_rank", small_sample_warning=len(warm_timings) < 20,
                    end_to_end_latency_ms=None, acceptance_status="not_evaluated",
                )
                del model
                gc.collect()
        if sampler.failure:
            failures += 1
            output.emit("gpu_sampling_error", detail=sampler.failure)
        output.emit("run_end", completed=failures == 0, failure_count=failures,
                    acceptance_status="not_evaluated")
    finally:
        output.close()
    return 1 if failures else 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    validate = sub.add_parser("validate", help="Verify bounded WAVs and all provenance hashes without loading models")
    validate.add_argument("manifest")
    run = sub.add_parser("run", help="Compare local/cached CT2 Whisper models; never download")
    run.add_argument("--manifest", required=True)
    run.add_argument("--model", action="append", required=True, help="base, small, or label=/local/converted-model")
    run.add_argument("--out", required=True, help="New JSONL path; existing files are never overwritten")
    run.add_argument("--device", choices=("cuda", "cpu"), default="cuda")
    run.add_argument("--device-index", type=int, default=0)
    run.add_argument("--compute-type", choices=("int8_float32", "int8", "float32"), default="int8_float32")
    run.add_argument("--cpu-threads", type=int, default=4)
    run.add_argument("--beam-size", type=int, default=1)
    run.add_argument("--warmup", type=int, default=1)
    run.add_argument("--repetitions", type=int, default=3)
    run.add_argument("--max-sample-seconds", type=float, default=MAX_SAMPLE_SECONDS)
    run.add_argument("--gpu-interval", type=float, default=0.5)
    args = parser.parse_args(argv)
    try:
        if args.command == "validate":
            digest, samples = load_corpus(Path(args.manifest))
            print(json.dumps({"schema": SCHEMA, "valid": True, "manifest_sha256": digest,
                              "samples": len(samples), "seconds": sum(s.info.seconds for s in samples),
                              "real_audio_path_verified": False}, ensure_ascii=False))
            return 0
        if not (0 <= args.warmup <= 5 and 1 <= args.repetitions <= 10
                and 1 <= len(args.model) <= 8 and 0 <= args.device_index < 64
                and 1 <= args.cpu_threads <= 64 and 1 <= args.beam_size <= 10
                and 0.1 <= args.gpu_interval <= 10):
            raise ValueError("run limits exceeded (models<=8, repetitions<=10, warmup<=5, beam<=10)")
        return benchmark(args)
    except (CorpusError, OSError, ValueError, ImportError) as exc:
        print(json.dumps({"error": type(exc).__name__, "detail": str(exc)[:2048],
                          "acceptance_status": "not_evaluated"}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
