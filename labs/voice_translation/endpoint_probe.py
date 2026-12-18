"""Bounded, synthetic WASAPI virtual-endpoint probe for EmergMesh R02.

This checks a selected playback endpoint and its loopback. It never opens a
physical microphone, selects a default device, or changes Windows routing.
It is not a speech, translation, model-quality, or mouth-to-ear acceptance test.

Dependencies: numpy, scipy; soundcard is imported only by the hardware worker.
The legacy control is a simulated 48 -> 16 -> 48 kHz resampling of the *whole*
signal. It is not a recording from the old neural translator.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import threading
import time
import wave

import numpy as np
from scipy import signal


RATE = 48000
MAX_PEAK = 0.08
SIGNAL_SECONDS = 1.2
LEAD_SECONDS = 0.25
GAP_SECONDS = 0.25
TAIL_SECONDS = 0.25
RECORD_SECONDS = 3.7
SCHEMA = "emergmesh.virtual-endpoint-probe.v1"


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def make_signal():
    t = np.arange(round(RATE * SIGNAL_SECONDS), dtype=np.float64) / RATE
    audio = 0.35 * signal.chirp(t, 350, SIGNAL_SECONDS, 19000, method="linear")
    for hz in (1000, 3000, 6000, 10000, 14000, 18000):
        audio += 0.11 * np.sin(2 * np.pi * hz * t)
    fade = round(0.03 * RATE)
    envelope = np.ones(len(audio))
    envelope[:fade] = np.sin(np.linspace(0, np.pi / 2, fade)) ** 2
    envelope[-fade:] = envelope[:fade][::-1]
    audio *= envelope
    audio *= MAX_PEAK / np.max(np.abs(audio))
    return audio.astype(np.float32)


def legacy_resampling_control(audio):
    """Explicit comparison control, not a reconstruction of an entire R01 run."""
    down = signal.resample_poly(np.asarray(audio, dtype=np.float64), 1, 3)
    return signal.resample_poly(down, 3, 1)[:len(audio)].astype(np.float32)


def make_plan():
    source = make_signal()
    control = legacy_resampling_control(source)
    # Resampling can overshoot. Preserve source/control relative levels, but
    # bound the entire generated sequence to the same conservative peak.
    peak = max(float(np.max(np.abs(source))), float(np.max(np.abs(control))))
    scale = min(1.0, MAX_PEAK / peak)
    source = (source * scale).astype(np.float32)
    control = (control * scale).astype(np.float32)
    lead = np.zeros(round(RATE * LEAD_SECONDS), dtype=np.float32)
    gap = np.zeros(round(RATE * GAP_SECONDS), dtype=np.float32)
    tail = np.zeros(round(RATE * TAIL_SECONDS), dtype=np.float32)
    sequence = np.concatenate((lead, source, gap, control, tail))
    source_start = len(lead)
    control_start = source_start + len(source) + len(gap)
    return source, control, sequence, {
        "pcm48": (source_start, source_start + len(source)),
        "control_48_16_48": (control_start, control_start + len(control)),
    }


def band_power(audio, low, high):
    audio = np.asarray(audio, dtype=np.float64)
    spectrum = np.fft.rfft(audio * np.hanning(len(audio)))
    frequencies = np.fft.rfftfreq(len(audio), 1 / RATE)
    selected = (frequencies >= low) & (frequencies < high)
    return float(np.sum(np.abs(spectrum[selected]) ** 2))


def ratio_db(numerator, denominator):
    return float(10 * np.log10(max(numerator, 1e-30) / max(denominator, 1e-30)))


def spectral_comparison(reference, candidate):
    return {
        "low_band_300_7000_hz_power_change_db": ratio_db(
            band_power(candidate, 300, 7000), band_power(reference, 300, 7000)),
        "high_band_8500_20000_hz_power_change_db": ratio_db(
            band_power(candidate, 8500, 20000), band_power(reference, 8500, 20000)),
        "rms": float(np.sqrt(np.mean(np.asarray(candidate, dtype=np.float64) ** 2))),
        "peak": float(np.max(np.abs(candidate))),
    }


def exact_virtual_endpoint(speakers, microphones, endpoint_id):
    """No fuzzy identifier, name-only selection, default, or physical mic."""
    speaker_matches = [s for s in speakers if s.id == endpoint_id]
    loop_matches = [m for m in microphones if m.id == endpoint_id and m.isloopback]
    if len(speaker_matches) != 1 or len(loop_matches) != 1:
        raise ValueError("exact speaker and its loopback must both be available")
    speaker, loopback = speaker_matches[0], loop_matches[0]
    if not any(term in speaker.name.lower() for term in ("voicemeeter", "vb-audio", "virtual")):
        raise ValueError("probe requires an explicitly identified virtual audio driver")
    if speaker.channels < 2 or loopback.channels < 2:
        raise ValueError("stereo endpoint required; single-channel WASAPI is not used")
    return speaker, loopback


def analyze_capture(capture, source, control, sequence, portions):
    capture = np.asarray(capture, dtype=np.float64)
    if capture.ndim == 1:
        capture = capture[:, None]
    if capture.ndim != 2 or capture.shape[1] < 1:
        raise ValueError("capture must have a sample and channel dimension")
    if len(capture) < len(sequence) or not np.isfinite(capture).all():
        raise ValueError("capture is truncated or contains non-finite samples")
    report = {
        "status": "signal_unverified",
        "sample_rate": RATE,
        "recorded_frames": len(capture),
        "recorded_channels": capture.shape[1],
        "capture_peak": float(np.max(np.abs(capture))),
        "capture_rms": float(np.sqrt(np.mean(capture ** 2))),
        "clip_fraction": float(np.mean(np.abs(capture) >= 0.999)),
        "digital_control": spectral_comparison(source, control),
        "scope": "synthetic virtual-endpoint loopback; no physical listening or V2V proof",
    }
    if report["capture_peak"] < 1e-5:
        report["status"] = "silent"
        return report, {}

    reference = np.asarray(sequence, dtype=np.float64)
    best = None
    for channel in range(capture.shape[1]):
        correlations = signal.correlate(capture[:, channel], reference,
                                        mode="valid", method="fft")
        lag = int(np.argmax(np.abs(correlations)))
        aligned = capture[lag:lag + len(reference), channel]
        norm = float(np.linalg.norm(reference) * np.linalg.norm(aligned))
        correlation = float(np.dot(reference, aligned) / norm) if norm > 0 else 0.0
        if best is None or abs(correlation) > abs(best[0]):
            best = (correlation, lag, channel, aligned)
    correlation, lag, channel, aligned = best
    # The lead is part of the played reference; omit the last 20 ms to avoid
    # filter onset ringing. Existing activity is reported, not called a pass.
    background = capture[:lag + round((LEAD_SECONDS - 0.02) * RATE), channel]
    background_rms = float(np.sqrt(np.mean(background ** 2))) if len(background) else 0.0
    report.update({
        "selected_analysis_channel": channel,
        "normalized_correlation": correlation,
        "sample_alignment_lag_frames": lag,
        "sample_alignment_lag_ms": lag / RATE * 1000,
        "lag_definition": "reference sequence start relative to first recorded sample; not API-to-DAC latency",
        "background_rms": background_rms,
        "background_contamination": background_rms > 0.005,
    })
    clips = {}
    metrics = {}
    for name, (begin, end) in portions.items():
        clips[name] = aligned[begin:end].astype(np.float32)
        expected = source if name == "pcm48" else control
        metrics[name] = spectral_comparison(expected, clips[name])
    report["captured_portions"] = metrics
    report["captured_control_vs_pcm48"] = spectral_comparison(clips["pcm48"], clips["control_48_16_48"])
    if abs(correlation) >= 0.90 and report["clip_fraction"] == 0 and not report["background_contamination"]:
        report["status"] = "synthetic_loopback_verified"
    elif report["background_contamination"]:
        report["status"] = "contaminated"
    return report, clips


def write_wav(path, audio):
    audio = np.asarray(audio)
    channels = 1 if audio.ndim == 1 else audio.shape[1]
    pcm = np.rint(np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(RATE)
        handle.writeframes(pcm.tobytes())
    return {"file": path.name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "sample_rate": RATE, "channels": channels, "frames": len(audio)}


def write_report(directory, report):
    # Each invocation uses a fresh directory; final report is still atomically
    # replaced to avoid mistaking an interrupted JSON write for final evidence.
    temporary = directory / "report.tmp.json"
    temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(directory / "report.json")


def hardware_worker(args):
    import soundcard as sc

    directory = Path(args.output)
    started = utc_now()
    report = {"schema": SCHEMA, "status": "starting", "started_utc": started,
              "endpoint_id": args.endpoint_id, "sample_rate": RATE,
              "maximum_generated_peak": MAX_PEAK, "capture_seconds": RECORD_SECONDS,
              "scope": "synthetic virtual-endpoint loopback; not speech or translation",
              "physical_microphone_used": False, "default_routing_changed": False,
              "actual_old_translator_run": False, "neural_model_used": False}
    write_report(directory, report)
    try:
        speaker, microphone = exact_virtual_endpoint(
            sc.all_speakers(), sc.all_microphones(include_loopback=True), args.endpoint_id)
        report["endpoint"] = {"name": speaker.name, "channels": speaker.channels,
                              "loopback": microphone.isloopback}
        source, control, sequence, portions = make_plan()
        report["artifacts"] = [
            write_wav(directory / "probe_source_pcm48.wav", source),
            write_wav(directory / "probe_control_48_16_48.wav", control),
            write_wav(directory / "probe_playback_sequence.wav", sequence)]
        ready = threading.Event()
        finished = threading.Event()
        shared = {}

        def capture_audio():
            try:
                # Construct and use the WASAPI recorder in the same thread.
                with microphone.recorder(samplerate=RATE, channels=[0, 1], blocksize=480) as recorder:
                    shared["record_called_monotonic_ns"] = time.monotonic_ns()
                    ready.set()
                    shared["capture"] = recorder.record(numframes=round(RECORD_SECONDS * RATE))
                    shared["record_returned_monotonic_ns"] = time.monotonic_ns()
            except BaseException as exc:
                shared["error"] = type(exc).__name__ + ": " + str(exc)
                ready.set()
            finally:
                finished.set()

        thread = threading.Thread(target=capture_audio, daemon=True)
        thread.start()
        if not ready.wait(4):
            raise TimeoutError("loopback recorder did not become ready")
        if "error" in shared:
            raise RuntimeError(shared["error"])
        time.sleep(0.15)
        report["playback_called_monotonic_ns"] = time.monotonic_ns()
        speaker.play(np.column_stack((sequence, sequence)), samplerate=RATE, channels=[0, 1])
        report["playback_returned_monotonic_ns"] = time.monotonic_ns()
        if not finished.wait(RECORD_SECONDS + 2):
            raise TimeoutError("loopback capture did not finish")
        if "error" in shared:
            raise RuntimeError(shared["error"])
        capture = shared["capture"]
        report.update({k: v for k, v in shared.items() if k.endswith("_monotonic_ns")})
        analysis, clips = analyze_capture(capture, source, control, sequence, portions)
        report["analysis"] = analysis
        report["status"] = analysis["status"]
        report["artifacts"].append(write_wav(directory / "probe_loopback_pcm48.wav", capture))
        for name, audio in clips.items():
            report["artifacts"].append(write_wav(directory / ("probe_captured_" + name + ".wav"), audio))
    except Exception as exc:
        report["status"] = "failed"
        report["error"] = {"type": type(exc).__name__, "message": str(exc)}
    report["finished_utc"] = utc_now()
    write_report(directory, report)
    print(json.dumps({"status": report["status"], "report": str(directory / "report.json")}))
    return 0 if report["status"] == "synthetic_loopback_verified" else 2


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint-id", required=True, help="exact virtual speaker ID; never defaults")
    parser.add_argument("--output", type=Path, required=True, help="private local result parent directory")
    parser.add_argument("--timeout", type=float, default=18.0, help="bounded worker wall time, 8..30 seconds")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if not 8 <= args.timeout <= 30:
        parser.error("--timeout must be between 8 and 30 seconds")
    if args.worker:
        return hardware_worker(args)
    directory = args.output.resolve() / (datetime.now(timezone.utc).strftime("run_%Y%m%dT%H%M%S_%fZ"))
    directory.mkdir(parents=True, exist_ok=False)
    report = {"schema": SCHEMA, "started_utc": utc_now(), "status": "starting",
              "scope": "synthetic virtual-endpoint loopback; no translation acceptance"}
    write_report(directory, report)
    command = [sys.executable, str(Path(__file__).resolve()), "--worker", "--endpoint-id", args.endpoint_id,
               "--output", str(directory), "--timeout", str(args.timeout)]
    try:
        process = subprocess.run(command, capture_output=True, text=True, timeout=args.timeout)
        if process.stdout:
            print(process.stdout.strip())
        existing = json.loads((directory / "report.json").read_text(encoding="utf-8"))
        if existing.get("status") == "starting":
            existing.update(status="failed", finished_utc=utc_now(),
                            error={"type": "WorkerFailure", "message": process.stderr[-2000:]})
        existing["worker_exit_code"] = process.returncode
        write_report(directory, existing)
        if not process.stdout:
            print(json.dumps({"status": existing["status"], "report": str(directory / "report.json")}))
        return process.returncode
    except subprocess.TimeoutExpired:
        existing = json.loads((directory / "report.json").read_text(encoding="utf-8"))
        existing.update(status="failed", finished_utc=utc_now(),
                        error={"type": "TimeoutExpired", "message": "hardware worker killed after bounded deadline"})
        write_report(directory, existing)
        print(json.dumps({"status": "failed", "report": str(directory / "report.json")}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
