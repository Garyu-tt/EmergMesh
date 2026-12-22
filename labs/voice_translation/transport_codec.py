"""Negotiated PCM or Opus wire adapter with bounded state and explicit tails.

PCM is byte-for-byte the existing EMV2 protocol. Opus uses one unambiguous
version: EMO3 + the complete original HEADER (EMV2 magic, output rate 48000)
+ !HH(valid_samples, pre_skip) + one 20 ms raw Opus packet. valid_samples is
the useful number of decoded samples/channel *after* pre_skip, not padding.
Only that slice is returned. A final zero drain covers the codec lookahead;
this preserves duration and tail coverage, not bit-identical lossy audio.

Each direction/epoch has separate encoder and decoder state. New epochs drop
old tails. A rendered source_start_frame change flushes the preceding segment
and starts fresh codec/resampler history. Explicit flush finishes a segment;
it must be called at segment_end, before its control message is sent. close
and reset discard pending data; they never play cancelled speech.

Capture is canonical original 48 kHz PCM. Native TTS rates use an optional
soxr.ResampleStream (HQ, float32), retained across all chunks of one segment.
It is flushed exactly once. No packetwise stateless resampling is used.
https://python-soxr.readthedocs.io/en/latest/soxr.html#soxr.ResampleStream

The original HEADER has no independent source_sample_rate field. This wire
version preserves source_start_frame and authoritative AudioPacket.source_frames
in the canonical 48 kHz capture clock; it cannot preserve a separate native
TTS sample rate. Returned rendered source_frame_count uses source_frames when
provided. The waveform sample_rate is always 48000 for Opus.
"""
from __future__ import annotations

from dataclasses import dataclass, field, replace
import importlib
import struct
import threading

from .audio import PCMFrame, decode_pcm, encode_pcm
from .opus import OpusEncoder, OpusDecoder, FRAME_SAMPLES, SAMPLE_RATE, MAX_PACKET_BYTES
from .protocol import (AudioPacket, HEADER, MAGIC as PCM_MAGIC, DIRECTIONS,
                       encode_packet, decode_packet, integer)

MAGIC = b"EMO3"
TRIM = struct.Struct("!HH")
PREFIX_BYTES = len(MAGIC) + HEADER.size + TRIM.size
MAX_WIRE_BYTES = PREFIX_BYTES + MAX_PACKET_BYTES
MAX_SEGMENT_SECONDS = 30
MAX_RESAMPLED_CHUNK = SAMPLE_RATE  # hard allocation/output bound: one second


class CodecUnavailable(RuntimeError):
    pass


def _resampler(rate: int, channels: int):
    try:
        soxr = importlib.import_module("soxr")
    except ImportError as exc:
        raise CodecUnavailable("native-rate Opus TTS needs optional soxr; install it explicitly or select PCM") from exc
    return soxr.ResampleStream(rate, SAMPLE_RATE, channels, dtype="float32", quality="HQ")


@dataclass
class _Segment:
    first: AudioPacket
    resampler: object | None
    encoder: OpusEncoder
    pending: bytearray = field(default_factory=bytearray)
    input_frames: int = 0
    output_frames: int = 0
    emitted_frames: int = 0
    first_encoded: bool = True

    @property
    def channels(self):
        return self.first.frame.channels


@dataclass
class _Direction:
    epoch: int
    segment: _Segment | None = None
    last_input_sequence: int | None = None
    tx_rendered: bool | None = None
    next_wire_sequence: int = 0
    last_rendered_start: int | None = None
    expected_capture_start: int | None = None
    decoder: OpusDecoder | None = None
    last_wire_sequence: int | None = None
    rx_rendered: bool | None = None
    rx_channels: int | None = None
    rx_start: int | None = None
    rx_end: int | None = None
    rx_rendered_metadata: tuple[int, float, float | None] | None = None
    rx_rendered_samples: int = 0

    def close(self):
        if self.segment is not None:
            self.segment.encoder.close()
            self.segment = None
        if self.decoder is not None:
            self.decoder.close()
            self.decoder = None


