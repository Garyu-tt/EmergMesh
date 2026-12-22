"""Synthetic native transport tests; not user-device audio-path acceptance."""
import importlib.util
import struct
import sys
import unittest
from unittest import mock

import numpy as np

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.protocol import AudioPacket, HEADER, encode_packet, decode_packet
from labs.voice_translation import opus
from labs.voice_translation import transport_codec as tc


def tone(frames, rate=48000, channels=1):
    t = np.arange(frames, dtype=np.float64) / rate
    one = .40 * np.sin(2 * np.pi * 430 * t) + .05 * np.sin(2 * np.pi * 2900 * t)
    if channels == 1:
        return encode_pcm(one)
    two = .35 * np.sin(2 * np.pi * 1090 * t)
    return encode_pcm(np.stack((one, two), axis=1))


def packet(pcm, *, rate=48000, channels=1, seq=0, start=0, epoch=1,
           rendered=False, source_frames=0, direction="incoming"):
    frame = PCMFrame(pcm, rate, channels, seq, 100., start,
                     100.01 if rendered else None)
    return AudioPacket(direction, epoch, frame, rendered, source_frames)


def decoded_stream(receiver, wire):
    packets = [receiver.decode(p) for p in wire]
    return packets, b"".join(p.frame.pcm for p in packets)


