"""VM105: same bounded natural input for resident legacy S2ST and one local ASR.

Inspected legacy API: raw PCM16 WAV POST /translate, 0.25..12 seconds;
8766 synthesizes rus, 8767 synthesizes eng, complete WAV response after generate.
This client restricts inputs to <=6 seconds and only addresses loopback ports.
All legacy requests finish before Faster-Whisper is imported/loaded. No service
is stopped, restarted or reconfigured. Use old-only then fw-only for an
operator-controlled change in contention between separate evidence runs.

Legacy HTTP S2ST-stage timing and new ASR-only timing have different scope.
No voice-to-voice speedup ratio, playback latency or E2E result is inferred.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import io
import json
from pathlib import Path
import time
import urllib.error
import urllib.request
import wave

from . import benchmark as common
from .hardware_probe import GpuSampler, package_versions, probe_hardware
from .tts_benchmark import GpuEvidence, failure

SCHEMA = "emergmesh.legacy-comparison.v1"
MAX_RESPONSE = 4_000_000
RATE = 16000
MIN_FRAMES = RATE // 4
MAX_CASES = 256


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def wav_bytes(pcm):
    out = io.BytesIO()
    with wave.open(out, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(RATE)
        writer.writeframes(pcm)
    return out.getvalue()


def chunk_ranges(frames, max_frames, all_chunks=False):
    if frames < MIN_FRAMES or not MIN_FRAMES <= max_frames <= RATE * 6:
        raise ValueError("legacy cases must contain 0.25..6 seconds")
    if not all_chunks:
        return [(0, min(frames, max_frames))]
    ranges, start = [], 0
    while frames-start > max_frames:
        count = max_frames
        remainder = frames-start-count
        if 0 < remainder < MIN_FRAMES:
            count -= MIN_FRAMES-remainder
        if count < MIN_FRAMES:
            raise ValueError("cannot partition within legacy minimum/maximum duration")
        ranges.append((start, start+count))
        start += count
    ranges.append((start, frames))
    return ranges


@dataclass
class Case:
    identifier: str
    wav: bytes
    sample: common.Sample
    provenance: dict


def prepare_cases(manifest, max_seconds=6., all_chunks=False, max_cases=MAX_CASES):
    import numpy as np
    digest, samples = common.load_corpus(Path(manifest))
    cases = []
    for source in samples:
        # Both routes receive exactly this PCM16 canonical copy. FW receives a
        # float32 decode of THESE bytes, not a higher-precision alternate input.
        canonical_pcm = np.rint(np.clip(source.audio_16k, -1, 32767/32768)*32768).astype("<i2").tobytes()
        length = len(canonical_pcm)//2
        for index, (start, end) in enumerate(chunk_ranges(length, int(max_seconds*RATE), all_chunks)):
            if len(cases) >= max_cases:
                return digest, cases
            data = canonical_pcm[start*2:end*2]
            wav = wav_bytes(data)
            values = np.frombuffer(data, dtype="<i2").astype(np.float32)/32768
            values.setflags(write=False)
            metadata = dict(source.metadata)
            full = start == 0 and end == length
            original_reference = metadata["reference"]
            metadata.update(sha256=common.sha256(wav), reference=original_reference if full else "")
            target = "ru" if metadata["language"] == "en" else "en"
            if metadata["language"] not in ("ru", "uk", "en"):
                raise ValueError("this baseline mapping only covers ru/uk/en source languages")
            identifier = f"{metadata['id']}-c{index:03d}"
            prepared = common.Sample(metadata, common.WavInfo(RATE, 1, 2, end-start), values,
                                     common.sha256(values.astype("<f4", copy=False).tobytes()))
            cases.append(Case(identifier, wav, prepared, {
                "sample_id": metadata["id"], "case_id": identifier,
                "source_language": metadata["language"], "legacy_target_language": target,
                "legacy_direction": f"{metadata['language']}->{target}",
                "original_manifest_direction": source.metadata["direction"],
                "original_wav_sha256": source.metadata["sha256"],
                "input_wav_sha256": common.sha256(wav),
                "input_pcm_sha256": common.sha256(data),
                "inference_pcm_f32le_sha256": prepared.inference_sha256,
                "canonical_start_frame": start, "canonical_end_frame": end,
                "canonical_rate": RATE, "input_seconds": (end-start)/RATE,
                "original_seconds": source.info.seconds,
                "complete_original_clip": full,
                "reference_scope": "complete_original_clip" if full else "full_clip_reference_not_time_aligned_to_chunk",
                "full_clip_reference": original_reference,
                "reference_sha256": source.metadata["reference_sha256"],
                "consent": source.metadata["consent"],
            }))
    return digest, cases


def legacy_health(opener, port, target):
    with opener.open(f"http://127.0.0.1:{port}/health", timeout=5) as response:
        raw = response.read(4097)
    if len(raw) > 4096:
        raise ValueError("oversized legacy health response")
    result = json.loads(raw)
    if not isinstance(result, dict) or result.get("ready") is not True or result.get("target") != target:
        raise ValueError("legacy worker is not ready or has an unexpected target")
    return result


def measure_legacy(opener, port, case, destination, timeout):
    request = urllib.request.Request(f"http://127.0.0.1:{port}/translate", data=case.wav,
                                     headers={"Content-Type": "audio/wav"}, method="POST")
    started = time.monotonic_ns()
    first_response, output, error = None, None, None
    possible_running = False
    try:
        with opener.open(request, timeout=timeout) as response:
            first_response = time.monotonic_ns()
            if response.headers.get_content_type() not in ("audio/wav", "audio/x-wav"):
                raise ValueError("legacy response is not a WAV")
            raw = response.read(MAX_RESPONSE+1)
        ended = time.monotonic_ns()
        if len(raw) > MAX_RESPONSE:
            raise ValueError("legacy output exceeds response budget")
        info, pcm = common.inspect_wav(raw, 60)
        if info.sample_rate != RATE or info.channels != 1 or info.sample_width != 2:
            raise ValueError("legacy output differs from inspected 16k mono PCM16 API")
        with Path(destination).open("xb") as handle:
            handle.write(raw)
        output = {"path": str(Path(destination).name), "sha256": common.sha256(raw),
                  "pcm_sha256": common.sha256(pcm), "sample_rate": info.sample_rate,
                  "channels": info.channels, "frames": info.frames, "seconds": info.seconds}
    except Exception as exc:
        ended = time.monotonic_ns()
        error = failure(exc)
        if isinstance(exc, urllib.error.HTTPError):
            error["http_status"] = exc.code
            error["server_error"] = exc.read(2048).decode("utf-8", "replace")
        else:
            # A client timeout does not cancel the old worker's GPU generation.
            possible_running = first_response is None
    elapsed = (ended-started)/1e9
    return {"status": "ok" if error is None else "failed", "error": error,
            "measurement_scope": "loopback_HTTP_complete_legacy_S2ST_stage",
            "started_monotonic_ns": started, "ended_monotonic_ns": ended,
            "http_first_response_ms": None if first_response is None else (first_response-started)/1e6,
            "http_complete_response_ms": elapsed*1000,
            "http_stage_rtf_input": elapsed/case.sample.info.seconds if error is None else None,
            "server_model_compute_ms": None, "native_audio_streaming": False,
            "legacy_worker_may_still_be_running": possible_running, "artifact": output,
            "end_to_end_latency_ms": None, "first_playback_ms": None,
            "real_audio_path_verified": False}


def run(args):
    out = Path(args.out).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=False)
    (out / "inputs").mkdir()
    (out / "legacy").mkdir()
    log = common.JsonlWriter(out / "measurements.jsonl")

    def emit(event, **fields):
        log.emit(event, schema=SCHEMA, **fields)

    failed = False
    try:
        emit("run_start", mode=args.mode, end_to_end_latency_ms=None, real_audio_path_verified=False,
             max_input_seconds=args.max_seconds, all_chunks=args.all_chunks,
             repetitions=args.repetitions, legacy_revision_from_inspected_source="ecf60d4",
             legacy_revision_runtime_hash_verified=False,
             scope_note="legacy complete S2ST HTTP versus new ASR only; no direct speedup ratio",
             baseline_contention="old resident workers remain running; this script never changes services",
             preprocessing="shared mono16k PCM16 copy for both routes; no lossy transcoding",
             packages=package_versions(include_all=True), hardware=probe_hardware(False))
        manifest_hash, cases = prepare_cases(args.manifest, args.max_seconds, args.all_chunks, args.max_cases)
        emit("corpus", manifest_sha256=manifest_hash, case_count=len(cases),
             input_seconds=sum(case.sample.info.seconds for case in cases))
        for case in cases:
            source_path = out / "inputs" / (case.identifier + ".wav")
            source_path.write_bytes(case.wav)
            emit("input_case", source_artifact=str(source_path.relative_to(out)), **case.provenance)
        gpu = GpuEvidence(emit)
        with GpuSampler(gpu.sample, args.gpu_interval) as sampler:
            if args.mode in ("both", "old-only"):
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
                ports = {"ru": args.rus_port, "en": args.eng_port}
                for language in sorted({c.provenance["legacy_target_language"] for c in cases}):
                    health = legacy_health(opener, ports[language], {"ru": "rus", "en": "eng"}[language])
                    emit("legacy_health", language=language, port=ports[language], response=health)
                for repetition in range(args.repetitions):
                    for case in cases:
                        name = f"legacy-r{repetition}-{case.identifier}"
                        emit("measurement_start", measurement_id=name, backend="legacy_seamless_m4t")
                        gpu.begin(name)
                        result = measure_legacy(opener, ports[case.provenance["legacy_target_language"]],
                                                case, out / "legacy" / (name + ".wav"), args.http_timeout)
                        if result["artifact"]:
                            result["artifact"]["path"] = "legacy/" + result["artifact"]["path"]
                        emit("legacy_measurement", case_id=case.identifier, repetition=repetition,
                             input_wav_sha256=case.provenance["input_wav_sha256"],
                             resident_worker_warm_state="uncontrolled", observed_gpu_peaks=gpu.finish(), **result)
                        if result["status"] != "ok":
                            raise RuntimeError("legacy request failed; stop before new GPU work because worker state may be uncertain")
                emit("legacy_baseline_complete", measured_count=len(cases)*args.repetitions)
            if args.mode in ("both", "fw-only"):
                # This is deliberately AFTER all old requests. Only one FW model
                # object is created, and no background inference jobs are started.
                label, model_path = common.resolve_model("existing_small=" + args.fw_model)
                emit("asr_inventory", model=label, inventory=common.model_inventory(model_path))
                from faster_whisper import WhisperModel
                gpu.begin("fw_model_load")
                started = time.monotonic_ns()
                try:
                    model = WhisperModel(str(model_path), device="cuda", device_index=args.device_index,
                                         compute_type="int8_float32", cpu_threads=4, num_workers=1,
                                         local_files_only=True)
                except Exception as exc:
                    emit("asr_model_load", status="failed", error=failure(exc),
                         elapsed_ms=(time.monotonic_ns()-started)/1e6, observed_gpu_peaks=gpu.finish())
                    raise
                emit("asr_model_load", status="ok", elapsed_ms=(time.monotonic_ns()-started)/1e6,
                     observed_gpu_peaks=gpu.finish(), model_path=str(model_path),
                     runtime_device_index=args.device_index, compute_type="int8_float32",
                     file_cache="warmed_by_preceding_weight_hash_inventory")
                options = {"task": "transcribe", "beam_size": 1, "temperature": 0.,
                           "multilingual": True, "condition_on_previous_text": False,
                           "word_timestamps": True, "vad_filter": False, "max_new_tokens": 384}
                schedule = [("first_inference_after_load", 0, cases[0])]
                schedule += [("resident", repeat, case) for repeat in range(args.repetitions) for case in cases]
                for phase, repeat, case in schedule:
                    name = f"fw-{phase}-{repeat}-{case.identifier}"
                    emit("measurement_start", measurement_id=name, backend="faster_whisper_small")
                    gpu.begin(name)
                    try:
                        measured = common.measure_transcription(model, case.sample, options)
                    except Exception as exc:
                        emit("asr_measurement", status="failed", case_id=case.identifier,
                             phase=phase, error=failure(exc), observed_gpu_peaks=gpu.finish())
                        raise
                    if not case.provenance["complete_original_clip"]:
                        measured["quality"] = {"wer": None, "cer": None,
                                               "reason": "chunk_has_no_time_aligned_reference_transcript"}
                    emit("asr_measurement", status="ok", case_id=case.identifier, phase=phase,
                         repetition=repeat, observed_gpu_peaks=gpu.finish(), options=options, **measured)
                del model
            emit("gpu_summary", devices=list(gpu.all_peaks.values()), memory_pooling_assumed=False,
                 scope="sampled whole-device peaks including other processes; exact peak may be missed")
        if sampler.failure:
            raise RuntimeError("GPU sampling failed: " + sampler.failure)
    except BaseException as exc:
        failed = True
        emit("run_error", error=failure(exc))
    finally:
        emit("run_end", completed=not failed, acceptance_status="not_evaluated",
             end_to_end_latency_ms=None, real_audio_path_verified=False)
        log.close()
    return 1 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", default="/opt/emergmesh-speech/r02/corpus_fleurs/manifest.json")
    parser.add_argument("--fw-model", default="/opt/emergmesh-speech/models/models--Systran--faster-whisper-small")
    parser.add_argument("--out", required=True, help="NEW directory for audio and measurements")
    parser.add_argument("--mode", choices=("both", "old-only", "fw-only"), default="both")
    parser.add_argument("--max-seconds", type=float, default=6.)
    parser.add_argument("--all-chunks", action="store_true", help="cover full clips instead of their first bounded chunk")
    parser.add_argument("--max-cases", type=int, default=MAX_CASES)
    parser.add_argument("--repetitions", type=int, default=1)
    parser.add_argument("--device-index", type=int, default=0)
    parser.add_argument("--rus-port", type=int, default=8766)
    parser.add_argument("--eng-port", type=int, default=8767)
    parser.add_argument("--http-timeout", type=float, default=60.)
    parser.add_argument("--gpu-interval", type=float, default=.25)
    args = parser.parse_args(argv)
    if not .25 <= args.max_seconds <= 6 or not 1 <= args.max_cases <= MAX_CASES or not 1 <= args.repetitions <= 3:
        parser.error("seconds .25..6, max cases 1..256, repetitions 1..3")
    if (not 0 <= args.device_index <= 15 or not 1 <= args.rus_port <= 65535
            or not 1 <= args.eng_port <= 65535 or not 1 <= args.http_timeout <= 180
            or not .1 <= args.gpu_interval <= 10):
        parser.error("invalid device, loopback port, timeout or GPU sampling interval")
    return run(args)


if __name__ == "__main__":
    raise SystemExit(main())