class WireCodec:
    """One connection's negotiated transport, independently stateful per direction.

    Methods are synchronous; use separate instances for separate connections.
    reset(direction, epoch) selects a newer epoch. Repeating an unused epoch is
    idempotent; an active epoch must advance to fence queued stale packets.
    No library is loaded by the constructor or by the PCM path.
    """

    def __init__(self, codec: str = "pcm_s16le"):
        if codec not in ("pcm_s16le", "opus"):
            raise ValueError("unsupported negotiated codec")
        self.codec = codec
        self._directions: dict[str, _Direction] = {}
        self._lock = threading.RLock()
        self._closed = False

    def _open(self):
        if self._closed:
            raise RuntimeError("wire codec is closed")

    @staticmethod
    def _identity(direction, epoch):
        if direction not in DIRECTIONS:
            raise ValueError("invalid direction")
        integer(epoch, "epoch")

    def _state(self, direction, epoch):
        self._identity(direction, epoch)
        current = self._directions.get(direction)
        if current is not None and epoch < current.epoch:
            raise ValueError("stale codec epoch")
        if current is None or epoch > current.epoch:
            if current is not None:
                current.close()  # discard; never drain cancelled speech
            current = self._directions[direction] = _Direction(epoch)
        return current

    def reset(self, direction: str, epoch: int):
        with self._lock:
            self._open()
            self._identity(direction, epoch)
            if self.codec == "pcm_s16le":
                return
            current = self._directions.get(direction)
            if current is not None and epoch == current.epoch:
                if current.last_input_sequence is not None or current.last_wire_sequence is not None:
                    raise ValueError("advance epoch before resetting an active codec")
                return
            self._state(direction, epoch)

    def close(self):
        with self._lock:
            for state in self._directions.values():
                state.close()
            self._directions.clear()
            self._closed = True

    def __enter__(self):
        self._open()
        return self

    def __exit__(self, *_):
        self.close()

    @staticmethod
    def _new_segment(packet):
        f = packet.frame
        resampler = _resampler(f.sample_rate, f.channels) if f.sample_rate != SAMPLE_RATE else None
        encoder = OpusEncoder(f.channels)
        if not 0 < encoder.lookahead_samples < FRAME_SAMPLES:
            encoder.close()
            raise CodecUnavailable("encoder lookahead cannot fit this 20 ms wire profile")
        return _Segment(packet, resampler, encoder)

    def encode(self, packet: AudioPacket) -> list[bytes]:
        with self._lock:
            self._open()
            # Reuse all existing wire bounds and PCMFrame validation.
            checked = encode_packet(packet)
            if self.codec == "pcm_s16le":
                return [checked]
            if type(packet.rendered) is not bool:
                raise ValueError("rendered must be boolean")
            f = packet.frame
            if not packet.rendered and (f.sample_rate != SAMPLE_RATE
                    or f.source_sample_rate != SAMPLE_RATE or f.source_frame_count != f.frames):
                raise ValueError("Opus capture requires original canonical 48 kHz PCM")
            self._identity(packet.direction, packet.epoch)
            previous = self._directions.get(packet.direction)
            if previous is not None and packet.epoch < previous.epoch:
                raise ValueError("stale codec epoch")
            advancing = previous is None or packet.epoch > previous.epoch
            if not advancing:
                return self._encode_state(previous, packet)
            # Do not discard queued audio until the new epoch's first input
            # has been accepted, including optional dependency/native failures.
            state = _Direction(packet.epoch)
            try:
                result = self._encode_state(state, packet)
            except Exception:
                state.close()
                raise
            if previous is not None:
                previous.close()
            self._directions[packet.direction] = state
            return result

    def _encode_state(self, state, packet):
        f = packet.frame
        if state.tx_rendered is not None and packet.rendered != state.tx_rendered:
            raise ValueError("stream role changed; advance epoch")
        if state.last_input_sequence is not None and f.sequence != state.last_input_sequence + 1:
            raise ValueError("input sequence discontinuity or replay; advance epoch")
        if not packet.rendered and state.expected_capture_start is not None:
            if f.source_start_frame != state.expected_capture_start:
                raise ValueError("capture sample discontinuity; advance epoch")
        old = state.segment
        new_segment = old is None or (packet.rendered and
                       f.source_start_frame != old.first.frame.source_start_frame)
        if packet.rendered and new_segment and state.last_rendered_start is not None:
            if f.source_start_frame <= state.last_rendered_start:
                raise ValueError("rendered segment already finished or replayed")
        if old is not None and packet.rendered != old.first.rendered:
            raise ValueError("stream role changed; advance epoch")
        if not new_segment:
            previous = old.first
            if (f.sample_rate, f.channels, packet.source_frames) != (
                    previous.frame.sample_rate, previous.frame.channels, previous.source_frames):
                raise ValueError("format/source span changed within a continuous segment")
            if packet.rendered and (f.capture_monotonic, f.speech_onset_monotonic) != (
                    previous.frame.capture_monotonic, previous.frame.speech_onset_monotonic):
                raise ValueError("rendered source timestamps changed within a segment")
        if packet.rendered:
            count = f.frames + (0 if new_segment else old.input_frames)
            if count > f.sample_rate * MAX_SEGMENT_SECONDS:
                raise ValueError("rendered segment exceeds 30 seconds")
        result = []
        if new_segment:
            # Resolve optional dependencies before flushing/mutating old audio.
            candidate = self._new_segment(packet)
            try:
                # Validate the new resampler's first output before retiring the old tail.
                converted = self._convert_chunk(candidate, f)
                result.extend(self._flush_state(state))
            except Exception:
                candidate.encoder.close()
                raise
            state.segment = candidate
            if packet.rendered:
                state.last_rendered_start = f.source_start_frame
        else:
            converted = self._convert_chunk(old, f)
        segment = state.segment
        segment.input_frames += f.frames
        segment.output_frames += len(converted) // (2 * f.channels)
        segment.pending.extend(converted)
        result.extend(self._emit_full(state))
        state.last_input_sequence = f.sequence
        state.tx_rendered = packet.rendered
        if not packet.rendered:
            state.expected_capture_start = f.source_start_frame + f.frames
        return result

    def _convert_chunk(self, segment, frame):
        if segment.resampler is None:
            converted = frame.pcm
        else:
            samples = segment.resampler.resample_chunk(
                decode_pcm(frame.pcm, frame.sample_rate, frame.channels), last=False)
            converted = self._resampled_bytes(samples, frame.channels)
        self._check_output_budget(segment, converted)
        return converted

    @staticmethod
    def _check_output_budget(segment, converted):
        # The input limit alone cannot guarantee the receiver's 48 kHz
        # output limit, particularly when an optional resampler misbehaves.
        total = segment.output_frames + len(converted) // (2 * segment.channels)
        if not segment.first.rendered:
            # Capture advances the wire start by the useful samples emitted,
            # but every header retains the first packet's declared source span.
            # Include the final drain in the preflight, even if it is not
            # emitted until flush(), so no unrepresentable tail is buffered.
            first_capacity = FRAME_SAMPLES - segment.encoder.lookahead_samples
            last_offset = (first_capacity + ((total - first_capacity - 1)
                           // FRAME_SAMPLES) * FRAME_SAMPLES
                           if total > first_capacity else 0)
            if segment.first.frame.source_start_frame + last_offset + segment.first.source_frames >= 2**63:
                raise ValueError("invalid declared source span")
            return
        if total > SAMPLE_RATE * MAX_SEGMENT_SECONDS:
            raise ValueError("rendered output exceeds segment duration limit")
        # Rendered wire packets share the same original source start, but
        # their useful PCM count must also fit the decoder's signed span.
        # Predict the largest useful packet (initial delay, then full frames)
        # before touching the wire sequence, pending bytes or encoder.
        first_capacity = FRAME_SAMPLES - segment.encoder.lookahead_samples
        largest = max(min(total, first_capacity),
                      min(FRAME_SAMPLES, max(0, total - first_capacity)))
        if segment.first.frame.source_start_frame + largest >= 2**63:
            raise ValueError("invalid wire source sample span")

    @staticmethod
    def _resampled_bytes(samples, channels):
        if samples.ndim != (1 if channels == 1 else 2) or len(samples) > MAX_RESAMPLED_CHUNK:
            raise ValueError("invalid or oversized streaming resampler result")
        if channels == 2 and samples.shape[1] != channels:
            raise ValueError("streaming resampler channel mismatch")
        return b"" if len(samples) == 0 else encode_pcm(samples)

    def _emit(self, state, pcm, valid, pre_skip):
        s = state.segment
        first = s.first
        f = first.frame
        integer(state.next_wire_sequence, "wire sequence")
        offset = 0 if first.rendered else s.emitted_frames
        captured = f.capture_monotonic + offset / SAMPLE_RATE
        onset = f.speech_onset_monotonic
        if onset is not None and onset < captured:
            onset = None  # HEADER/PCMFrame cannot express an onset before this frame.
        header = HEADER.pack(PCM_MAGIC, int(first.rendered), DIRECTIONS.index(first.direction),
                             f.channels, SAMPLE_RATE, first.epoch, state.next_wire_sequence,
                             f.source_start_frame + offset, first.source_frames, captured,
                             -1. if onset is None else onset)
        raw = s.encoder.encode(pcm)
        wire = MAGIC + header + TRIM.pack(valid, pre_skip) + raw
        state.next_wire_sequence += 1
        s.emitted_frames += valid
        s.first_encoded = False
        return wire

    def _emit_full(self, state):
        s = state.segment
        size = FRAME_SAMPLES * s.channels * 2
        result = []
        while len(s.pending) >= size:
            pre_skip = s.encoder.lookahead_samples if s.first_encoded else 0
            valid = min(FRAME_SAMPLES - pre_skip, s.output_frames - s.emitted_frames)
            if valid <= 0:
                raise RuntimeError("invalid useful-sample accounting")
            pcm = bytes(s.pending[:size])
            del s.pending[:size]
            result.append(self._emit(state, pcm, valid, pre_skip))
        return result

    def _flush_state(self, state):
        s = state.segment
        if s is None:
            return []
        result = []
        if s.resampler is not None:
            np = importlib.import_module("numpy")
            shape = (0,) if s.channels == 1 else (0, s.channels)
            final = s.resampler.resample_chunk(np.empty(shape, dtype=np.float32), last=True)
            converted = self._resampled_bytes(final, s.channels)
            self._check_output_budget(s, converted)
            s.output_frames += len(converted) // (2 * s.channels)
            s.pending.extend(converted)
        result.extend(self._emit_full(state))
        size = FRAME_SAMPLES * s.channels * 2
        # Feed zero padding until all REAL resampled input, including samples
        # held by the native codec lookahead, has appeared in decoder output.
        while s.emitted_frames < s.output_frames:
            pcm = bytes(s.pending)
            s.pending.clear()
            pcm += b"\0" * (size - len(pcm))
            pre_skip = s.encoder.lookahead_samples if s.first_encoded else 0
            valid = min(FRAME_SAMPLES - pre_skip, s.output_frames - s.emitted_frames)
            result.append(self._emit(state, pcm, valid, pre_skip))
        s.encoder.close()
        state.segment = None
        return result

    def flush(self, direction: str, epoch: int) -> list[bytes]:
        with self._lock:
            self._open()
            self._identity(direction, epoch)
            if self.codec == "pcm_s16le":
                return []
            state = self._directions.get(direction)
            # A late producer's old epoch is already cancelled. Never revive it.
            if state is None or state.epoch != epoch:
                return []
            return self._flush_state(state)

    @staticmethod
    def _opus_metadata(data):
        if type(data) is not bytes or not PREFIX_BYTES < len(data) <= MAX_WIRE_BYTES:
            raise ValueError("invalid Opus wire size")
        if data[:len(MAGIC)] != MAGIC:
            raise ValueError("negotiated Opus wire requires EMO3")
        header = data[len(MAGIC):len(MAGIC) + HEADER.size]
        valid, pre_skip = TRIM.unpack_from(data, len(MAGIC) + HEADER.size)
        if not (0 < valid <= FRAME_SAMPLES and pre_skip < FRAME_SAMPLES
                and pre_skip + valid <= FRAME_SAMPLES):
            raise ValueError("invalid Opus useful-sample/pre-skip bounds")
        fields = HEADER.unpack(header)
        if fields[4] != SAMPLE_RATE or fields[3] not in (1, 2):
            raise ValueError("Opus wire must describe 48 kHz mono/stereo")
        metadata = decode_packet(header + b"\0" * (valid * fields[3] * 2))
        return metadata, valid, pre_skip

    def identity(self, data: bytes) -> tuple[str, int, bool]:
        """Validate the bounded envelope, without changing epoch/codec state.

        Call this before decode and discard disabled/stale packets in the
        session layer. Native Opus bitstream validation remains in decode;
        this method never allocates a native encoder/decoder or resampler.
        """
        with self._lock:
            self._open()
            metadata = (decode_packet(data) if self.codec == "pcm_s16le"
                        else self._opus_metadata(data)[0])
            return metadata.direction, metadata.epoch, metadata.rendered

    def duration(self, data: bytes) -> float:
        """Return useful playback seconds after validating the wire envelope.

        Opus padding and codec pre-skip are excluded, including the final
        drain packet. Like identity(), this is stateless and never loads a
        native decoder. It does not validate the compressed bitstream itself.
        """
        with self._lock:
            self._open()
            if self.codec == "pcm_s16le":
                return decode_packet(data).frame.duration_s
            _, valid, _ = self._opus_metadata(data)
            return valid / SAMPLE_RATE

    def decode(self, data: bytes) -> AudioPacket:
        with self._lock:
            self._open()
            if self.codec == "pcm_s16le":
                return decode_packet(data)
            # Validate every existing header field before native allocation/decode.
            metadata, valid, pre_skip = self._opus_metadata(data)
            f = metadata.frame
            # A malformed first packet must not cancel an active epoch.
            # Stage a new direction locally and publish it only after decoding.
            previous = self._directions.get(metadata.direction)
            if previous is not None and metadata.epoch < previous.epoch:
                raise ValueError("stale codec epoch")
            advancing = previous is None or metadata.epoch > previous.epoch
            state = _Direction(metadata.epoch) if advancing else previous
            expected = 0 if state.last_wire_sequence is None else state.last_wire_sequence + 1
            if f.sequence != expected:
                raise ValueError("wire sequence discontinuity or replay; advance epoch")
            if state.rx_rendered is not None and metadata.rendered != state.rx_rendered:
                raise ValueError("wire stream role changed within epoch")
            if metadata.rendered:
                if state.rx_start is not None and f.source_start_frame < state.rx_start:
                    raise ValueError("rendered source span moved backwards")
            elif state.rx_end is not None and f.source_start_frame != state.rx_end:
                raise ValueError("wire capture source discontinuity")
            changed_segment = metadata.rendered and state.rx_start != f.source_start_frame
            rendered_metadata = (metadata.source_frames, f.capture_monotonic,
                                 f.speech_onset_monotonic) if metadata.rendered else None
            # The sender fixes these source attributes for a rendered segment.
            # Check before either reusing or replacing the native decoder.
            if (metadata.rendered and not changed_segment
                    and rendered_metadata != state.rx_rendered_metadata):
                raise ValueError("rendered source metadata changed within segment")
            # A rendered segment has exactly one initial codec delay.
            if metadata.rendered and not changed_segment and pre_skip:
                raise ValueError("unexpected pre-skip within rendered segment")
            # Mirror the sender's segment limit in useful 48 kHz samples.
            # Count neither pre-skip nor padding, and commit only after decode.
            rendered_samples = 0
            if metadata.rendered:
                rendered_samples = valid + (0 if changed_segment else state.rx_rendered_samples)
                if rendered_samples > SAMPLE_RATE * MAX_SEGMENT_SECONDS:
                    raise ValueError("rendered segment exceeds 30 seconds")
            fresh = state.decoder is None or pre_skip > 0 or changed_segment
            if (state.decoder is None or changed_segment) and pre_skip == 0:
                raise ValueError("fresh Opus stream requires an explicit positive pre-skip")
            if not fresh and state.rx_channels != f.channels:
                raise ValueError("wire channel count changed without a fresh codec")
            if fresh:
                candidate = OpusDecoder(f.channels)
                try:
                    decoded = candidate.decode(data[PREFIX_BYTES:])
                except Exception:
                    candidate.close()
                    raise
                if state.decoder is not None:
                    state.decoder.close()
                state.decoder = candidate
            else:
                decoded = state.decoder.decode(data[PREFIX_BYTES:])
            width = f.channels * 2
            pcm = decoded[pre_skip * width:(pre_skip + valid) * width]
            source_count = metadata.source_frames if metadata.rendered and metadata.source_frames else valid
            frame = replace(f, pcm=pcm, source_sample_rate=SAMPLE_RATE, source_frame_count=source_count)
            state.last_wire_sequence = f.sequence
            state.rx_rendered, state.rx_channels = metadata.rendered, f.channels
            state.rx_start, state.rx_end = f.source_start_frame, f.source_start_frame + valid
            state.rx_rendered_metadata = rendered_metadata
            state.rx_rendered_samples = rendered_samples
            if advancing:
                if previous is not None:
                    previous.close()
                self._directions[metadata.direction] = state
            return replace(metadata, frame=frame)
