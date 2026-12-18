"""Local-only TTS stage benchmark: actual native WAVs, timings and GPU evidence.

One backend per process/environment. --config accepts a flat local adapter
config, or the existing emergmesh.voice.tts.v2 config selected with --voice.
--texts is a hashed, licensed text manifest. No source audio is used as a voice
prompt. A configured prompt requires a separate explicit approval record.
No model, package, prompt or license is downloaded or approved by this CLI.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import threading
import time
import wave

from . import benchmark as common
from .audio import PCMFrame
from .hardware_probe import GpuSampler, package_versions, probe_hardware

SCHEMA = "emergmesh.tts-benchmark.v1"
TEXT_SCHEMA = "emergmesh.tts-text-corpus.v1"
MAX_TEXTS = 24
MAX_TEXT_LENGTH = 1000
MAX_OUTPUT_SECONDS = 30
LOCAL_BACKENDS = frozenset(("piper", "cosyvoice3", "chatterbox"))


def load_texts(path: Path):
    path = path.resolve(strict=True)
    raw = common._read_bounded(path, 1024 * 1024)
    document = json.loads(raw)
    if not isinstance(document, dict) or document.get("schema") != TEXT_SCHEMA:
        raise ValueError("unsupported licensed text manifest schema")
    texts = document.get("texts")
    if not isinstance(texts, list) or not 1 <= len(texts) <= MAX_TEXTS:
        raise ValueError("text corpus requires 1..24 entries")
    identities, evidence = set(), {}
    for entry in texts:
        if not isinstance(entry, dict):
            raise ValueError("invalid text entry")
        identifier, text, language = entry.get("id"), entry.get("text"), entry.get("language")
        if not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", identifier) or identifier in identities:
            raise ValueError("invalid or duplicate text id")
        identities.add(identifier)
        if language not in ("ru", "uk", "en") or not isinstance(text, str) or not 1 <= len(text) <= MAX_TEXT_LENGTH:
            raise ValueError("invalid text language or length")
        if common.sha256(text.encode("utf-8")) != common._digest(entry.get("sha256"), "text.sha256"):
            raise ValueError("text hash mismatch")
        license_info = entry.get("license")
        if not isinstance(license_info, dict) or license_info.get("id") not in ("CC0-1.0", "CC-BY-4.0", "operator_owned"):
            raise ValueError("explicit supported text license is required")
        proof = common._local_path(path.parent, license_info.get("file"), "license.file")
        if proof not in evidence:
            evidence[proof] = common.sha256(common._read_bounded(proof, 256 * 1024))
        if evidence[proof] != common._digest(license_info.get("sha256"), "license.sha256"):
            raise ValueError("text license evidence hash mismatch")
        hints = entry.get("prosody", {})
        if not isinstance(hints, dict) or set(hints) - {"speech_rate", "boundary_type"}:
            raise ValueError("only fixed rate/boundary test hints are allowed; no voice identity fields")
        if hints.get("boundary_type", "statement") not in ("statement", "question", "exclamation", "question_exclamation"):
            raise ValueError("invalid boundary hint")
        if "speech_rate" in hints:
            rate = hints["speech_rate"]
            if not isinstance(rate, dict) or set(rate) != {"words_per_second"}:
                raise ValueError("invalid speech-rate hint")
            value = rate["words_per_second"]
            if type(value) not in (int, float) or not .1 <= value <= 10:
                raise ValueError("speech-rate hint exceeds bounds")
    return common.sha256(raw), texts


def _local_model_path(value, base):
    if not isinstance(value, str) or not value or "://" in value:
        raise ValueError("an existing local model/voice path is required")
    path = Path(value).expanduser()
    return (path if path.is_absolute() else base / path).resolve(strict=True)


def load_config(path: Path, selected_voice=None):
    path = path.resolve(strict=True)
    raw = common._read_bounded(path, 128 * 1024)
    document = json.loads(raw)
    if not isinstance(document, dict):
        raise ValueError("TTS config must be an object")
    if document.get("schema") == "emergmesh.voice.tts.v2":
        if selected_voice not in ("ru", "uk", "en"):
            raise ValueError("select --voice ru|uk|en from the service config")
        entry = document.get("voices", {}).get(selected_voice)
    else:
        entry = document
    if not isinstance(entry, dict) or entry.get("backend") not in LOCAL_BACKENDS:
        raise ValueError("benchmark requires local Piper/CosyVoice3/Chatterbox backend")
    config = dict(entry)
    config["model_path"] = str(_local_model_path(config.get("model_path"), path.parent))
    if config["backend"] == "piper":
        sidecar = Path(config["model_path"] + ".json")
        metadata = json.loads(common._read_bounded(sidecar, 1024 * 1024))
        declared = config.get("language")
        language_info = metadata.get("language", {})
        espeak_info = metadata.get("espeak", {})
        code = (language_info.get("code") if isinstance(language_info, dict) else None)
        code = code or (espeak_info.get("voice") if isinstance(espeak_info, dict) else None)
        actual = re.split(r"[_-]", code.lower())[0] if isinstance(code, str) else None
        if declared not in ("ru", "uk", "en") or actual != declared:
            raise ValueError("Piper declared language does not match local voice metadata")
        if "voice_path" in config:
            raise ValueError("Piper uses its packaged voice; external voice prompts are unsupported")
    approval = None
    if "voice_path" in config:
        voice_path = _local_model_path(config["voice_path"], path.parent)
        if not voice_path.is_file():
            raise ValueError("voice prompt must be a local file")
        prompt = common._read_bounded(voice_path, 10_000_000)
        digest = common.sha256(prompt)
        if digest != common._digest(config.get("voice_sha256"), "voice_sha256"):
            raise ValueError("voice prompt hash mismatch")
        proof = _local_model_path(config.get("voice_approval_file"), path.parent)
        proof_bytes = common._read_bounded(proof, 256 * 1024)
        if common.sha256(proof_bytes) != common._digest(config.get("voice_approval_sha256"), "voice_approval_sha256"):
            raise ValueError("voice approval evidence hash mismatch")
        approval = json.loads(proof_bytes)
        if (not isinstance(approval, dict) or approval.get("voice_identity_allowed") is not True
                or approval.get("audio_sha256") != digest
                or approval.get("basis") not in ("speaker_permission", "licensed_stock_voice", "operator_owned_synthetic",
                                                "operator_submitted_in_reply_to_voice_transfer_request")
                or not isinstance(config.get("permission_ref"), str) or not config["permission_ref"].strip()
                or approval.get("permission_ref") != config["permission_ref"]):
            raise ValueError("voice prompt lacks matching explicit operator permission; text/dataset license is insufficient")
        config["voice_path"] = str(voice_path)
        approval = {"basis": approval["basis"], "audio_sha256": digest,
                    "approval_sha256": common.sha256(proof_bytes), "voice_identity_allowed": True}
    elif config["backend"] == "cosyvoice3":
        raise ValueError("CosyVoice3 needs an explicitly approved fixed prompt; no automatic voice selection")
    return common.sha256(raw), config, approval


def inventory(path: Path):
    """Hash bounded local weights/config files, outside model-load timing."""
    if path.is_file():
        paths = [path]
        sidecar = Path(str(path) + ".json")
        if sidecar.is_file():
            paths.append(sidecar)
        base = path.parent
    else:
        base = path
        paths = []
        for candidate in path.rglob("*"):
            if any(part in (".git", ".cache", "__pycache__") for part in candidate.relative_to(base).parts):
                continue
            if candidate.is_file():
                paths.append(candidate)
                if len(paths) > 1024:
                    raise ValueError("model directory exceeds inventory file budget")
    if not paths:
        raise ValueError("empty local model directory")
    records, total = [], 0
    for candidate in sorted(paths):
        digest, size = hashlib.sha256(), 0
        with candidate.open("rb") as handle:
            while block := handle.read(1024 * 1024):
                size += len(block)
                total += len(block)
                if size > 8 * 1024**3 or total > 16 * 1024**3:
                    raise ValueError("model inventory exceeds byte budget")
                digest.update(block)
        records.append({"path": str(candidate.relative_to(base)), "bytes": size, "sha256": digest.hexdigest()})
    return {"root": str(path), "scope": "all_local_files_under_model_path_plus_Piper_sidecar; may_include_unused_alternative_weights",
            "total_bytes": total, "files": records}


def failure(exc):
    detail = str(exc)[:2048]
    oom = isinstance(exc, MemoryError) or "outofmemory" in type(exc).__name__.lower() or any(
        token in detail.lower() for token in ("out of memory", "memory allocation", "cuda_error_out_of_memory"))
    return {"type": type(exc).__name__, "detail": detail,
            "classification": "reported_out_of_memory" if oom else "configuration_or_runtime_error",
            "oom_classification_basis": "exception_type_or_message" if oom else None}


def measure_tts(voice, entry, output_path: Path):
    """Time lazy synthesis through iterator exhaustion; write artifact afterward."""
    parts, format_, first, chunks = [], None, None, []
    total_frames = 0
    error, iterator = None, None
    started = time.monotonic_ns()
    try:
        iterator = iter(voice.synthesize(entry["text"], entry["language"], entry.get("prosody", {})))
        while True:
            try:
                part = next(iterator)
            except StopIteration:
                break
            arrived = time.monotonic_ns()
            frame = PCMFrame(part.pcm, part.sample_rate, part.channels, 0, 0.)
            current = (frame.sample_rate, frame.channels)
            if format_ is not None and current != format_:
                raise ValueError("native TTS format changed within an utterance")
            format_ = current
            total_frames += frame.frames
            if total_frames > frame.sample_rate * MAX_OUTPUT_SECONDS:
                raise ValueError("native TTS output exceeds 30-second budget")
            if len(parts) >= 3000:
                raise ValueError("native TTS chunk count exceeds budget")
            first = arrived if first is None else first
            parts.append(part.pcm)
            chunks.append({"index": len(parts)-1, "available_ms": (arrived-started)/1e6,
                           "frames": frame.frames, "bytes": len(part.pcm)})
        if not parts:
            raise ValueError("TTS returned no audio")
    except Exception as exc:
        error = failure(exc)
    finally:
        ended = time.monotonic_ns()
        if iterator is not None and hasattr(iterator, "close"):
            try:
                iterator.close()
            except Exception as exc:
                error = error or failure(exc)
    elapsed = (ended-started)/1e9
    artifact = None
    seconds = sum(len(p) for p in parts) / (format_[0] * format_[1] * 2) if parts else 0.
    if parts:
        destination = output_path if error is None else output_path.with_suffix(".partial.wav")
        with destination.open("xb") as handle:
            with wave.open(handle, "wb") as writer:
                writer.setnchannels(format_[1])
                writer.setsampwidth(2)
                writer.setframerate(format_[0])
                for pcm in parts:
                    writer.writeframesraw(pcm)
        data = common._read_bounded(destination, 6 * 1024 * 1024)
        artifact = {"path": destination.name, "sha256": common.sha256(data),
                    "bytes": len(data), "complete": error is None,
                    "sample_rate": format_[0], "channels": format_[1], "duration_seconds": seconds}
    streaming = getattr(voice, "streaming", "unspecified")
    return {"status": "ok" if error is None else "failed", "error": error,
            "measurement_scope": "tts_stage_only_native_pcm_before_transport_or_playback",
            "started_monotonic_ns": started, "ended_monotonic_ns": ended,
            "first_native_chunk_ms": None if first is None else (first-started)/1e6,
            "total_synthesis_ms": elapsed*1000, "output_seconds": seconds,
            "rtf_output": elapsed/seconds if seconds and error is None else None,
            "streaming": streaming, "native_audio_streaming": streaming == "native_audio_chunks",
            "first_chunk_scope": "adapter yield; for full_utterance backend this is the completed waveform",
            "chunks": chunks, "artifact": artifact, "end_to_end_latency_ms": None,
            "real_audio_path_verified": False}


class GpuEvidence:
    """Observed device peaks only, including other processes; never pooled VRAM."""
    def __init__(self, emit):
        self.emit, self.lock = emit, threading.Lock()
        self.current = None
        self.phase_start = 0
        self.peaks, self.all_peaks = {}, {}

    @staticmethod
    def _add(peaks, device):
        key = device["uuid"]
        current = peaks.setdefault(key, {"uuid": key, "index": device.get("index"),
                  "memory_total_mib": device.get("memory_total_mib"),
                  "observed_max_memory_used_mib": None, "observed_max_utilization_percent": None,
                  "sample_count": 0})
        current["sample_count"] += 1
        for source, target in (("memory_used_mib", "observed_max_memory_used_mib"),
                               ("utilization_gpu_percent", "observed_max_utilization_percent")):
            value = device.get(source)
            if value is not None:
                current[target] = value if current[target] is None else max(current[target], value)

    def sample(self, sample):
        with self.lock:
            label = self.current
            for device in sample.get("devices", []):
                self._add(self.all_peaks, device)
                if label is not None and sample["sample_start_monotonic_ns"] >= self.phase_start:
                    self._add(self.peaks, device)
        self.emit("gpu_sample", phase_hint=label, **sample)

    def begin(self, name):
        with self.lock:
            self.current, self.phase_start, self.peaks = name, time.monotonic_ns(), {}

    def finish(self):
        with self.lock:
            result = list(self.peaks.values())
            self.current = None
        return result


def run(args):
    out = Path(args.out).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=False)
    log = common.JsonlWriter(out / "measurements.jsonl")

    def emit(event, **fields):
        log.emit(event, schema=SCHEMA, **fields)

    failed = False
    try:
        emit("run_start", measurement_scope="tts_stage_only", end_to_end_latency_ms=None,
             real_audio_path_verified=False, acceptance_status="not_evaluated",
             cold_definition="first inference after load; local weight hash scan precedes load and warms file cache; CUDA context uncontrolled",
             gpu_scope="sampled whole-device values include other processes; peaks between samples may be missed",
             native_call_timeout="not_enforced; externally killed runs have no completed run_end",
             warmup_runs=args.warmup, repetitions=args.repetitions)
        config_hash, config, approval = load_config(Path(args.config), args.voice)
        text_hash, texts = load_texts(Path(args.texts))
        model_inventory = inventory(Path(config["model_path"]))
        from .backends import TTS_TYPES  # imports model packages only when constructing a selected adapter
        kind = config["backend"]
        emit("inputs", config_sha256=config_hash, text_manifest_sha256=text_hash,
             backend=kind, inventory=model_inventory, voice_prompt_approval=approval,
             voice_mode="operator_approved_fixed_prompt" if approval else "packaged_voice_or_default_conditioning",
             packages=package_versions(include_all=True), hardware=probe_hardware(False),
             prosody_input_kind="fixed_text_test_hints_not_audio_extracted")
        gpu = GpuEvidence(emit)
        with GpuSampler(gpu.sample, args.gpu_interval) as sampler:
            gpu.begin("model_load")
            started = time.monotonic_ns()
            try:
                voice = TTS_TYPES[kind](config)
            except Exception as exc:
                failed = True
                emit("model_load", status="failed", elapsed_ms=(time.monotonic_ns()-started)/1e6,
                     error=failure(exc), observed_gpu_peaks=gpu.finish())
            else:
                emit("model_load", status="ok", elapsed_ms=(time.monotonic_ns()-started)/1e6,
                     observed_gpu_peaks=gpu.finish(), streaming=voice.streaming,
                     supported_languages=sorted(voice.languages),
                     model_revision=getattr(voice, "model_revision", None))
                eligible = [entry for entry in texts if entry["language"] in voice.languages]
                for entry in texts:
                    if entry not in eligible:
                        emit("text_skipped", text_id=entry["id"], language=entry["language"],
                             reason="language_not_supported_by_loaded_backend")
                if not eligible:
                    raise ValueError("no text language is supported by this loaded backend")
                schedule = [("cold_first_inference", 0, eligible[0])]
                schedule += [("warmup", i, eligible[0]) for i in range(args.warmup)]
                schedule += [("warm", repeat, entry) for repeat in range(args.repetitions) for entry in eligible]
                timings, rtfs = [], []
                for phase, repeat, entry in schedule:
                    name = f"{phase}-{repeat}-{entry['id']}"
                    emit("measurement_start", measurement_id=name, text_id=entry["id"], phase=phase)
                    gpu.begin(name)
                    measured = measure_tts(voice, entry, out / (name + ".wav"))
                    measured["observed_gpu_peaks"] = gpu.finish()
                    emit("measurement", measurement_id=name, text_id=entry["id"], text_sha256=entry["sha256"],
                         language=entry["language"], phase=phase, repetition=repeat, **measured)
                    if measured["status"] != "ok":
                        failed = True
                        break  # Do not continue after a possibly poisoned CUDA context.
                    if phase == "warm":
                        timings.append(measured["first_native_chunk_ms"])
                        rtfs.append(measured["rtf_output"])
                emit("summary", complete=not failed, warm_count=len(timings),
                     expected_warm_count=len(eligible)*args.repetitions,
                     first_native_chunk_ms_p50=common.percentile_nearest_rank(timings, 50),
                     first_native_chunk_ms_p95=common.percentile_nearest_rank(timings, 95),
                     rtf_output_p50=common.percentile_nearest_rank(rtfs, 50),
                     rtf_output_p95=common.percentile_nearest_rank(rtfs, 95),
                     small_sample_warning=len(timings) < 20, end_to_end_latency_ms=None)
        emit("gpu_summary", devices=list(gpu.all_peaks.values()),
             memory_pooling_assumed=False, sampling_error=sampler.failure)
        if sampler.failure:
            failed = True
    except BaseException as exc:
        failed = True
        emit("run_error", error=failure(exc))
    finally:
        emit("run_end", completed=not failed, acceptance_status="not_evaluated")
        log.close()
    return 1 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, help="existing local TTS service/adapter JSON")
    parser.add_argument("--voice", choices=("ru", "uk", "en"), help="voice entry when using a service config")
    parser.add_argument("--texts", required=True, help="hashed licensed text manifest")
    parser.add_argument("--out", required=True, help="NEW output directory; never overwritten")
    parser.add_argument("--warmup", type=int, default=1)
    parser.add_argument("--repetitions", type=int, default=3)
    parser.add_argument("--gpu-interval", type=float, default=.25)
    args = parser.parse_args(argv)
    if not 0 <= args.warmup <= 3 or not 1 <= args.repetitions <= 5 or not .1 <= args.gpu_interval <= 10:
        parser.error("warmup 0..3, repetitions 1..5, GPU interval .1..10 seconds")
    return run(args)


if __name__ == "__main__":
    raise SystemExit(main())