class OptionalTransportTests(unittest.TestCase):
    def test_pcm_is_existing_protocol_byte_for_byte_and_has_no_codec_dependency(self):
        source = packet(tone(441, 22050), rate=22050, rendered=True, source_frames=1234)
        with mock.patch.object(tc, "OpusEncoder") as encoder, mock.patch.object(tc, "_resampler") as resampler:
            with tc.WireCodec() as transport:
                self.assertEqual(transport.encode(source), [encode_packet(source)])
                self.assertEqual(transport.decode(encode_packet(source)), decode_packet(encode_packet(source)))
                self.assertEqual(transport.flush("incoming", 1), [])
                transport.reset("incoming", 2)
        encoder.assert_not_called()
        resampler.assert_not_called()

    def test_opus_constructor_does_not_load_optional_libraries(self):
        with mock.patch.object(tc, "OpusEncoder") as encoder, mock.patch.object(tc, "_resampler") as resampler:
            transport = tc.WireCodec("opus")
            transport.reset("incoming", 1)
            transport.close()
        encoder.assert_not_called()
        resampler.assert_not_called()

    def test_identity_inspects_stale_envelope_without_native_allocation_or_state_change(self):
        source = packet(tone(960), epoch=1, rendered=True, source_frames=4800)
        raw_header = encode_packet(source)[:HEADER.size]
        envelope = tc.MAGIC + raw_header + tc.TRIM.pack(648, 312) + b"\0"
        with mock.patch.object(tc, "OpusDecoder") as decoder, tc.WireCodec("opus") as transport:
            transport.reset("incoming", 5)
            self.assertEqual(transport.identity(envelope), ("incoming", 1, True))
            self.assertEqual(transport._directions["incoming"].epoch, 5)
            self.assertIsNone(transport._directions["incoming"].decoder)
            malformed = bytearray(envelope)
            tc.TRIM.pack_into(malformed, len(tc.MAGIC) + HEADER.size, 960, 312)
            with self.assertRaises(ValueError):
                transport.identity(bytes(malformed))
        decoder.assert_not_called()
        with tc.WireCodec() as pcm:
            self.assertEqual(pcm.identity(encode_packet(source)), ("incoming", 1, True))

    def test_missing_soxr_is_explicit_for_native_tts(self):
        with mock.patch.dict(sys.modules, {"soxr": None}), tc.WireCodec("opus") as transport:
            source = packet(tone(480, 24000), rate=24000, rendered=True, source_frames=1000)
            with self.assertRaisesRegex(tc.CodecUnavailable, "soxr"):
                transport.encode(source)
            self.assertEqual(transport.flush("incoming", 1), [])

    def test_wire_duration_excludes_padding_and_does_not_allocate_or_mutate_state(self):
        source = packet(tone(441, 22050), rate=22050, rendered=True, source_frames=48000)
        with tc.WireCodec() as pcm:
            self.assertAlmostEqual(pcm.duration(encode_packet(source)), .02)
            self.assertEqual(pcm._directions, {})
        header = encode_packet(packet(tone(960), epoch=1, rendered=True))[:HEADER.size]
        with mock.patch.object(tc, "OpusDecoder") as decoder, tc.WireCodec("opus") as transport:
            transport.reset("incoming", 5)
            for valid, pre_skip in ((100, 312), (648, 312), (312, 0), (960, 0)):
                wire = tc.MAGIC + header + tc.TRIM.pack(valid, pre_skip) + b"\0"
                self.assertEqual(transport.duration(wire), valid / 48000)
            self.assertEqual(transport._directions["incoming"].epoch, 5)
            self.assertIsNone(transport._directions["incoming"].decoder)
            with self.assertRaisesRegex(ValueError, "bounds"):
                transport.duration(tc.MAGIC + header + tc.TRIM.pack(960, 312) + b"\0")
        decoder.assert_not_called()

    def test_terminal_source_intervals_are_rejected_before_opus_state_changes(self):
        limit = 2**63 - 1
        span = 48000 * 30
        for direction in ("incoming", "outgoing"):
            for rendered in (False, True):
                with self.subTest(direction=direction, rendered=rendered):
                    source = packet(tone(960), start=limit-span, direction=direction,
                                    rendered=rendered, source_frames=span)
                    fields = list(HEADER.unpack_from(encode_packet(source)))
                    def envelope(start, declared):
                        header = fields.copy()
                        header[7], header[8] = start, declared
                        return tc.MAGIC + HEADER.pack(*header) + tc.TRIM.pack(648, 312) + b"\0"
                    with mock.patch.object(tc, "OpusDecoder") as decoder, tc.WireCodec("opus") as transport:
                        transport.reset(direction, 1)
                        before = transport._directions[direction]
                        valid = envelope(limit-span, span)
                        self.assertEqual(transport.identity(valid), (direction, 1, rendered))
                        self.assertEqual(transport.duration(valid), 648 / 48000)
                        for bad, message in (
                            (envelope(limit-span+1, span), "declared source span"),
                            (envelope(limit-647, 0), "source sample span"),
                        ):
                            for inspect in (transport.identity, transport.duration, transport.decode):
                                with self.assertRaisesRegex(ValueError, message):
                                    inspect(bad)
                        self.assertIs(transport._directions[direction], before)
                        self.assertIsNone(before.decoder)
                        self.assertIsNone(before.last_wire_sequence)
                        self.assertEqual(transport.identity(valid), (direction, 1, rendered))
                        decoder.assert_not_called()

    def test_invalid_new_epoch_does_not_discard_active_receiver(self):
        for direction in ("incoming", "outgoing"):
            for rendered in (False, True):
                with self.subTest(direction=direction, rendered=rendered):
                    def wire(epoch, seq, start, skip):
                        source = packet(tone(960), epoch=epoch, seq=seq, start=start,
                                        direction=direction, rendered=rendered)
                        header = encode_packet(source)[:HEADER.size]
                        return tc.MAGIC + header + tc.TRIM.pack(648, skip) + b"\0"

                    old_decoder, failed_decoder, new_decoder = (mock.Mock() for _ in range(3))
                    old_decoder.decode.return_value = bytes(1920)
                    failed_decoder.decode.side_effect = ValueError("invalid native packet")
                    new_decoder.decode.return_value = bytes(1920)
                    with mock.patch.object(tc, "OpusDecoder",
                                           side_effect=[old_decoder, failed_decoder, new_decoder]) as factory, tc.WireCodec("opus") as transport:
                        transport.decode(wire(1, 0, 0, 312))
                        old = transport._directions[direction]
                        snapshot = vars(old).copy()
                        for invalid, error in (
                            (wire(2, 1, 0, 312), "wire sequence"),
                            (wire(2, 0, 0, 0), "positive pre-skip"),
                            (wire(2, 0, 0, 312), "invalid native packet"),
                        ):
                            with self.assertRaisesRegex(ValueError, error):
                                transport.decode(invalid)
                            self.assertIs(transport._directions[direction], old)
                            self.assertEqual(vars(old), snapshot)
                            old_decoder.close.assert_not_called()
                        failed_decoder.close.assert_called_once()
                        self.assertEqual(factory.call_count, 2)
                        continuation = transport.decode(wire(1, 1, 0 if rendered else 648, 0))
                        self.assertEqual(continuation.frame.sequence, 1)
                        fresh = transport.decode(wire(2, 0, 0, 312))
                        self.assertEqual(fresh.epoch, 2)
                        self.assertEqual(factory.call_count, 3)
                        old_decoder.close.assert_called_once()

    def test_new_epoch_transmit_failure_preserves_active_epoch(self):
        for direction in ("incoming", "outgoing"):
            for fail in ("construct", "encode"):
                with self.subTest(direction=direction, fail=fail):
                    old, bad, fresh = (mock.Mock() for _ in range(3))
                    for encoder in (old, bad, fresh):
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                    bad.encode.side_effect = ValueError("encode refused")
                    error = ValueError("constructor refused")
                    effects = [old, error if fail == "construct" else bad, fresh]
                    with mock.patch.object(tc, "OpusEncoder", side_effect=effects), tc.WireCodec("opus") as transport:
                        self.assertEqual(transport.encode(packet(tone(100), direction=direction)), [])
                        active = transport._directions[direction]
                        pending = bytes(active.segment.pending)
                        snapshot = vars(active).copy()
                        with self.assertRaisesRegex(ValueError, "refused"):
                            transport.encode(packet(tone(960), epoch=2, direction=direction))
                        self.assertIs(transport._directions[direction], active)
                        self.assertEqual(vars(active), snapshot)
                        self.assertEqual(bytes(active.segment.pending), pending)
                        old.close.assert_not_called()
                        if fail == "encode":
                            bad.close.assert_called_once()
                        tail = transport.flush(direction, 1)
                        self.assertEqual(len(tail), 1)
                        self.assertEqual(transport.duration(tail[0]), 100 / 48000)
                        wire = transport.encode(packet(tone(960), epoch=2, direction=direction))
                        self.assertEqual(len(wire), 1)
                        self.assertEqual(transport.identity(wire[0]), (direction, 2, False))
                        self.assertEqual(transport._directions[direction].epoch, 2)
                        old.close.assert_called_once()

    def test_failed_new_rendered_segment_preserves_same_epoch_receiver(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    def wire(seq, start, skip):
                        source = packet(tone(960, channels=channels), channels=channels,
                                        seq=seq, start=start, direction=direction,
                                        rendered=True, source_frames=1200)
                        header = encode_packet(source)[:HEADER.size]
                        return tc.MAGIC + header + tc.TRIM.pack(648, skip) + b"\x01"

                    old, failed, fresh = (mock.Mock() for _ in range(3))
                    old.decode.return_value = fresh.decode.return_value = bytes(1920 * channels)
                    failed.decode.side_effect = ValueError("native refusal")
                    with mock.patch.object(tc, "OpusDecoder", side_effect=[old, failed, fresh]) as factory, tc.WireCodec("opus") as transport:
                        transport.decode(wire(0, 0, 312))
                        state = transport._directions[direction]
                        snapshot = vars(state).copy()
                        with self.assertRaisesRegex(ValueError, "native refusal"):
                            transport.decode(wire(1, 1200, 312))
                        self.assertEqual(vars(state), snapshot)
                        old.close.assert_not_called()
                        failed.close.assert_called_once()
                        continuation = transport.decode(wire(1, 0, 0))
                        self.assertEqual(continuation.frame.sequence, 1)
                        accepted = transport.decode(wire(2, 1200, 312))
                        self.assertEqual(accepted.frame.source_start_frame, 1200)
                        self.assertEqual(accepted.frame.sequence, 2)
                        self.assertIs(transport._directions[direction], state)
                        self.assertIs(state.decoder, fresh)
                        self.assertEqual(factory.call_count, 3)
                        old.close.assert_called_once()

    def test_rendered_source_metadata_cannot_change_within_segment(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    source = packet(tone(960, channels=channels), channels=channels,
                                    direction=direction, rendered=True, source_frames=1200)
                    fields = list(HEADER.unpack_from(encode_packet(source)))

                    def wire(seq, start=0, span=1200, captured=100., onset=100.01, skip=0):
                        header = fields.copy()
                        header[6:11] = [seq, start, span, captured, onset]
                        return tc.MAGIC + HEADER.pack(*header) + tc.TRIM.pack(648, skip) + b"\x01"

                    old, fresh = mock.Mock(), mock.Mock()
                    old.decode.return_value = fresh.decode.return_value = bytes(1920 * channels)
                    with mock.patch.object(tc, "OpusDecoder", side_effect=[old, fresh]) as factory, tc.WireCodec("opus") as receiver:
                        receiver.decode(wire(0, skip=312))
                        state = receiver._directions[direction]
                        snapshot = vars(state).copy()
                        for invalid in (wire(1, span=1201), wire(1, captured=99.),
                                        wire(1, onset=100.02), wire(1, onset=-1.),
                                        wire(1, span=1201, skip=312)):
                            with self.assertRaisesRegex(ValueError, "rendered source metadata"):
                                receiver.decode(invalid)
                            self.assertEqual(vars(state), snapshot)
                            self.assertEqual(old.decode.call_count, 1)
                            self.assertEqual(factory.call_count, 1)
                            old.close.assert_not_called()
                        self.assertEqual(receiver.decode(wire(1)).frame.sequence, 1)
                        next_segment = receiver.decode(wire(2, start=1200, span=900,
                                                            captured=101., onset=101.01, skip=312))
                        self.assertEqual(next_segment.source_frames, 900)
                        self.assertEqual(next_segment.frame.capture_monotonic, 101.)
                        self.assertIs(state.decoder, fresh)
                        old.close.assert_called_once()

    def test_rendered_segment_rejects_second_pre_skip(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    source = packet(tone(960, channels=channels), channels=channels,
                                    direction=direction, rendered=True, source_frames=1200)
                    fields = list(HEADER.unpack_from(encode_packet(source)))

                    def wire(seq, start, skip, count):
                        header = fields.copy()
                        header[3], header[6], header[7] = count, seq, start
                        return tc.MAGIC + HEADER.pack(*header) + tc.TRIM.pack(648, skip) + b"\x01"

                    old, fresh = mock.Mock(), mock.Mock()
                    old.decode.return_value = bytes(1920 * channels)
                    fresh.decode.return_value = bytes(1920 * (3 - channels))
                    with mock.patch.object(tc, "OpusDecoder", side_effect=[old, fresh]) as factory, tc.WireCodec("opus") as receiver:
                        receiver.decode(wire(0, 0, 312, channels))
                        state = receiver._directions[direction]
                        snapshot = vars(state).copy()
                        for count in (channels, 3 - channels):
                            with self.assertRaisesRegex(ValueError, "pre-skip within rendered segment"):
                                receiver.decode(wire(1, 0, 312, count))
                            self.assertEqual(vars(state), snapshot)
                            self.assertEqual(factory.call_count, 1)
                            self.assertEqual(old.decode.call_count, 1)
                            old.close.assert_not_called()
                        self.assertEqual(receiver.decode(wire(1, 0, 0, channels)).frame.sequence, 1)
                        next_segment = receiver.decode(wire(2, 1200, 312, 3 - channels))
                        self.assertEqual(next_segment.frame.channels, 3 - channels)
                        self.assertIs(state.decoder, fresh)
                        old.close.assert_called_once()

    def test_rendered_receive_duration_is_bounded_before_decode(self):
        limit = tc.SAMPLE_RATE * tc.MAX_SEGMENT_SECONDS
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    source = packet(tone(960, channels=channels), channels=channels,
                                    direction=direction, rendered=True, source_frames=1200)
                    fields = list(HEADER.unpack_from(encode_packet(source)))

                    def wire(seq, valid, skip=0, start=0, epoch=1):
                        header = fields.copy()
                        header[5:8] = [epoch, seq, start]
                        return tc.MAGIC + HEADER.pack(*header) + tc.TRIM.pack(valid, skip) + b"\x01"

                    old, fresh, new_epoch = (mock.Mock() for _ in range(3))
                    for decoder in (old, fresh, new_epoch):
                        decoder.decode.return_value = bytes(1920 * channels)
                    with mock.patch.object(tc, "OpusDecoder", side_effect=[old, fresh, new_epoch]) as factory, tc.WireCodec("opus") as receiver:
                        receiver.decode(wire(0, 648, 312))
                        total = 648
                        seq = 1
                        while total + 960 <= limit:
                            receiver.decode(wire(seq, 960))
                            total += 960
                            seq += 1
                        tail = limit - total
                        self.assertGreater(tail, 0)
                        state = receiver._directions[direction]
                        snapshot = vars(state).copy()
                        with self.assertRaisesRegex(ValueError, "rendered segment exceeds 30 seconds"):
                            receiver.decode(wire(seq, tail + 1))
                        self.assertEqual(vars(state), snapshot)
                        self.assertEqual(old.decode.call_count, seq)
                        self.assertEqual(factory.call_count, 1)
                        self.assertEqual(receiver.decode(wire(seq, tail)).frame.frames, tail)
                        with self.assertRaisesRegex(ValueError, "rendered segment exceeds 30 seconds"):
                            receiver.decode(wire(seq + 1, 1))
                        self.assertEqual(old.decode.call_count, seq + 1)
                        old.close.assert_not_called()
                        self.assertEqual(receiver.decode(wire(seq + 1, 648, 312, start=1200)).frame.frames, 648)
                        old.close.assert_called_once()
                        self.assertEqual(receiver.decode(wire(0, 648, 312, epoch=2)).frame.frames, 648)
                        fresh.close.assert_called_once()

    def test_opus_stream_role_is_fenced_across_flush_and_receive(self):
        for direction in ("incoming", "outgoing"):
            for rendered in (False, True):
                with self.subTest(direction=direction, rendered=rendered):
                    def source(seq, start, epoch=1, role=rendered):
                        return packet(tone(960), seq=seq, start=start, epoch=epoch,
                                      direction=direction, rendered=role,
                                      source_frames=960 if role else 0)

                    def wire(seq, start, epoch=1, role=rendered, skip=312):
                        header = encode_packet(source(seq, start, epoch, role))[:HEADER.size]
                        return tc.MAGIC + header + tc.TRIM.pack(648, skip) + b"\x01"

                    first, second = mock.Mock(), mock.Mock()
                    for encoder in (first, second):
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                    with mock.patch.object(tc, "OpusEncoder", side_effect=[first, second]) as factory, tc.WireCodec("opus") as tx:
                        self.assertEqual(len(tx.encode(source(0, 0))), 1)
                        self.assertEqual(len(tx.flush(direction, 1)), 1)
                        state = tx._directions[direction]
                        snapshot = vars(state).copy()
                        with self.assertRaisesRegex(ValueError, "stream role changed"):
                            tx.encode(source(1, 960, role=not rendered))
                        self.assertEqual(vars(state), snapshot)
                        self.assertEqual(factory.call_count, 1)
                        self.assertEqual(len(tx.encode(source(1, 960))), 1)
                        self.assertEqual(factory.call_count, 2)
                        first.close.assert_called_once()

                    old, fresh = mock.Mock(), mock.Mock()
                    for decoder in (old, fresh):
                        decoder.decode.return_value = bytes(1920)
                    with mock.patch.object(tc, "OpusDecoder", side_effect=[old, fresh]) as factory, tc.WireCodec("opus") as rx:
                        rx.decode(wire(0, 0))
                        state = rx._directions[direction]
                        snapshot = vars(state).copy()
                        start = 0 if rendered else 648
                        with self.assertRaisesRegex(ValueError, "stream role changed"):
                            rx.decode(wire(1, start, role=not rendered))
                        self.assertEqual(vars(state), snapshot)
                        old.decode.assert_called_once()
                        old.close.assert_not_called()
                        self.assertEqual(factory.call_count, 1)
                        self.assertEqual(rx.decode(wire(1, start, skip=0)).frame.sequence, 1)
                        self.assertEqual(rx.decode(wire(0, 0, epoch=2, role=not rendered)).epoch, 2)
                        self.assertEqual(factory.call_count, 2)
                        old.close.assert_called_once()

    def test_new_rendered_transmit_constructor_refusal_preserves_pending_tail(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    old, fresh = mock.Mock(), mock.Mock()
                    for encoder in (old, fresh):
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                    def source(seq, start, count):
                        return packet(tone(count, channels=channels), seq=seq, start=start,
                                      direction=direction, channels=channels,
                                      rendered=True, source_frames=960)
                    with mock.patch.object(tc, "OpusEncoder",
                                           side_effect=[old, ValueError("constructor refused"), fresh]) as factory, tc.WireCodec("opus") as tx:
                        self.assertEqual(tx.encode(source(0, 0, 100)), [])
                        state = tx._directions[direction]
                        active = state.segment
                        pending = bytes(active.pending)
                        snapshot = vars(state).copy()
                        with self.assertRaisesRegex(ValueError, "constructor refused"):
                            tx.encode(source(1, 960, 960))
                        self.assertIs(state.segment, active)
                        self.assertEqual(vars(state), snapshot)
                        self.assertEqual(bytes(active.pending), pending)
                        self.assertEqual(active.input_frames, 100)
                        old.encode.assert_not_called()
                        old.close.assert_not_called()
                        # The exact refused input is retryable. Old tail precedes new audio.
                        wires = tx.encode(source(1, 960, 960))
                        self.assertEqual(len(wires), 2)
                        wires += tx.flush(direction, 1)
                        metadata = [tc.WireCodec._opus_metadata(w) for w in wires]
                        self.assertEqual([m[0].frame.sequence for m in metadata], [0, 1, 2])
                        self.assertEqual([m[0].frame.source_start_frame for m in metadata], [0, 960, 960])
                        self.assertEqual([m[1] for m in metadata], [100, 648, 312])
                        self.assertEqual([m[2] for m in metadata], [312, 312, 0])
                        self.assertEqual(factory.call_count, 3)
                        old.close.assert_called_once()
                        fresh.close.assert_called_once()

    def test_invalid_next_segment_lookahead_preserves_active_tail(self):
        for direction in ("incoming", "outgoing"):
            for invalid in (0, tc.FRAME_SAMPLES):
                with self.subTest(direction=direction, lookahead=invalid):
                    old, refused, fresh = (mock.Mock() for _ in range(3))
                    for encoder in (old, fresh):
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                    refused.lookahead_samples = invalid

                    def source(seq, start, count):
                        return packet(tone(count), seq=seq, start=start,
                                      direction=direction, rendered=True,
                                      source_frames=960)

                    with mock.patch.object(tc, "OpusEncoder",
                                           side_effect=[old, refused, fresh]) as factory, tc.WireCodec("opus") as tx:
                        self.assertEqual(tx.encode(source(0, 0, 100)), [])
                        state = tx._directions[direction]
                        active = state.segment
                        pending = bytes(active.pending)
                        before = vars(state).copy()
                        with self.assertRaisesRegex(tc.CodecUnavailable, "lookahead"):
                            tx.encode(source(1, 960, 960))
                        refused.close.assert_called_once()
                        refused.encode.assert_not_called()
                        old.close.assert_not_called()
                        old.encode.assert_not_called()
                        self.assertEqual(vars(state), before)
                        self.assertIs(state.segment, active)
                        self.assertEqual(bytes(active.pending), pending)
                        wires = tx.encode(source(1, 960, 960)) + tx.flush(direction, 1)
                        metadata = [tc.WireCodec._opus_metadata(w) for w in wires]
                        self.assertEqual([m[0].frame.sequence for m in metadata], [0, 1, 2])
                        self.assertEqual([m[1] for m in metadata], [100, 648, 312])
                        self.assertEqual([m[2] for m in metadata], [312, 312, 0])
                        self.assertEqual(factory.call_count, 3)
                        old.close.assert_called_once()
                        fresh.close.assert_called_once()
                        refused.close.assert_called_once()

    def test_next_rendered_resampler_refusal_preserves_active_tail(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    old, fresh, resampler = (mock.Mock() for _ in range(3))
                    for encoder in (old, fresh):
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                    shape = (960,) if channels == 1 else (960, channels)
                    empty = (0,) if channels == 1 else (0, channels)
                    resampler.resample_chunk.side_effect = [
                        np.zeros(shape, dtype=np.float32),
                        np.empty(empty, dtype=np.float32),
                    ]
                    first = packet(tone(100, channels=channels), channels=channels,
                                   direction=direction, rendered=True, source_frames=960)
                    next_packet = packet(tone(480, 24000, channels), rate=24000,
                                         channels=channels, direction=direction,
                                         rendered=True, source_frames=960, seq=1, start=960)
                    with mock.patch.object(tc, "OpusEncoder", side_effect=[old, fresh]) as factory, \
                            mock.patch.object(tc, "_resampler", side_effect=[
                                tc.CodecUnavailable("resampler unavailable"), resampler]) as make_resampler, \
                            tc.WireCodec("opus") as tx:
                        self.assertEqual(tx.encode(first), [])
                        state = tx._directions[direction]
                        segment = state.segment
                        snapshot = vars(state).copy()
                        pending = bytes(segment.pending)
                        with self.assertRaisesRegex(tc.CodecUnavailable, "resampler unavailable"):
                            tx.encode(next_packet)
                        self.assertEqual(factory.call_count, 1)
                        self.assertEqual(vars(state), snapshot)
                        self.assertIs(state.segment, segment)
                        self.assertEqual(bytes(segment.pending), pending)
                        old.encode.assert_not_called()
                        old.close.assert_not_called()
                        wires = tx.encode(next_packet) + tx.flush(direction, 1)
                        meta = [tc.WireCodec._opus_metadata(w) for w in wires]
                        self.assertEqual([m[0].frame.sequence for m in meta], [0, 1, 2])
                        self.assertEqual([m[0].frame.source_start_frame for m in meta], [0, 960, 960])
                        self.assertEqual([m[1] for m in meta], [100, 648, 312])
                        self.assertEqual([m[2] for m in meta], [312, 312, 0])
                        self.assertEqual(make_resampler.call_args_list, [mock.call(24000, channels)] * 2)
                        self.assertEqual(factory.call_count, 2)
                        old.close.assert_called_once()
                        fresh.close.assert_called_once()

    def test_next_rendered_first_resample_failure_preserves_tail(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                for malformed in ("exception", "rank", "channels", "oversized", "nonfinite"):
                    if malformed == "channels" and channels == 1:
                        continue
                    with self.subTest(direction=direction, channels=channels, malformed=malformed):
                        old, refused, fresh = (mock.Mock() for _ in range(3))
                        for encoder in (old, refused, fresh):
                            encoder.lookahead_samples = 312
                            encoder.encode.return_value = b"\x01"
                        bad, good = mock.Mock(), mock.Mock()
                        shape = (960,) if channels == 1 else (960, channels)
                        empty = (0,) if channels == 1 else (0, channels)
                        if malformed == "rank":
                            bad.resample_chunk.return_value = np.zeros((1, 1, 1), dtype=np.float32)
                            error = "invalid or oversized streaming resampler result"
                        elif malformed == "channels":
                            bad.resample_chunk.return_value = np.zeros((960, 1), dtype=np.float32)
                            error = "streaming resampler channel mismatch"
                        elif malformed == "oversized":
                            oversized = (tc.MAX_RESAMPLED_CHUNK + 1,) if channels == 1 else (tc.MAX_RESAMPLED_CHUNK + 1, channels)
                            bad.resample_chunk.return_value = np.zeros(oversized, dtype=np.float32)
                            error = "invalid or oversized streaming resampler result"
                        elif malformed == "nonfinite":
                            bad.resample_chunk.return_value = np.full(shape, np.nan, dtype=np.float32)
                            error = "invalid or oversized samples"
                        else:
                            bad.resample_chunk.side_effect = ValueError("first chunk refused")
                            error = "first chunk refused"
                        good.resample_chunk.side_effect = [
                            np.zeros(shape, dtype=np.float32), np.empty(empty, dtype=np.float32)]
                        first = packet(tone(100, channels=channels), channels=channels,
                                       direction=direction, rendered=True, source_frames=960)
                        following = packet(tone(480, 24000, channels), rate=24000,
                                           channels=channels, direction=direction,
                                           rendered=True, source_frames=960, seq=1, start=960)
                        with mock.patch.object(tc, "OpusEncoder", side_effect=[old, refused, fresh]), \
                                mock.patch.object(tc, "_resampler", side_effect=[bad, good]), \
                                tc.WireCodec("opus") as tx:
                            self.assertEqual(tx.encode(first), [])
                            state = tx._directions[direction]
                            active = state.segment
                            snapshot = vars(state).copy()
                            pending = bytes(active.pending)
                            with self.assertRaisesRegex(ValueError, error):
                                tx.encode(following)
                            self.assertIs(state.segment, active)
                            self.assertEqual(vars(state), snapshot)
                            self.assertEqual(bytes(active.pending), pending)
                            old.encode.assert_not_called()
                            old.close.assert_not_called()
                            refused.close.assert_called_once()
                            refused.encode.assert_not_called()
                            wires = tx.encode(following) + tx.flush(direction, 1)
                            meta = [tc.WireCodec._opus_metadata(w) for w in wires]
                            self.assertEqual([m[0].frame.sequence for m in meta], [0, 1, 2])
                            self.assertEqual([m[0].frame.source_start_frame for m in meta], [0, 960, 960])
                            self.assertEqual([m[1] for m in meta], [100, 648, 312])
                            old.close.assert_called_once()
                            fresh.close.assert_called_once()

    def test_rendered_output_budget_checked_before_wire_mutation(self):
        # A faulty resampler must not generate audio the receiver would refuse.
        # Shrink only the segment limit to exercise the exact boundary cheaply.
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                for final in (False, True):
                    with self.subTest(direction=direction, channels=channels, final=final):
                        encoder = mock.Mock()
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                        resampler = mock.Mock()
                        shape = (48000,) if channels == 1 else (48000, channels)
                        extra = (1,) if channels == 1 else (1, channels)
                        resampler.resample_chunk.side_effect = [
                            np.zeros(shape, dtype=np.float32),
                            np.zeros(extra, dtype=np.float32),
                        ]
                        def source(seq):
                            return packet(tone(480, 24000, channels), rate=24000,
                                          channels=channels, seq=seq, direction=direction,
                                          rendered=True, source_frames=960)
                        with mock.patch.object(tc, "MAX_SEGMENT_SECONDS", 1), \
                                mock.patch.object(tc, "OpusEncoder", return_value=encoder), \
                                mock.patch.object(tc, "_resampler", return_value=resampler), \
                                tc.WireCodec("opus") as tx:
                            wires = tx.encode(source(0))
                            state = tx._directions[direction]
                            seg = state.segment
                            self.assertEqual(seg.output_frames, 48000)
                            self.assertEqual(sum(tc.WireCodec._opus_metadata(w)[1] for w in wires),
                                             48000 - 312)
                            before = (state.next_wire_sequence, state.last_input_sequence,
                                      seg.input_frames, seg.output_frames, seg.emitted_frames,
                                      bytes(seg.pending), encoder.encode.call_count)
                            with self.assertRaisesRegex(ValueError, "rendered output exceeds"):
                                if final:
                                    tx.flush(direction, 1)
                                else:
                                    tx.encode(source(1))
                            self.assertIs(state.segment, seg)
                            self.assertEqual(before, (
                                state.next_wire_sequence, state.last_input_sequence,
                                seg.input_frames, seg.output_frames, seg.emitted_frames,
                                bytes(seg.pending), encoder.encode.call_count))
                            encoder.close.assert_not_called()
                            # The native resampler may already have advanced. Reset,
                            # rather than asserting that this invalid stream is retryable.
                            tx.reset(direction, 2)
                            encoder.close.assert_called_once()

    def test_rendered_resampling_cannot_emit_terminal_source_overflow(self):
        # At a noncanonical rate the input fits at the signed source
        # boundary, but the useful 48 kHz output can exceed that space.
        limit = 2**63 - 1
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                for final in (False, True):
                    with self.subTest(direction=direction, channels=channels, final=final):
                        def zeros(n):
                            return np.zeros((n,) if channels == 1 else (n, channels),
                                            dtype=np.float32)
                        encoder, resampler = mock.Mock(), mock.Mock()
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                        resampler.resample_chunk.side_effect = (
                            [zeros(480), zeros(480)] if final else [zeros(960)])
                        def source(start):
                            return packet(tone(480, 24000, channels), rate=24000,
                                          channels=channels, start=start, direction=direction,
                                          rendered=True, source_frames=480)
                        with mock.patch.object(tc, "OpusEncoder", return_value=encoder), \
                                mock.patch.object(tc, "_resampler", return_value=resampler), \
                                tc.WireCodec("opus") as tx:
                            if final:
                                self.assertEqual(tx.encode(source(limit-480)), [])
                                state = tx._directions[direction]
                                seg = state.segment
                                before = (bytes(seg.pending), seg.output_frames,
                                          state.next_wire_sequence)
                                with self.assertRaisesRegex(ValueError, "wire source sample span"):
                                    tx.flush(direction, 1)
                                self.assertEqual(before, (bytes(seg.pending), seg.output_frames,
                                                          state.next_wire_sequence))
                                tx.reset(direction, 2)
                            else:
                                with self.assertRaisesRegex(ValueError, "wire source sample span"):
                                    tx.encode(source(limit-480))
                                self.assertNotIn(direction, tx._directions)
                            encoder.encode.assert_not_called()
                            encoder.close.assert_called_once()
                        # Exact neighbouring valid position remains usable.
                        encoder, resampler = mock.Mock(), mock.Mock()
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                        resampler.resample_chunk.side_effect = [zeros(960), zeros(0)]
                        with mock.patch.object(tc, "OpusEncoder", return_value=encoder), \
                                mock.patch.object(tc, "_resampler", return_value=resampler), \
                                tc.WireCodec("opus") as tx:
                            wires = tx.encode(source(limit-648)) + tx.flush(direction, 1)
                            meta = [tc.WireCodec._opus_metadata(w) for w in wires]
                            self.assertEqual([m[1] for m in meta], [648, 312])
                            self.assertEqual([m[0].frame.source_start_frame for m in meta],
                                             [limit-648, limit-648])

    def test_next_segment_refused_if_previous_final_output_exceeds_budget(self):
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    old, candidate = mock.Mock(), mock.Mock()
                    for encoder in (old, candidate):
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                    old_resampler, next_resampler = mock.Mock(), mock.Mock()
                    def zeros(count):
                        shape = (count,) if channels == 1 else (count, channels)
                        return np.zeros(shape, dtype=np.float32)
                    old_resampler.resample_chunk.side_effect = [zeros(48000), zeros(1)]
                    next_resampler.resample_chunk.return_value = zeros(960)
                    def source(seq, start):
                        return packet(tone(480, 24000, channels), rate=24000,
                                      channels=channels, seq=seq, start=start,
                                      direction=direction, rendered=True, source_frames=960)
                    with mock.patch.object(tc, "MAX_SEGMENT_SECONDS", 1), \
                            mock.patch.object(tc, "OpusEncoder", side_effect=[old, candidate]), \
                            mock.patch.object(tc, "_resampler", side_effect=[old_resampler, next_resampler]), \
                            tc.WireCodec("opus") as tx:
                        tx.encode(source(0, 0))
                        state = tx._directions[direction]
                        active = state.segment
                        def snapshot():
                            return (state.next_wire_sequence, state.last_input_sequence,
                                    state.last_rendered_start, active.input_frames,
                                    active.output_frames, active.emitted_frames,
                                    bytes(active.pending), old.encode.call_count)
                        before = snapshot()
                        with self.assertRaisesRegex(ValueError, "rendered output exceeds"):
                            tx.encode(source(1, 960))
                        self.assertIs(state.segment, active)
                        self.assertEqual(snapshot(), before)
                        self.assertTrue(old_resampler.resample_chunk.call_args.kwargs["last"])
                        next_resampler.resample_chunk.assert_called_once()
                        candidate.encode.assert_not_called()
                        candidate.close.assert_called_once()
                        old.close.assert_not_called()
                        # The old native resampler was called; do not promise retry.
                        tx.reset(direction, 2)
                        old.close.assert_called_once()

    def test_rendered_output_exact_budget_roundtrips_across_final_drain(self):
        # The cap is inclusive and counts useful samples, not codec padding.
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    encoder, decoder, resampler = mock.Mock(), mock.Mock(), mock.Mock()
                    encoder.lookahead_samples = 312
                    encoder.encode.return_value = b"\x01"
                    decoder.decode.return_value = bytes(960 * channels * 2)
                    def zeros(n):
                        return np.zeros((n,) if channels == 1 else (n, channels),
                                        dtype=np.float32)
                    resampler.resample_chunk.side_effect = [zeros(47900), zeros(100)]
                    with mock.patch.object(tc, "MAX_SEGMENT_SECONDS", 1), \
                            mock.patch.object(tc, "OpusEncoder", return_value=encoder), \
                            mock.patch.object(tc, "OpusDecoder", return_value=decoder), \
                            mock.patch.object(tc, "_resampler", return_value=resampler), \
                            tc.WireCodec("opus") as tx, tc.WireCodec("opus") as rx:
                        source = packet(tone(480, 24000, channels), rate=24000,
                                        channels=channels, direction=direction,
                                        rendered=True, source_frames=24000)
                        initial = tx.encode(source)
                        tail = tx.flush(direction, 1)
                        self.assertTrue(initial and tail)
                        wire = initial + tail
                        decoded = [rx.decode(w) for w in wire]
                        self.assertEqual(sum(p.frame.frames for p in decoded), 48000)
                        self.assertEqual([p.frame.sequence for p in decoded],
                                         list(range(len(wire))))
                        self.assertEqual(sum(tc.WireCodec._opus_metadata(w)[2] for w in wire), 312)
                        self.assertTrue(all(p.direction == direction and p.epoch == 1
                                            and p.source_frames == 24000 for p in decoded))
                        self.assertEqual(tx.flush(direction, 1), [])
                        self.assertEqual(decoder.decode.call_count, len(wire))
                        encoder.close.assert_called_once()

    def test_capture_declared_span_fits_every_repacketized_header(self):
        limit = 2**63 - 1
        for direction in ("incoming", "outgoing"):
            for channels in (1, 2):
                with self.subTest(direction=direction, channels=channels):
                    encoder, decoder = mock.Mock(), mock.Mock()
                    encoder.lookahead_samples = 312
                    encoder.encode.return_value = b"\x01"
                    decoder.decode.return_value = bytes(960 * channels * 2)
                    with mock.patch.object(tc, "OpusEncoder", return_value=encoder), \
                            mock.patch.object(tc, "OpusDecoder", return_value=decoder), \
                            tc.WireCodec("opus") as tx, tc.WireCodec("opus") as rx:
                        def capture(n, start, seq=0, span=1000, epoch=1):
                            return packet(tone(n, channels=channels), channels=channels,
                                          start=start, seq=seq, source_frames=span,
                                          epoch=epoch, direction=direction)
                        # PCM ingress is legal, but the second wire header would
                        # carry the first packet's declared span at start+648.
                        bad = capture(960, limit-1000)
                        encode_packet(bad)
                        with self.assertRaisesRegex(ValueError, "declared source span"):
                            tx.encode(bad)
                        self.assertNotIn(direction, tx._directions)
                        encoder.encode.assert_not_called()
                        start = limit-1648
                        wire = tx.encode(capture(960, start)) + tx.flush(direction, 1)
                        frames = [rx.decode(w) for w in wire]
                        self.assertEqual([p.frame.frames for p in frames], [648, 312])
                        self.assertEqual([p.frame.source_start_frame for p in frames],
                                         [start, start+648])
                        self.assertTrue(all(p.source_frames == 1000 for p in frames))
                        # An already buffered segment must also reject a late
                        # extension before changing its pending data or counters.
                        tx.reset(direction, 2)
                        self.assertEqual(tx.encode(capture(600, limit-1600, epoch=2)), [])
                        state = tx._directions[direction]
                        segment = state.segment
                        snapshot = (bytes(segment.pending), segment.input_frames,
                                    segment.output_frames, state.next_wire_sequence,
                                    state.last_input_sequence)
                        with self.assertRaisesRegex(ValueError, "declared source span"):
                            tx.encode(capture(360, limit-1000, seq=1, epoch=2))
                        self.assertEqual((bytes(segment.pending), segment.input_frames,
                                          segment.output_frames, state.next_wire_sequence,
                                          state.last_input_sequence), snapshot)
                        tail = tx.flush(direction, 2)
                        self.assertEqual(len(tail), 1)
                        self.assertEqual(rx.decode(tail[0]).frame.frames, 600)

    def test_cancel_one_direction_preserves_other_pending_tail(self):
        # Cancellation is scoped to a direction, including its pending
        # codec-delay samples. Exercise both direction assignments.
        for cancelled, surviving in (("incoming", "outgoing"), ("outgoing", "incoming")):
            for channels in (1, 2):
                with self.subTest(cancelled=cancelled, channels=channels):
                    def codec():
                        encoder = mock.Mock()
                        encoder.lookahead_samples = 312
                        encoder.encode.return_value = b"\x01"
                        return encoder

                    old, live, fresh = codec(), codec(), codec()
                    with mock.patch.object(tc, "OpusEncoder", side_effect=[old, live, fresh]), \
                            tc.WireCodec("opus") as tx:
                        def source(direction, count, seq=0, start=0, epoch=1):
                            return packet(tone(count, channels=channels), channels=channels,
                                          direction=direction, seq=seq, start=start, epoch=epoch)

                        self.assertEqual(tx.encode(source(cancelled, 100)), [])
                        first = tx.encode(source(surviving, 960))
                        self.assertEqual(len(first), 1)
                        other = tx._directions[surviving]
                        seg = other.segment
                        before = (other.next_wire_sequence, other.last_input_sequence,
                                  seg.output_frames, seg.emitted_frames, bytes(seg.pending))
                        tx.reset(cancelled, 2)
                        old.close.assert_called_once()
                        self.assertEqual(tx.flush(cancelled, 1), [])
                        with self.assertRaisesRegex(ValueError, "stale"):
                            tx.encode(source(cancelled, 100, seq=1, start=100))
                        self.assertIs(tx._directions[surviving], other)
                        self.assertIs(other.segment, seg)
                        self.assertEqual(before, (other.next_wire_sequence, other.last_input_sequence,
                                                 seg.output_frames, seg.emitted_frames, bytes(seg.pending)))
                        live.close.assert_not_called()
                        resumed = tx.encode(source(surviving, 200, seq=1, start=960))
                        resumed += tx.flush(surviving, 1)
                        metadata = [tc.WireCodec._opus_metadata(w) for w in first + resumed]
                        self.assertEqual(sum(valid for _, valid, _ in metadata), 1160)
                        self.assertEqual([p.frame.sequence for p, _, _ in metadata],
                                         list(range(len(metadata))))
                        self.assertEqual([p.epoch for p, _, _ in metadata], [1] * len(metadata))
                        self.assertTrue(all(p.direction == surviving for p, _, _ in metadata))
                        live.close.assert_called_once()
                        self.assertEqual(tx.encode(source(cancelled, 77, start=9000, epoch=2)), [])
                        new = tx.flush(cancelled, 2)
                        self.assertEqual(len(new), 1)
                        meta, valid, skip = tc.WireCodec._opus_metadata(new[0])
                        self.assertEqual((meta.direction, meta.epoch, meta.frame.sequence,
                                          meta.frame.source_start_frame, valid, skip),
                                         (cancelled, 2, 0, 9000, 77, 312))
                        fresh.close.assert_called_once()

    def test_receiver_reset_preserves_peer_decoder_and_sequence(self):
        for cancelled, peer in (("incoming", "outgoing"), ("outgoing", "incoming")):
            for channels in (1, 2):
                with self.subTest(cancelled=cancelled, channels=channels):
                    def wire(direction, epoch, seq, start, skip):
                        source = packet(tone(960, channels=channels), channels=channels,
                                        direction=direction, epoch=epoch, seq=seq, start=start)
                        return (tc.MAGIC + encode_packet(source)[:HEADER.size]
                                + tc.TRIM.pack(648, skip) + b"\x01")

                    old, live, fresh = (mock.Mock() for _ in range(3))
                    for decoder in (old, live, fresh):
                        decoder.decode.return_value = bytes(1920 * channels)
                    with mock.patch.object(tc, "OpusDecoder",
                                           side_effect=[old, live, fresh]) as factory, tc.WireCodec("opus") as rx:
                        rx.decode(wire(cancelled, 1, 0, 0, 312))
                        rx.decode(wire(peer, 1, 0, 2000, 312))
                        state = rx._directions[peer]
                        before = vars(state).copy()
                        rx.reset(cancelled, 2)
                        old.close.assert_called_once()
                        with self.assertRaisesRegex(ValueError, "stale"):
                            rx.decode(wire(cancelled, 1, 1, 648, 0))
                        self.assertIs(rx._directions[peer], state)
                        self.assertEqual(vars(state), before)
                        live.close.assert_not_called()
                        old.decode.assert_called_once()
                        self.assertEqual(factory.call_count, 2)
                        result = rx.decode(wire(peer, 1, 1, 2648, 0))
                        self.assertEqual((result.direction, result.epoch, result.frame.sequence,
                                          result.frame.source_start_frame, result.frame.frames),
                                         (peer, 1, 1, 2648, 648))
                        result = rx.decode(wire(cancelled, 2, 0, 9000, 312))
                        self.assertEqual((result.epoch, result.frame.sequence,
                                          result.frame.source_start_frame), (2, 0, 9000))
                        self.assertEqual(live.decode.call_count, 2)
                        self.assertEqual(factory.call_count, 3)
                        live.close.assert_not_called()
                        fresh.close.assert_not_called()
                    live.close.assert_called_once()
                    fresh.close.assert_called_once()

    def test_invalid_codec_and_closed_state(self):
        with self.assertRaises(ValueError):
            tc.WireCodec("mp3")
        codec = tc.WireCodec()
        codec.close()
        codec.close()
        with self.assertRaisesRegex(RuntimeError, "closed"):
            codec.encode(packet(tone(960)))


class NativeTransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        capability = opus.probe()
        if not capability["available"]:
            raise unittest.SkipTest(capability["error"])

    def test_native_roundtrip_has_exact_duration_including_very_short_and_full_tails(self):
        for channels in (1, 2):
            for count in (1, 100, 648, 959, 960, 961, 1919, 1920, 4801):
                with self.subTest(channels=channels, count=count):
                    with tc.WireCodec("opus") as sender, tc.WireCodec("opus") as receiver:
                        wire = sender.encode(packet(tone(count, channels=channels), channels=channels))
                        wire += sender.flush("incoming", 1)
                        self.assertAlmostEqual(sum(receiver.duration(p) for p in wire), count / 48000)
                        self.assertEqual(receiver._directions, {})
                        packets, pcm = decoded_stream(receiver, wire)
                        self.assertEqual(len(pcm), count * channels * 2)
                        self.assertEqual(sender.flush("incoming", 1), [])
                        position = 0
                        for seq, result in enumerate(packets):
                            self.assertEqual(result.frame.sequence, seq)
                            self.assertEqual(result.frame.source_start_frame, position)
                            self.assertEqual(result.frame.source_frame_count, result.frame.frames)
                            self.assertAlmostEqual(result.frame.capture_monotonic, 100 + position / 48000)
                            position += result.frame.frames
                        self.assertEqual(position, count)

    def test_preskip_and_final_drain_cover_actual_signal_tail_without_alignment_guess(self):
        source = tone(5000)
        with tc.WireCodec("opus") as sender, tc.WireCodec("opus") as receiver:
            wire = sender.encode(packet(source)) + sender.flush("incoming", 1)
            self.assertTrue(all(w.startswith(b"EMO3") for w in wire))
            valid, pre_skip = tc.TRIM.unpack_from(wire[0], len(tc.MAGIC) + HEADER.size)
            self.assertGreater(pre_skip, 0)
            self.assertLessEqual(valid + pre_skip, 960)
            _, pcm = decoded_stream(receiver, wire)
        original = np.frombuffer(source, dtype="<i2").astype(np.float64)
        decoded = np.frombuffer(pcm, dtype="<i2").astype(np.float64)
        self.assertEqual(len(decoded), len(original))
        # No manual alignment here: wire pre_skip removes queried codec delay.
        # Check the final 10 ms too; a missing 312-sample drain would fail it.
        for region in (slice(960, None), slice(-480, None)):
            x, y = original[region], decoded[region]
            self.assertLess(float(np.sum((x-y)**2) / np.sum(x*x)), .03)

    def test_new_rendered_segment_automatically_flushes_previous_and_keeps_source_span(self):
        with tc.WireCodec("opus") as sender, tc.WireCodec("opus") as receiver:
            self.assertEqual(sender.encode(packet(tone(100), start=4800, rendered=True, source_frames=1200)), [])
            wire = sender.encode(packet(tone(200), seq=1, start=9600, rendered=True, source_frames=2400))
            wire += sender.flush("incoming", 1)
            packets, _ = decoded_stream(receiver, wire)
            self.assertEqual([p.frame.frames for p in packets], [100, 200])
            self.assertEqual([p.frame.source_start_frame for p in packets], [4800, 9600])
            self.assertEqual([p.source_frames for p in packets], [1200, 2400])
            self.assertEqual([p.frame.source_frame_count for p in packets], [1200, 2400])
            self.assertTrue(all(p.rendered for p in packets))
            with self.assertRaisesRegex(ValueError, "replayed"):
                sender.encode(packet(tone(100), seq=2, start=9600, rendered=True, source_frames=2400))

    def test_epoch_reset_discards_old_pending_and_rejects_stale_wire(self):
        with tc.WireCodec("opus") as sender, tc.WireCodec("opus") as receiver:
            self.assertEqual(sender.encode(packet(tone(100))), [])
            sender.reset("incoming", 2)
            receiver.reset("incoming", 2)
            self.assertEqual(sender.flush("incoming", 1), [])
            fresh = packet(tone(200), epoch=2, start=5000)
            wire = sender.encode(fresh) + sender.flush("incoming", 2)
            decoded, pcm = decoded_stream(receiver, wire)
            self.assertEqual(len(pcm), 400)
            self.assertEqual(decoded[0].frame.source_start_frame, 5000)
            with tc.WireCodec("opus") as old_sender:
                old = old_sender.encode(packet(tone(960)))
            with self.assertRaisesRegex(ValueError, "stale"):
                receiver.decode(old[0])
            with self.assertRaisesRegex(ValueError, "advance epoch"):
                receiver.reset("incoming", 2)

    def test_two_directions_and_tx_rx_states_are_independent(self):
        with tc.WireCodec("opus") as a, tc.WireCodec("opus") as b:
            wire = {}
            for direction, count in (("incoming", 750), ("outgoing", 1050)):
                wire[direction] = a.encode(packet(tone(count), direction=direction))
                wire[direction] += a.flush(direction, 1)
            for direction, count in (("outgoing", 1050), ("incoming", 750)):
                decoded, pcm = decoded_stream(b, wire[direction])
                self.assertEqual(len(pcm), count * 2)
                self.assertTrue(all(p.direction == direction for p in decoded))
            # b may synthesize the same direction while a is its capture sender.
            returned = b.encode(packet(tone(100), rendered=True, source_frames=750))
            returned += b.flush("incoming", 1)
            self.assertEqual(len(decoded_stream(a, returned)[1]), 200)

    def test_replays_gaps_and_invalid_trims_are_rejected_before_native_decode(self):
        with tc.WireCodec("opus") as sender, tc.WireCodec("opus") as receiver:
            source = packet(tone(960))
            wire = sender.encode(source) + sender.flush("incoming", 1)
            with self.assertRaisesRegex(ValueError, "input sequence"):
                sender.encode(source)
            with self.assertRaisesRegex(ValueError, "wire sequence"):
                receiver.decode(wire[1])
            bad = bytearray(wire[0])
            tc.TRIM.pack_into(bad, len(tc.MAGIC) + HEADER.size, 960, 1)
            with self.assertRaisesRegex(ValueError, "bounds"):
                receiver.decode(bytes(bad))
            receiver.decode(wire[0])
            with self.assertRaisesRegex(ValueError, "wire sequence"):
                receiver.decode(wire[0])
            receiver.decode(wire[1])
            with self.assertRaisesRegex(ValueError, "wire size"):
                receiver.decode(b"x" * (tc.MAX_WIRE_BYTES + 1))

    def test_capture_requires_canonical_48k_and_no_hidden_stateless_resample(self):
        with tc.WireCodec("opus") as transport:
            with self.assertRaisesRegex(ValueError, "canonical"):
                transport.encode(packet(tone(480, 24000), rate=24000))


class NativeSoxrTransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        capability = opus.probe()
        if not capability["available"]:
            raise unittest.SkipTest(capability["error"])
        if importlib.util.find_spec("soxr") is None:
            raise unittest.SkipTest("optional soxr is not installed in this test environment")

    def test_stateful_native_rates_are_independent_of_ingress_chunk_boundaries(self):
        for rate in (22050, 24000, 44100):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    total = int(rate * .117)
                    source = tone(total, rate, channels)

                    def run(chunk_frames):
                        with tc.WireCodec("opus") as sender, tc.WireCodec("opus") as receiver:
                            wire = []
                            step = chunk_frames * channels * 2
                            for seq, pos in enumerate(range(0, len(source), step)):
                                wire.extend(sender.encode(packet(source[pos:pos+step], rate=rate,
                                            channels=channels, seq=seq, start=123456,
                                            rendered=True, source_frames=5678)))
                            wire.extend(sender.flush("incoming", 1))
                            decoded, pcm = decoded_stream(receiver, wire)
                            self.assertTrue(all(p.frame.sample_rate == 48000 for p in decoded))
                            self.assertTrue(all(p.source_frames == 5678 for p in decoded))
                            self.assertEqual(sum(p.frame.frames for p in decoded), round(total * 48000 / rate))
                            return np.frombuffer(pcm, dtype="<i2").astype(np.float64)

                    whole, chunks = run(total), run(137)
                    self.assertEqual(len(whole), len(chunks))
                    self.assertLess(float(np.mean((whole-chunks)**2)), 1.,
                                    "chunk boundaries changed the stateful resampling result")


if __name__ == "__main__":
    unittest.main()
