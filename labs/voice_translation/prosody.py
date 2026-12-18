"""Measured acoustic sidecar; no emotion or speaker-identity inference claims."""
from __future__ import annotations

import math
import re

import numpy as np
from scipy.signal import correlate, find_peaks

from .audio import PCMFrame, resample_frame


def extract_prosody(frame: PCMFrame, *, text: str | None = None) -> dict:
    """Extract relative pitch/energy and pauses from a bounded source segment.

    Pitch is an autocorrelation estimate, not a neural prosody model. Whisper,
    silence and unreliable estimates remain null. No voice embedding/reference
    is extracted, even when a caller has separately collected voice consent.
    """
    if text is not None and (not isinstance(text, str) or len(text) > 10000):
        raise ValueError("invalid optional source transcript")
    analysis = resample_frame(frame, 16000, mono=True)
    samples = analysis.samples().astype(np.float64)
    step, window = 320, 640
    rms_values, pitches, probabilities, offsets = [], [], [], []
    for offset in range(0, len(samples), step):
        short = samples[offset:offset + step]
        rms = float(np.sqrt(np.mean(short * short)))
        rms_values.append(rms)
        offsets.append(round(offset / 16, 3))
        pitch, probability = None, 0.0
        x = samples[offset:offset + window]
        if len(x) == window and rms >= 0.001:
            x = x - x.mean()
            energy = float(np.dot(x, x))
            if energy > 1e-10:
                ac = correlate(x, x, mode="full", method="fft")[window - 1:]
                # Normalize overlap energy so low pitches are not penalized by
                # their longer lag. Limit to 70..500 Hz.
                lo, hi = 32, 229
                lags = np.arange(lo, hi)
                squares = np.concatenate(([0.0], np.cumsum(x * x)))
                norms = np.sqrt(np.maximum(0, squares[window - lags] *
                                           (squares[window] - squares[lags])))
                scores = ac[lo:hi] / np.maximum(norms, 1e-12)
                peaks, _ = find_peaks(scores)
                if len(peaks):
                    best = float(np.max(scores[peaks]))
                    candidates = [p for p in peaks if scores[p] >= max(0.65, best * 0.9)]
                    if candidates:
                        chosen = candidates[0]
                        probability = float(np.clip(scores[chosen], 0, 1))
                        pitch = 16000.0 / (lo + int(chosen))
        pitches.append(pitch)
        probabilities.append(round(probability, 4))
    rms_array = np.array(rms_values)
    noise = min(0.002, float(np.quantile(rms_array, 0.1)))
    activity = rms_array >= max(0.0008, noise * 2.0)
    energy_reference = float(np.median(rms_array[activity])) if activity.any() else None
    energy_relative = [round(20 * math.log10(max(rms, 1e-9) / energy_reference), 3)
                       if energy_reference is not None and active else None
                       for rms, active in zip(rms_values, activity)]
    reliable = [pitch for pitch in pitches if pitch is not None]
    pitch_reference = float(np.median(reliable)) if reliable else None
    relative = [round(12 * math.log2(p / pitch_reference), 3)
                if p is not None else None for p in pitches]
    pauses, start = [], None
    duration_ms = frame.duration_s * 1000
    for index, active in enumerate(activity):
        if not active and start is None:
            start = offsets[index]
        if active and start is not None:
            if offsets[index] - start >= 40:
                pauses.append([start, offsets[index]])
            start = None
    if start is not None and duration_ms - start >= 40:
        pauses.append([start, round(duration_ms, 3)])
    transcript = (text or "").rstrip()
    ending = transcript[-2:]
    boundary = ("question_exclamation" if "?" in ending and "!" in ending else
                "question" if ending.endswith("?") else
                "exclamation" if ending.endswith("!") else "unknown")
    words = re.findall(r"\w+", transcript, flags=re.UNICODE) if transcript else []
    return {
        "schema": "emergmesh.prosody.v1",
        "source_span_frames": [frame.source_start_frame, frame.source_start_frame + frame.source_frame_count],
        "source_sample_rate": frame.source_sample_rate,
        "source_duration_ms": round(duration_ms, 3),
        "frame_offsets_ms": offsets,
        "f0_relative_semitones": relative,
        "voiced_probability": None,
        "voicing_confidence": probabilities,
        "energy_db_relative": energy_relative,
        "pause_spans_ms": pauses,
        "speech_rate": {"words_per_second": round(len(words) / frame.duration_s, 3) if words else None,
                        "activity_fraction": round(float(np.mean(activity)), 4),
                        "basis": "source_transcript_and_duration" if words else "energy_activity_only"},
        "boundary_type": boundary,
        "boundary_basis": "transcript_punctuation" if boundary != "unknown" else "unknown",
        "emotion_probabilities": {},
        "emphasis_spans": [],
        "speaker_embedding": None,
        "voice_consent_id": None,
        "methods": {"pitch": "autocorrelation_estimate", "activity": "energy_estimate",
                    "voicing_confidence": "normalized_correlation_not_calibrated_probability"},
        "unsupported": ["emotion_inference", "word_aligned_emphasis", "speaker_identity_transfer"],
    }
