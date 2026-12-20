"""Bounded PCM and analysis copies for the EmergMesh R02 audio route.

PCM is signed little-endian 16 bit. Capture timestamps describe the first
sample on the capture machine's monotonic clock, never a server clock.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, replace
import math
from numbers import Real

import numpy as np
from scipy.signal import resample_poly


SAMPLE_RATES = frozenset((8000, 16000, 22050, 24000, 32000, 44100, 48000))
MAX_FRAME_SECONDS = 30
MAX_PCM_BYTES = 48_000 * 2 * 2 * MAX_FRAME_SECONDS


def finite_number(value: object) -> bool:
    """Accept built-in real numbers representable as finite floats."""
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _format(sample_rate: int, channels: int) -> None:
    if type(sample_rate) is not int or sample_rate not in SAMPLE_RATES:
        raise ValueError("unsupported sample rate; expected a declared rate up to 48 kHz")
    if type(channels) is not int or channels not in (1, 2):
        raise ValueError("expected one or two channels")


def decode_pcm(pcm: bytes, sample_rate: int, channels: int = 1) -> np.ndarray:
    """Return a new float32 array; mono is 1-D, stereo is frames x channels."""
    _format(sample_rate, channels)
    if type(pcm) is not bytes or not pcm or len(pcm) % (2 * channels):
        raise ValueError("expected nonempty, frame-aligned immutable PCM16 bytes")
    if len(pcm) > min(MAX_PCM_BYTES, sample_rate * channels * 2 * MAX_FRAME_SECONDS):
        raise ValueError("PCM frame exceeds duration/byte limit")
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    return samples if channels == 1 else samples.reshape(-1, channels)


def encode_pcm(samples: np.ndarray) -> bytes:
    """Quantize once at the transport edge; never normalize the input level."""
    x = np.asarray(samples)
    if x.dtype.kind not in "biuf":
        raise ValueError("PCM samples must be real-valued numeric data")
    if x.ndim not in (1, 2) or not x.size or (x.ndim == 2 and x.shape[1] not in (1, 2)):
        raise ValueError("expected mono or stereo samples")
    if x.size > MAX_PCM_BYTES // 2 or not np.isfinite(x).all():
        raise ValueError("invalid or oversized samples")
    # Binary16 rounds the positive PCM rail (32767/32768) up to 1.0,
    # which would quantize to 32768 and wrap to negative full scale.
    if x.dtype.kind == "f" and x.dtype.itemsize < 4:
        x = x.astype(np.float32)
    return np.rint(np.clip(x, -1.0, 32767 / 32768) * 32768).astype("<i2").tobytes()


@dataclass(frozen=True, slots=True)
class PCMFrame:
    pcm: bytes
    sample_rate: int
    channels: int
    sequence: int
    capture_monotonic: float
    source_start_frame: int = 0
    speech_onset_monotonic: float | None = None
    source_sample_rate: int | None = None
    source_frame_count: int | None = None

    def __post_init__(self) -> None:
        _format(self.sample_rate, self.channels)
        if type(self.pcm) is not bytes or not self.pcm or len(self.pcm) % (2 * self.channels):
            raise ValueError("invalid PCM16 payload")
        if len(self.pcm) > min(MAX_PCM_BYTES, self.sample_rate * self.channels * 2 * MAX_FRAME_SECONDS):
            raise ValueError("PCM frame exceeds bounds")
        for value in (self.sequence, self.source_start_frame):
            if type(value) is not int or not 0 <= value < 2**63:
                raise ValueError("invalid sequence/sample position")
        for value in (self.capture_monotonic, self.speech_onset_monotonic):
            if value is not None and (not finite_number(value) or value < 0):
                raise ValueError("invalid capture timestamp")
        if self.capture_monotonic is None:
            raise ValueError("first-sample capture timestamp is required")
        if self.speech_onset_monotonic is not None and self.speech_onset_monotonic < self.capture_monotonic:
            raise ValueError("speech onset precedes the source frame")
        if self.source_sample_rate is None:
            object.__setattr__(self, "source_sample_rate", self.sample_rate)
        if self.source_frame_count is None:
            object.__setattr__(self, "source_frame_count", self.frames)
        _format(self.source_sample_rate, self.channels)
        if (type(self.source_frame_count) is not int or not 0 < self.source_frame_count < 2**63
                or self.source_start_frame + self.source_frame_count >= 2**63):
            raise ValueError("invalid source sample span")

    @property
    def frames(self) -> int:
        return len(self.pcm) // (2 * self.channels)

    @property
    def duration_s(self) -> float:
        return self.frames / self.sample_rate

    @property
    def onset_monotonic(self) -> float:
        return self.capture_monotonic if self.speech_onset_monotonic is None else self.speech_onset_monotonic

    def samples(self) -> np.ndarray:
        return decode_pcm(self.pcm, self.sample_rate, self.channels)


def resample_frame(frame: PCMFrame, target_rate: int, *, mono: bool = False) -> PCMFrame:
    """Resample one COMPLETE bounded inference segment, not individual packets.

    The original PCMFrame remains unchanged. Call this after segmentation to
    avoid restarting the polyphase filter at each transport packet boundary.
    source_start_frame remains a position in the original capture stream.
    """
    channels = 1 if mono else frame.channels
    _format(target_rate, channels)
    if frame.sample_rate == target_rate and channels == frame.channels:
        return frame
    samples = frame.samples()
    if mono and frame.channels == 2:
        samples = samples.mean(axis=1)
    if frame.sample_rate != target_rate:
        divisor = math.gcd(frame.sample_rate, target_rate)
        samples = resample_poly(samples, target_rate // divisor,
                                frame.sample_rate // divisor, axis=0)
    return replace(frame, pcm=encode_pcm(samples), sample_rate=target_rate, channels=channels)


@dataclass(frozen=True, slots=True)
class _Block:
    pcm: bytes
    capture: float
    source_start: int
    frames: int
    voiced: bool


class StreamingSegmenter:
    """Adaptive energy baseline with a hard 0.4--1.6 s window bound.

    This is not a neural speech detector and cannot distinguish music from
    speech. It preserves source PCM, including pre-roll and trailing pauses.
    Optional context overlaps carry original sample positions for deduplication.
    The server may use capture timestamps only as metadata.
    """

    def __init__(self, *, target_ms: int = 800, max_ms: int = 1200,
                 pause_ms: int = 180, min_voice_ms: int = 120,
                 preroll_ms: int = 120, context_ms: int = 0,
                 noise_floor: float = 0.0005, threshold_ratio: float = 2.5):
        durations = (target_ms, max_ms, pause_ms, min_voice_ms, preroll_ms, context_ms)
        if any(type(x) is not int or x % 20 for x in durations):
            raise ValueError("segment durations must be integer multiples of 20 ms")
        if not (400 <= target_ms <= max_ms <= 1600 and 20 <= pause_ms < max_ms
                and 20 <= min_voice_ms <= target_ms and 0 <= preroll_ms < target_ms - min_voice_ms
                and 0 <= context_ms <= preroll_ms):
            raise ValueError("invalid segmentation bounds")
        try:
            if not isinstance(noise_floor, Real) or not isinstance(threshold_ratio, Real):
                raise ValueError("expected real scalar thresholds")
            # Capture immutable scalar values; reject arrays and avoid mixing
            # non-float arithmetic with the adaptive floating-point state.
            noise_floor, threshold_ratio = float(noise_floor), float(threshold_ratio)
            valid_threshold = (0 < noise_floor <= 0.05 and
                               1 < threshold_ratio <= 8)
        except (TypeError, ValueError, OverflowError):
            valid_threshold = False
        if not valid_threshold:
            raise ValueError("invalid adaptive threshold")
        self.target_ms, self.max_ms = target_ms, max_ms
        self.pause_ms, self.min_voice_ms = pause_ms, min_voice_ms
        self.preroll_ms, self.context_ms = preroll_ms, context_ms
        self.initial_noise, self.threshold_ratio = noise_floor, threshold_ratio
        self.reset()

    def reset(self) -> None:
        self.noise_floor = self.initial_noise
        self._format = None
        self._pending = b""
        self._pending_capture = 0.0
        self._pending_source = 0
        self._capture_anchor = 0.0
        self._source_anchor = 0
        self._previous_sequence = None
        self._expected_source = None
        self._pre = deque(maxlen=self.preroll_ms // 20)
        self._active: list[_Block] = []
        self._active_frames = self._voiced_frames = self._quiet_frames = 0
        self._onset = None
        self._output_sequence = 0
        self._continuing = False

    def _emit(self, *, context: bool = False) -> PCMFrame | None:
        rate, channels = self._format
        out = None
        minimum_met = self._voiced_frames >= round(rate * self.min_voice_ms / 1000)
        if self._active and (minimum_met or (self._continuing and self._voiced_frames > 0)):
            first = self._active[0]
            out = PCMFrame(b"".join(x.pcm for x in self._active), rate, channels,
                           self._output_sequence, first.capture, first.source_start, self._onset)
            self._output_sequence += 1
        overlap = list(self._active[-(self.context_ms // 20):]) if context and self.context_ms else []
        self._pre.clear()
        self._pre.extend(overlap)
        self._active = []
        self._active_frames = self._voiced_frames = self._quiet_frames = 0
        self._onset = None
        # A forced window boundary must not erase a short final syllable.
        self._continuing = bool(context and out is not None)
        return out

    def _consume(self, pcm: bytes, capture: float, source_start: int) -> PCMFrame | None:
        rate, channels = self._format
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(samples * samples)))
        threshold = max(0.0008, self.noise_floor * self.threshold_ratio)
        loud = rms >= threshold
        frames = len(pcm) // (2 * channels)
        block = _Block(pcm, capture, source_start, frames, loud)
        if not self._active and not loud:
            # Only quiet observations update the floor; no speech-level AGC.
            self.noise_floor = min(0.02, max(0.00005, self.noise_floor * 0.98 + rms * 0.02))
            self._quiet_frames += frames
            if self._quiet_frames * 1000 / rate >= self.pause_ms:
                self._continuing = False
            self._pre.append(block)
            return None
        if not self._active:
            self._active = list(self._pre)
            self._active_frames = sum(x.frames for x in self._active)
            self._pre.clear()
            self._onset = capture
        self._active.append(block)
        self._active_frames += frames
        if loud:
            self._voiced_frames += frames
            self._quiet_frames = 0
        else:
            self._quiet_frames += frames
        duration_ms = self._active_frames * 1000 / rate
        quiet_ms = self._quiet_frames * 1000 / rate
        if quiet_ms >= self.pause_ms or (duration_ms >= self.target_ms and quiet_ms >= 60):
            return self._emit()
        if duration_ms >= self.max_ms:
            return self._emit(context=True)
        return None

    def feed(self, frame: PCMFrame) -> list[PCMFrame]:
        if frame.source_sample_rate != frame.sample_rate or frame.source_frame_count != frame.frames:
            raise ValueError("segment original capture PCM before making a model-specific copy")
        if self._format is None:
            self._format = (frame.sample_rate, frame.channels)
            self._capture_anchor = frame.capture_monotonic
            self._source_anchor = frame.source_start_frame
        if self._format != (frame.sample_rate, frame.channels):
            raise ValueError("sample format changed; reset the segmenter first")
        if self._previous_sequence is not None and frame.sequence != self._previous_sequence + 1:
            raise ValueError("input sequence discontinuity; reset the segmenter first")
        if self._expected_source is not None and frame.source_start_frame != self._expected_source:
            raise ValueError("source sample discontinuity; reset the segmenter first")
        self._previous_sequence = frame.sequence
        self._expected_source = frame.source_start_frame + frame.frames
        if not self._pending:
            self._pending_source = frame.source_start_frame
        data = self._pending + frame.pcm
        rate, channels = self._format
        step_frames = rate // 50
        step_bytes = step_frames * channels * 2
        whole = len(data) // step_bytes
        out = []
        for index in range(whole):
            packet = data[index * step_bytes:(index + 1) * step_bytes]
            source_start = self._pending_source + index * step_frames
            # One origin timestamp plus integer samples avoids accumulating
            # float 20 ms increments when transport packets are not aligned.
            captured = self._capture_anchor + (source_start - self._source_anchor) / rate
            emitted = self._consume(packet, captured, source_start)
            if emitted is not None:
                out.append(emitted)
        consumed_frames = whole * step_frames
        self._pending = data[whole * step_bytes:]
        self._pending_source += consumed_frames
        self._pending_capture = self._capture_anchor + (self._pending_source - self._source_anchor) / rate
        return out

    def flush(self) -> list[PCMFrame]:
        if self._format is None:
            return []
        out = []
        if self._pending:
            emitted = self._consume(self._pending, self._pending_capture, self._pending_source)
            self._pending = b""
            if emitted is not None:
                out.append(emitted)
        emitted = self._emit()
        if emitted is not None:
            out.append(emitted)
        return out


class AdaptiveNoiseSuppressor:
    """Optional gentle energy attenuation baseline, NOT AEC or neural denoise.

    Gain changes continuously within each frame and attenuation is bounded at
    6 dB by default. It must be applied to the inference copy, never Original.
    """

    def __init__(self, *, max_attenuation_db: float = 6.0):
        try:
            valid = math.isfinite(max_attenuation_db) and 0 <= max_attenuation_db <= 12
        except (TypeError, OverflowError, ValueError):
            valid = False
        if not valid:
            raise ValueError("attenuation must be between 0 and 12 dB")
        self.minimum_gain = 10 ** (-max_attenuation_db / 20)
        self.noise_floor = 0.0005
        self.gain = 1.0

    def process(self, frame: PCMFrame) -> PCMFrame:
        x = frame.samples()
        rms = float(np.sqrt(np.mean(x * x)))
        quiet = rms < max(0.001, self.noise_floor * 2)
        if quiet:
            self.noise_floor = max(0.00005, self.noise_floor * 0.98 + rms * 0.02)
        target = self.minimum_gain if quiet else 1.0
        end_gain = self.gain + (target - self.gain) * min(1.0, frame.duration_s / 0.04)
        gains = np.linspace(self.gain, end_gain, frame.frames, dtype=np.float32)
        self.gain = end_gain
        if frame.channels == 2:
            gains = gains[:, None]
        return replace(frame, pcm=encode_pcm(x * gains))
