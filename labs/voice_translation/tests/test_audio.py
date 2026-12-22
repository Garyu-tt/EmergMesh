import dataclasses
import unittest

import numpy as np

from labs.voice_translation.audio import (
    PCMFrame, AdaptiveNoiseSuppressor, StreamingSegmenter,
    decode_pcm, encode_pcm, resample_frame,
)


def frame(samples, *, rate=48000, seq=0, start=0, capture=None):
    x = np.asarray(samples)
    channels = 1 if x.ndim == 1 else x.shape[1]
    return PCMFrame(encode_pcm(x), rate, channels, seq,
                    100.0 + start / rate if capture is None else capture, start)


class AudioTests(unittest.TestCase):
    def test_exact_pcm_roundtrip_and_immutable_payload(self):
        pcm = np.array([-32768, -20000, -1, 0, 1, 12345, 32767], dtype="<i2").tobytes()
        f = PCMFrame(pcm, 48000, 1, 0, 100.0)
        self.assertEqual(encode_pcm(f.samples()), pcm)
        copied = f.samples()
        copied[:] = 0
        self.assertEqual(f.pcm, pcm)
        with self.assertRaises(dataclasses.FrozenInstanceError):
            f.sequence = 4

    def test_pcm16_all_codes_stereo_strides_and_wire_order(self):
        # Each channel independently spans every signed PCM16 code.  The
        # opposite channel order exposes accidental planar serialization.
        codes = np.arange(-32768, 32768, dtype=np.int32)
        wire = np.column_stack((codes, codes[::-1])).astype("<i2")
        pcm = wire.tobytes()
        decoded = decode_pcm(pcm, 48000, 2)
        self.assertEqual(decoded.shape, (65536, 2))
        self.assertEqual(decoded.dtype, np.dtype(np.float32))
        np.testing.assert_array_equal(decoded, wire.astype(np.float32) / 32768)
        for values, expected in ((decoded, wire),
                                 (np.asfortranarray(decoded), wire),
                                 (decoded[::-1, ::-1], wire[::-1, ::-1]),
                                 (decoded[::2], wire[::2]),
                                 (decoded.astype(">f4"), wire)):
            with self.subTest(strides=values.strides, dtype=values.dtype):
                before = values.copy()
                self.assertEqual(encode_pcm(values), expected.tobytes())
                np.testing.assert_array_equal(values, before)
        decoded[0, 0] = 0
        self.assertEqual(pcm, wire.tobytes())

    def test_mono_column_views_match_flat_wire_codes(self):
        # A one-column numeric array is an allowed mono shape, including
        # read-only and strided views. It must serialize like a flat vector.
        codes = np.arange(-32768, 32768, dtype=np.int32).astype("<i2")
        for dtype in (np.float32, np.float64, np.dtype(">f4")):
            storage = np.zeros((len(codes), 3), dtype=dtype)
            storage[:, 1] = codes.astype(np.float64) / 32768
            before = storage.tobytes()
            storage.setflags(write=False)
            for view, expected in ((storage[:, 1:2], codes),
                                   (storage[::-1, 1:2], codes[::-1]),
                                   (storage[::3, 1:2], codes[::3])):
                with self.subTest(dtype=dtype, strides=view.strides):
                    self.assertEqual(encode_pcm(view), expected.tobytes())
                    self.assertEqual(encode_pcm(view[:, 0]), expected.tobytes())
                    self.assertEqual(storage.tobytes(), before)

    def test_pcm16_midpoints_and_adjacent_floats(self):
        # Integer arithmetic gives the independent ties-to-even oracle.
        lower = np.arange(-32768, 32767, dtype=np.int32)
        ties = lower + (lower & 1)
        for dtype in (np.float32, np.float64):
            middle = ((lower + 0.5) / 32768).astype(dtype)
            below = np.nextafter(middle, dtype(-np.inf))
            above = np.nextafter(middle, dtype(np.inf))
            for label, samples, expected in (("below", below, lower),
                                              ("tie", middle, ties),
                                              ("above", above, lower + 1)):
                with self.subTest(dtype=dtype, position=label):
                    before = samples.copy()
                    self.assertEqual(encode_pcm(samples),
                                     expected.astype("<i2").tobytes())
                    np.testing.assert_array_equal(samples, before)

    def test_float16_pcm_saturation_matches_float32_reference(self):
        # Exhaust all finite binary16 values, including both signs of zero,
        # subnormals, rounding ties and values outside the normalized range.
        values = np.arange(65536, dtype=np.uint16).view(np.float16)
        values = values[np.isfinite(values)]
        self.assertEqual(encode_pcm(values), encode_pcm(values.astype(np.float32)))
        rails = np.array([-2, -1, 0, 1, 2], dtype=np.float16)
        self.assertEqual(np.frombuffer(encode_pcm(rails), dtype="<i2").tolist(),
                         [-32768, -32768, 0, 32767, 32767])

    def test_pcm_duration_boundary_for_every_wire_format(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    frames = rate * 30
                    unit = bytes((0x34, 0x12)) * channels
                    payload = unit * frames
                    decoded = decode_pcm(payload, rate, channels)
                    shape = (frames,) if channels == 1 else (frames, channels)
                    self.assertEqual(decoded.shape, shape)
                    self.assertEqual(encode_pcm(decoded), payload)
                    accepted = PCMFrame(payload, rate, channels, 0, 100.0)
                    self.assertEqual(accepted.frames, frames)
                    self.assertEqual(accepted.duration_s, 30.0)
                    oversized = payload + unit
                    with self.assertRaises(ValueError):
                        decode_pcm(oversized, rate, channels)
                    with self.assertRaises(ValueError):
                        PCMFrame(oversized, rate, channels, 0, 100.0)

    def test_format_and_resource_refusals(self):
        for pcm, rate, channels in ((b"", 48000, 1), (b"x", 48000, 1),
                                     (b"xxxx", 96000, 1), (b"xxxx", 48000, 3),
                                     (bytearray(b"xx"), 48000, 1)):
            with self.subTest(rate=rate, channels=channels, length=len(pcm)):
                with self.assertRaises(ValueError):
                    PCMFrame(pcm, rate, channels, 0, 100.0)
        with self.assertRaises(ValueError):
            PCMFrame(b"\0\0", 48000, 1, True, 100.0)
        with self.assertRaises(ValueError):
            PCMFrame(b"\0\0", 48000, 1, 0, float("nan"))
        with self.assertRaises(ValueError):
            PCMFrame(b"\0\0" * (8000 * 30 + 1), 8000, 1, 0, 100.0)
        with self.assertRaises(ValueError):
            encode_pcm(np.array([np.nan]))
        with self.assertRaises(ValueError):
            decode_pcm(b"xx", 48000, 2)

    def test_capture_timestamps_outside_float_range_are_refused(self):
        for capture, onset in ((10**400, None), (-(10**400), None),
                               (100.0, 10**400), (100.0, -(10**400))):
            with self.subTest(capture=capture, onset=onset):
                with self.assertRaises(ValueError):
                    PCMFrame(bytes(2), 48000, 1, 0, capture,
                             speech_onset_monotonic=onset)
        self.assertEqual(PCMFrame(bytes(2), 48000, 1, 0, 100,
                                 speech_onset_monotonic=100).onset_monotonic, 100)

    def test_source_span_int63_boundary_and_resampling(self):
        limit = 2**63
        pcm = bytes(4)
        original = PCMFrame(pcm, 48000, 1, limit - 1, 100.0,
                            source_start_frame=limit - 3,
                            source_sample_rate=44100, source_frame_count=2)
        result = resample_frame(original, 16000)
        self.assertEqual(result.frames, 1)
        self.assertEqual(result.sequence, limit - 1)
        self.assertEqual(result.source_start_frame + result.source_frame_count,
                         limit - 1)
        self.assertEqual(result.source_sample_rate, 44100)
        self.assertEqual(original.pcm, pcm)
        for changes in ({"source_start_frame": limit - 2},
                        {"source_start_frame": -1},
                        {"source_start_frame": True},
                        {"source_frame_count": 3},
                        {"source_frame_count": 0},
                        {"source_frame_count": -1},
                        {"source_frame_count": True},
                        {"source_frame_count": np.int64(2)},
                        {"source_frame_count": limit},
                        {"source_sample_rate": 96000},
                        {"source_sample_rate": 44100.0},
                        {"sequence": limit},
                        {"sequence": -1}):
            with self.subTest(changes=changes):
                with self.assertRaises(ValueError):
                    dataclasses.replace(original, **changes)

    def test_complex_pcm_is_refused_instead_of_discarding_quadrature(self):
        for values in (np.array([0.1 + 0.2j]), np.array([0.1 + 0j]),
                       np.array([[0.1 + 0.2j, -0.1 + 0.3j]])):
            with self.subTest(shape=values.shape):
                with self.assertRaises(ValueError):
                    encode_pcm(values)
        self.assertEqual(encode_pcm(np.array([0.5, -0.5])), bytes((0, 64, 0, 192)))

    def test_nonnumeric_pcm_dtypes_are_rejected_as_validation_errors(self):
        for values in (np.array(["0.5"]), np.array([0.5], dtype=object),
                       np.array(["2026-12-20"], dtype="datetime64[D]"),
                       np.array([1], dtype="timedelta64[s]"),
                       np.array([(0.5,)], dtype=[("sample", "f4")])):
            with self.subTest(dtype=values.dtype):
                with self.assertRaises(ValueError):
                    encode_pcm(values)
        for dtype in (np.bool_, np.int16, np.uint16, np.float32, np.float64):
            with self.subTest(dtype=dtype):
                self.assertEqual(encode_pcm(np.array([0, 1], dtype=dtype)),
                                 bytes((0, 0, 255, 127)))

    def test_integer_pcm_extrema_saturate_without_wrap_or_input_mutation(self):
        # Integer arrays represent normalized amplitude, not raw PCM codes.
        # In particular uint64 must never wrap via a signed intermediate.
        for dtype in (np.int8, np.int16, np.int32, np.int64,
                      np.uint8, np.uint16, np.uint32, np.uint64):
            limits = np.iinfo(dtype)
            if limits.min < 0:
                values = [limits.min, -2, -1, 0, 1, 2, limits.max]
                expected = [-32768, -32768, -32768, 0, 32767, 32767, 32767]
            else:
                values = [0, 1, 2, limits.max]
                expected = [0, 32767, 32767, 32767]
            data = np.array(values, dtype=dtype)
            codes = np.array(expected, dtype="<i2")
            stereo = np.column_stack((data, data[::-1]))
            wire = np.column_stack((codes, codes[::-1])).astype("<i2")
            for samples, result in ((data, codes), (data[::-1], codes[::-1]),
                                    (stereo, wire), (stereo[::-1, ::-1], wire[::-1, ::-1])):
                with self.subTest(dtype=dtype, shape=samples.shape, strides=samples.strides):
                    original = samples.copy()
                    self.assertEqual(encode_pcm(samples), result.tobytes())
                    np.testing.assert_array_equal(samples, original)

    def test_nonfinite_pcm_is_refused_in_every_float_width_and_channel(self):
        for dtype in (np.float16, np.float32, np.float64, np.longdouble):
            for bad in (np.nan, np.inf, -np.inf):
                for channel in (0, 1):
                    with self.subTest(dtype=dtype, bad=bad, channel=channel):
                        samples = np.zeros((3, 2), dtype=dtype)
                        samples[1, channel] = bad
                        original = samples.tobytes()
                        with self.assertRaises(ValueError):
                            encode_pcm(samples)
                        self.assertEqual(samples.tobytes(), original)

    def test_high_quality_whole_segment_resampling_preserves_source(self):
        t = np.arange(48000) / 48000
        source = frame(0.2 * np.sin(2 * np.pi * 1000 * t) + 0.2 * np.sin(2 * np.pi * 12000 * t))
        original = source.pcm
        result = resample_frame(source, 16000, mono=True)
        self.assertEqual(result.frames, 16000)
        self.assertEqual(result.sample_rate, 16000)
        self.assertEqual(source.pcm, original)
        self.assertEqual(result.source_sample_rate, 48000)
        self.assertEqual(result.source_frame_count, 48000)
        spectrum = np.abs(np.fft.rfft(result.samples()))
        self.assertGreater(spectrum[1000], 1500)
        self.assertLess(spectrum[4000], spectrum[1000] * 0.02)
        self.assertIs(resample_frame(source, 48000), source)
        with self.assertRaises(ValueError):
            StreamingSegmenter().feed(result)

    def test_resample_rate_matrix_preserves_silent_channel_and_source_span(self):
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for source_rate in rates:
            frames = source_rate // 100 + 1
            codes = np.zeros((frames, 2), dtype="<i2")
            codes[:, 0] = 4096
            original = PCMFrame(codes.tobytes(), source_rate, 2, 7, 100.0,
                                123, 100.001)
            for target_rate in rates:
                with self.subTest(source=source_rate, target=target_rate):
                    result = resample_frame(original, target_rate)
                    expected = (frames * target_rate + source_rate - 1) // source_rate
                    self.assertEqual(result.frames, expected)
                    self.assertEqual(result.channels, 2)
                    self.assertEqual(result.sample_rate, target_rate)
                    self.assertEqual(result.source_sample_rate, source_rate)
                    self.assertEqual(result.source_frame_count, frames)
                    self.assertEqual(result.source_start_frame, 123)
                    self.assertEqual(result.sequence, 7)
                    self.assertEqual(result.capture_monotonic, 100.0)
                    self.assertEqual(result.speech_onset_monotonic, 100.001)
                    samples = result.samples()
                    self.assertTrue(np.any(samples[:, 0] != 0))
                    np.testing.assert_array_equal(samples[:, 1], np.zeros(expected))
                    self.assertEqual(original.pcm, codes.tobytes())
                    if source_rate == target_rate:
                        self.assertIs(result, original)

    def test_downmix_pcm16_half_ties_and_resampled_source_provenance(self):
        # Averaging adjacent codes yields exact half-LSB ties, independent
        # of channel order; the expected even code is computed in integers.
        lower = np.arange(-32768, 32767, dtype=np.int32)
        expected = (lower + (lower & 1)).astype("<i2").tobytes()
        for channels in ((lower, lower + 1), (lower + 1, lower)):
            wire = np.column_stack(channels).astype("<i2").tobytes()
            original = PCMFrame(wire, 48000, 2, 3, 100.0, 900, 100.001)
            mixed = resample_frame(original, 48000, mono=True)
            self.assertEqual(mixed.pcm, expected)
            self.assertEqual(mixed.channels, 1)
            self.assertEqual(mixed.source_frame_count, len(lower))
            self.assertEqual(original.pcm, wire)

        # Opposite channels cancel exactly before filtering. A subsequent
        # resample must retain the original capture span, not the intermediate.
        codes = np.arange(-200, 201, dtype=np.int32) * 100
        wire = np.column_stack((codes, -codes)).astype("<i2").tobytes()
        original = PCMFrame(wire, 44100, 2, 4, 101.0, 1234, 101.001)
        first = resample_frame(original, 16000, mono=True)
        first_count = (len(codes) * 16000 + 44099) // 44100
        self.assertEqual(first.pcm, bytes(first_count * 2))
        final = resample_frame(first, 48000)
        self.assertEqual(final.pcm, bytes(first_count * 3 * 2))
        self.assertEqual(final.sample_rate, 48000)
        self.assertEqual(final.channels, 1)
        for field in ("source_start_frame", "source_sample_rate",
                      "source_frame_count", "sequence", "capture_monotonic",
                      "speech_onset_monotonic"):
            self.assertEqual(getattr(final, field), getattr(original, field))
        self.assertEqual(original.pcm, wire)

    def test_model_copy_requires_explicit_boolean_downmix(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            original = frame(np.array([[0.5, -0.25], [-0.5, 0.25]]), rate=rate)
            for value in (None, 0, 1, "false", "true", [], np.bool_(True)):
                with self.subTest(rate=rate, value=value):
                    with self.assertRaises(ValueError):
                        resample_frame(original, rate, mono=value)
            self.assertIs(resample_frame(original, rate, mono=False), original)
            downmixed = resample_frame(original, rate, mono=True)
            self.assertEqual(downmixed.channels, 1)
            self.assertEqual(downmixed.source_frame_count, 2)
            self.assertEqual(downmixed.source_sample_rate, rate)
            np.testing.assert_array_equal(downmixed.samples(), [0.125, -0.125])
            self.assertEqual(original.channels, 2)

    def test_short_resample_matrix_preserves_capture_provenance(self):
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for rate in rates:
            for target in rates:
                for channels in (1, 2):
                    for count in (1, 17):
                        with self.subTest(rate=rate, target=target,
                                          channels=channels, count=count):
                            pcm = bytes(count * channels * 2)
                            original = PCMFrame(pcm, rate, channels, 17, 100.0,
                                                123, 100.0)
                            result = resample_frame(original, target)
                            expected = (count * target + rate - 1) // rate
                            self.assertEqual(result.frames, expected)
                            self.assertEqual(result.pcm, bytes(expected * channels * 2))
                            self.assertEqual(result.sample_rate, target)
                            self.assertEqual(result.channels, channels)
                            for field in ("sequence", "capture_monotonic",
                                          "source_start_frame", "speech_onset_monotonic",
                                          "source_sample_rate", "source_frame_count"):
                                self.assertEqual(getattr(result, field),
                                                 getattr(original, field))
                            self.assertEqual(original.pcm, pcm)
                            if target == rate:
                                self.assertIs(result, original)

    def test_max_duration_resample_preserves_exact_boundary_and_provenance(self):
        # Exact maximum duration must remain admissible after rational
        # rate conversion, including a downmix and a repeated model copy.
        for source_rate, target_rate in ((22050, 48000), (48000, 22050),
                                         (44100, 16000), (16000, 44100)):
            for channels in (1, 2):
                for mono in (False, True):
                    with self.subTest(source=source_rate, target=target_rate,
                                      channels=channels, mono=mono):
                        payload = bytes(source_rate * 30 * channels * 2)
                        original = PCMFrame(payload, source_rate, channels, 9,
                                            123.0, 17, 123.125)
                        result = resample_frame(original, target_rate, mono=mono)
                        expected_channels = 1 if mono else channels
                        self.assertEqual(result.channels, expected_channels)
                        self.assertEqual(result.sample_rate, target_rate)
                        self.assertEqual(result.frames, target_rate * 30)
                        self.assertEqual(result.duration_s, 30.0)
                        self.assertEqual(result.pcm,
                                         bytes(target_rate * 30 * expected_channels * 2))
                        for attr in ("source_start_frame", "source_sample_rate",
                                     "source_frame_count", "sequence",
                                     "capture_monotonic", "speech_onset_monotonic"):
                            self.assertEqual(getattr(result, attr), getattr(original, attr))
                        self.assertIs(resample_frame(result, target_rate), result)
                        self.assertIs(original.pcm, payload)

    def test_stereo_resampling_matches_independent_mono_channels(self):
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        # Asymmetric, non-silent channels expose cross-channel contamination.
        t = np.arange(257, dtype=np.int32)
        left = ((t * 127 + 19) % 16001 - 8000).astype("<i2")
        right = ((t * 593 + 113) % 24001 - 12000).astype("<i2")
        stereo = np.column_stack((left, right)).astype("<i2").tobytes()
        for src in rates:
            original = PCMFrame(stereo, src, 2, 11, 100.0,
                                source_start_frame=19, speech_onset_monotonic=100.01)
            for dst in rates:
                with self.subTest(src=src, dst=dst):
                    result = resample_frame(original, dst)
                    channels = [resample_frame(PCMFrame(x.tobytes(), src, 1, 11, 100.0), dst)
                                for x in (left, right)]
                    expected = np.column_stack([np.frombuffer(x.pcm, dtype="<i2")
                                                for x in channels]).astype("<i2").tobytes()
                    self.assertEqual(result.pcm, expected)
                    self.assertEqual(result.frames, (257 * dst + src - 1) // src)
                    self.assertEqual((result.sequence, result.capture_monotonic,
                                      result.source_start_frame, result.speech_onset_monotonic,
                                      result.source_sample_rate, result.source_frame_count),
                                     (11, 100.0, 19, 100.01, src, 257))
                    self.assertEqual(original.pcm, stereo)
                    if src == dst:
                        self.assertIs(result, original)

    def test_repeated_model_conversion_retains_original_capture_coordinates(self):
        # Model-to-model conversion must never re-anchor the original stream.
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        codes = np.arange(113, dtype=np.int32) * 113 - 6000
        stereo = np.column_stack((codes, -codes)).astype("<i2").tobytes()
        original = PCMFrame(stereo, 44100, 2, 27, 93.0, 2**63 - 114, None)
        for intermediate in rates:
            first = resample_frame(original, intermediate)
            saved = first.pcm
            for target in rates:
                with self.subTest(intermediate=intermediate, target=target):
                    final = resample_frame(first, target, mono=True)
                    n = (first.frames * target + intermediate - 1) // intermediate
                    self.assertEqual(final.pcm, bytes(n * 2))
                    self.assertEqual((final.frames, final.channels, final.sample_rate),
                                     (n, 1, target))
                    self.assertEqual((final.source_start_frame, final.source_frame_count,
                                      final.source_sample_rate, final.sequence,
                                      final.capture_monotonic, final.speech_onset_monotonic,
                                      final.onset_monotonic),
                                     (2**63 - 114, 113, 44100, 27, 93.0, None, 93.0))
                    self.assertEqual(first.pcm, saved)
                    self.assertEqual(original.pcm, stereo)
                    self.assertIs(resample_frame(final, target, mono=True), final)

    def test_stereo_kept_until_model_copy(self):
        t = np.arange(9600) / 48000
        x = np.column_stack((0.2 * np.sin(2 * np.pi * 12000 * t), np.zeros_like(t)))
        original = frame(x)
        resampled = resample_frame(original, 16000, mono=True)
        self.assertEqual(original.channels, 2)
        self.assertEqual(resampled.channels, 1)
        self.assertEqual(original.frames, 9600)
        self.assertEqual(resampled.frames, 3200)

    def test_continuous_speech_emits_without_waiting_six_seconds(self):
        segmenter = StreamingSegmenter()
        rate = 48000
        t = np.arange(rate * 3) / rate
        source = encode_pcm(0.1 * np.sin(2 * np.pi * 220 * t))
        outputs, first_at = [], None
        for index in range(150):
            packet = source[index * 1920:(index + 1) * 1920]
            emitted = segmenter.feed(PCMFrame(packet, rate, 1, index, 100 + index * 0.02, index * 960))
            if emitted and first_at is None:
                first_at = (index + 1) * 0.02
            outputs.extend(emitted)
        outputs.extend(segmenter.flush())
        self.assertLessEqual(first_at, 1.2)
        self.assertTrue(all(x.duration_s <= 1.2 for x in outputs))
        self.assertEqual(b"".join(x.pcm for x in outputs), source)

    def test_irregular_packets_preserve_every_source_sample(self):
        rate = 44100
        count = round(rate * 1.317)
        t = np.arange(count) / rate
        pcm = encode_pcm(0.1 * np.sin(2 * np.pi * 170 * t))
        segmenter = StreamingSegmenter()
        outputs, position, sequence = [], 0, 0
        sizes = (147, 333, 1103, 73)
        while position < count:
            n = min(sizes[sequence % len(sizes)], count - position)
            outputs.extend(segmenter.feed(PCMFrame(pcm[position * 2:(position + n) * 2],
                                                   rate, 1, sequence, 100 + position / rate, position)))
            position += n
            sequence += 1
        outputs.extend(segmenter.flush())
        self.assertEqual(b"".join(x.pcm for x in outputs), pcm)
        self.assertTrue(all(x.duration_s <= 1.2 for x in outputs))
        for output in outputs:
            self.assertEqual(output.capture_monotonic, 100 + output.source_start_frame / rate)
            self.assertEqual(output.onset_monotonic, output.capture_monotonic)

    def test_short_final_utterance_and_silence(self):
        segmenter = StreamingSegmenter()
        segmenter.feed(frame(np.ones(9600) * 0.1))
        out = segmenter.flush()
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0].frames, 9600)
        silent = StreamingSegmenter()
        self.assertEqual(silent.feed(frame(np.zeros(48000))), [])
        self.assertEqual(silent.flush(), [])

    def test_preroll_keeps_capture_and_real_speech_onset_distinct(self):
        segmenter = StreamingSegmenter()
        segmenter.feed(frame(np.zeros(9600)))
        segmenter.feed(frame(np.ones(9600) * 0.1, seq=1, start=9600))
        result = segmenter.flush()[0]
        self.assertAlmostEqual(result.capture_monotonic, 100.08)
        self.assertAlmostEqual(result.speech_onset_monotonic, 100.2)
        self.assertEqual(result.source_start_frame, 3840)

    def test_discontinuities_require_explicit_reset(self):
        segmenter = StreamingSegmenter()
        segmenter.feed(frame(np.zeros(960)))
        with self.assertRaises(ValueError):
            segmenter.feed(frame(np.zeros(960), seq=2, start=960))
        segmenter.reset()
        self.assertEqual(segmenter.feed(frame(np.zeros(960), seq=2, start=960)), [])
        with self.assertRaises(ValueError):
            segmenter.feed(frame(np.zeros(960), seq=3, start=9999))

    def test_rejected_packets_leave_pending_audio_and_capture_anchor_intact(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    count = rate * 13 // 10 + 3
                    codes = (np.arange(count, dtype=np.int32) % 101 + 4000).astype("<i2")
                    wire = codes.tobytes() if channels == 1 else np.column_stack(
                        (codes, -codes)).astype("<i2").tobytes()
                    width = channels * 2
                    # Split inside a 20 ms analysis block and retain a final tail.
                    cut = rate // 50 + 1
                    first = PCMFrame(wire[:cut * width], rate, channels, 9, 200.0, 123)
                    rest = PCMFrame(wire[cut * width:], rate, channels, 10,
                                    200.0 + cut / rate, 123 + cut)
                    reference = StreamingSegmenter()
                    expected = reference.feed(first) + reference.feed(rest) + reference.flush()
                    actual = StreamingSegmenter()
                    outputs = actual.feed(first)
                    for invalid in (
                        dataclasses.replace(rest, sequence=9),
                        dataclasses.replace(rest, sequence=11),
                        dataclasses.replace(rest, source_start_frame=rest.source_start_frame - 1),
                        dataclasses.replace(rest, source_start_frame=rest.source_start_frame + 1),
                        dataclasses.replace(rest, source_frame_count=rest.frames + 1),
                        PCMFrame(bytes(2 * (3 - channels)), rate, 3 - channels, 10,
                                 rest.capture_monotonic, rest.source_start_frame),
                    ):
                        with self.assertRaises(ValueError):
                            actual.feed(invalid)
                    outputs += actual.feed(rest) + actual.flush()
                    self.assertEqual(outputs, expected)
                    self.assertEqual(b"".join(output.pcm for output in outputs), wire)
                    self.assertEqual(actual.flush(), [])

    def test_context_overlap_preserves_source_across_irregular_packets(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    count = rate * 47 // 20 + 3
                    codes = (np.arange(count, dtype=np.int32) % 107 + 4000).astype("<i2")
                    wire = codes.tobytes() if channels == 1 else np.column_stack(
                        (codes, -codes)).astype("<i2").tobytes()
                    width = channels * 2
                    segmenter = StreamingSegmenter(context_ms=100)
                    outputs, pos, seq = [], 0, 0
                    sizes = (rate // 50 - 1, 1, rate // 7 + 3, 13)
                    while pos < count:
                        n = min(sizes[seq % len(sizes)], count - pos)
                        outputs += segmenter.feed(PCMFrame(
                            wire[pos * width:(pos + n) * width], rate, channels,
                            seq, 100.0 + pos / rate, 777 + pos))
                        pos += n
                        seq += 1
                    outputs += segmenter.flush()
                    self.assertEqual(len(outputs), 3)
                    for i, output in enumerate(outputs):
                        start = i * (rate * 11 // 10)
                        end = min(start + rate * 6 // 5, count)
                        self.assertEqual(output.sequence, i)
                        self.assertEqual(output.source_start_frame, 777 + start)
                        self.assertEqual(output.source_frame_count, end - start)
                        self.assertEqual(output.capture_monotonic, 100.0 + start / rate)
                        self.assertEqual(output.pcm, wire[start * width:end * width])
                    self.assertEqual(segmenter.flush(), [])

    def test_reset_discards_pending_overlap_and_capture_origin(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            with self.subTest(rate=rate):
                segmenter = StreamingSegmenter(context_ms=100)
                count = rate * 13 // 10 + 1
                old = PCMFrame(bytes((0x34, 0x12)) * count, rate, 1,
                               50, 100.0, 1000)
                self.assertEqual(len(segmenter.feed(old)), 1)
                segmenter.reset()
                self.assertEqual(segmenter.flush(), [])
                fresh_rate = 8000 if rate != 8000 else 48000
                count = fresh_rate * 3 // 10 + 3
                wire = bytes((0x78, 0x56, 0x88, 0xa9)) * count
                new = PCMFrame(wire, fresh_rate, 2, 0, 200.0, 7)
                reference = StreamingSegmenter(context_ms=100)
                expected = reference.feed(new) + reference.flush()
                actual = segmenter.feed(new) + segmenter.flush()
                self.assertEqual(actual, expected)
                self.assertEqual(len(actual), 1)
                self.assertEqual(actual[0].sequence, 0)
                self.assertEqual(actual[0].capture_monotonic, 200.0)
                self.assertEqual(actual[0].source_start_frame, 7)
                self.assertEqual(actual[0].pcm, wire)
                self.assertEqual(segmenter.flush(), [])

    def test_pause_after_forced_window_ends_continuation(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for tail_ms in (40, 140):
                    with self.subTest(rate=rate, channels=channels, tail_ms=tail_ms):
                        width = channels * 2
                        speech = rate * 6 // 5
                        gap = rate // 5
                        tail = rate * tail_ms // 1000
                        first = bytes((0x34, 0x12)) * channels * speech
                        silence = bytes(width * gap)
                        second = bytes((0x78, 0x56)) * channels * tail
                        wire = first + silence + second
                        seg = StreamingSegmenter(context_ms=100)
                        outputs = []
                        pos = seq = 0
                        sizes = (rate // 50 - 1, 3, rate // 9 + 1)
                        while pos < speech + gap + tail:
                            n = min(sizes[seq % len(sizes)], speech + gap + tail - pos)
                            outputs += seg.feed(PCMFrame(
                                wire[pos * width:(pos + n) * width], rate, channels,
                                seq, 100.0 + pos / rate, 91 + pos))
                            pos += n
                            seq += 1
                        outputs += seg.flush()
                        self.assertEqual(len(outputs), 1 if tail_ms == 40 else 2)
                        self.assertEqual(outputs[0].pcm, first)
                        self.assertEqual(outputs[0].source_start_frame, 91)
                        if tail_ms == 140:
                            # The pause expires continuation; only the new
                            # pre-roll and independent speech may be emitted.
                            pre = rate * 120 // 1000
                            start = speech + gap - pre
                            self.assertEqual(outputs[1].sequence, 1)
                            self.assertEqual(outputs[1].source_start_frame, 91 + start)
                            self.assertEqual(outputs[1].source_frame_count, pre + tail)
                            self.assertEqual(outputs[1].capture_monotonic, 100.0 + start / rate)
                            self.assertEqual(outputs[1].speech_onset_monotonic,
                                             100.0 + (speech + gap) / rate)
                            self.assertEqual(outputs[1].pcm, bytes(width * pre) + second)
                        self.assertEqual(seg.flush(), [])

    def test_flush_is_idempotent_and_next_packet_keeps_source_anchor(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    seg = StreamingSegmenter(context_ms=100)
                    count = rate // 5 + 1
                    self.assertEqual(seg.flush(), [])
                    for index, sample in enumerate((bytes((0x34, 0x12)), bytes((0x78, 0x56)))):
                        wire = sample * channels * count
                        pos = index * count
                        self.assertEqual(seg.feed(PCMFrame(
                            wire, rate, channels, 10 + index, 100.0 + pos / rate,
                            91 + pos)), [])
                        out = seg.flush()
                        self.assertEqual(len(out), 1)
                        self.assertEqual(out[0].pcm, wire)
                        self.assertEqual(out[0].source_start_frame, 91 + pos)
                        self.assertEqual(out[0].capture_monotonic, 100.0 + pos / rate)
                        self.assertEqual(out[0].sequence, index)
                        self.assertEqual(seg.flush(), [])

    def test_minimum_voice_threshold_with_partial_analysis_block(self):
        # A sample, not a rounded analysis block, is the minimum-duration unit.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                minimum = rate * 120 // 1000
                for delta in (-1, 0, 1):
                    with self.subTest(rate=rate, channels=channels, delta=delta):
                        count = minimum + delta
                        width = channels * 2
                        wire = bytes((0x34, 0x12)) * channels * count
                        segmenter = StreamingSegmenter(context_ms=100)
                        cut = rate // 50 - 1
                        outputs = segmenter.feed(PCMFrame(
                            wire[:cut * width], rate, channels, 12, 100.0, 91))
                        outputs += segmenter.feed(PCMFrame(
                            wire[cut * width:], rate, channels, 13,
                            100.0 + cut / rate, 91 + cut))
                        self.assertEqual(outputs, [])
                        outputs = segmenter.flush()
                        self.assertEqual(len(outputs), int(delta >= 0))
                        if outputs:
                            self.assertEqual(outputs[0].pcm, wire)
                            self.assertEqual(outputs[0].source_frame_count, count)
                            self.assertEqual(outputs[0].source_start_frame, 91)
                            self.assertEqual(outputs[0].capture_monotonic, 100.0)
                            self.assertEqual(outputs[0].speech_onset_monotonic, 100.0)
                            self.assertEqual(outputs[0].sequence, 0)
                        self.assertEqual(segmenter.flush(), [])

    def test_minimum_voice_excludes_preroll_and_internal_quiet_block(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                step = rate // 50
                width = 2 * channels
                for delta in (-1, 0, 1):
                    with self.subTest(rate=rate, channels=channels, delta=delta):
                        voice = bytes((0x34, 0x12)) * channels
                        wire = (bytes(2 * step * width) + voice * (3 * step)
                                + bytes(step * width) + voice * (3 * step + delta))
                        seg = StreamingSegmenter(context_ms=100)
                        outputs = []
                        pos = seq = 0
                        count = len(wire) // width
                        while pos < count:
                            n = min((step - 1, 3, step + 1)[seq % 3], count - pos)
                            outputs += seg.feed(PCMFrame(
                                wire[pos * width:(pos + n) * width], rate, channels,
                                seq, 100.0 + pos / rate, 91 + pos))
                            pos += n
                            seq += 1
                        self.assertEqual(outputs, [])
                        outputs = seg.flush()
                        self.assertEqual(len(outputs), int(delta >= 0))
                        if outputs:
                            out = outputs[0]
                            self.assertEqual(out.pcm, wire)
                            self.assertEqual(out.source_start_frame, 91)
                            self.assertEqual(out.source_frame_count, count)
                            self.assertEqual(out.capture_monotonic, 100.0)
                            self.assertEqual(out.speech_onset_monotonic, 100.0 + 2 * step / rate)
                            self.assertEqual(out.sequence, 0)
                        self.assertEqual(seg.flush(), [])

    def test_capture_anchor_ignores_later_packet_timestamp_jitter(self):
        # Capture time is anchored to the first packet and source sample
        # positions, not to subsequent transport timestamps.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    width = channels * 2
                    count = rate * 47 // 20 + 3
                    codes = (np.arange(count, dtype=np.int32) % 101 + 4000).astype("<i2")
                    wire = codes.tobytes() if channels == 1 else np.column_stack(
                        (codes, -codes)).astype("<i2").tobytes()
                    ref = StreamingSegmenter(context_ms=100)
                    expected = ref.feed(PCMFrame(wire, rate, channels, 7, 100.0, 91))
                    expected += ref.flush()
                    self.assertEqual(len(expected), 3)
                    seg = StreamingSegmenter(context_ms=100)
                    outputs, pos, seq = [], 0, 0
                    while pos < count:
                        n = min((rate // 50 - 1, 3, rate // 7 + 1)[seq % 3], count - pos)
                        jitter = 0.0 if seq == 0 else (0.07 if seq % 2 else -0.04)
                        outputs += seg.feed(PCMFrame(
                            wire[pos * width:(pos + n) * width], rate, channels,
                            7 + seq, 100.0 + pos / rate + jitter, 91 + pos))
                        pos += n
                        seq += 1
                    outputs += seg.flush()
                    self.assertEqual(outputs, expected)
                    self.assertEqual(seg.flush(), [])

    def test_configurable_window_and_context_sample_spans(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for max_ms in (400, 800):
                    for context_ms in (0, 60, 120):
                        with self.subTest(rate=rate, channels=channels,
                                          max_ms=max_ms, context_ms=context_ms):
                            window = rate * max_ms // 1000
                            overlap = rate * context_ms // 1000
                            count = window + 2 * (window - overlap) + 3
                            width = channels * 2
                            codes = (np.arange(count, dtype=np.int32) % 113 + 4000).astype("<i2")
                            wire = codes.tobytes() if channels == 1 else np.column_stack(
                                (codes, -codes)).astype("<i2").tobytes()
                            seg = StreamingSegmenter(target_ms=400, max_ms=max_ms,
                                                     context_ms=context_ms)
                            outputs, pos, seq = [], 0, 0
                            while pos < count:
                                n = min((rate // 50 - 1, 3, rate // 7 + 1)[seq % 3],
                                        count - pos)
                                outputs += seg.feed(PCMFrame(
                                    wire[pos * width:(pos + n) * width], rate, channels,
                                    seq, 100.0 + pos / rate, 91 + pos))
                                pos += n
                                seq += 1
                            outputs += seg.flush()
                            self.assertEqual(len(outputs), 4)
                            for i, out in enumerate(outputs):
                                start = i * (window - overlap)
                                end = min(start + window, count)
                                onset = start + (overlap if i else 0)
                                self.assertEqual(out.sequence, i)
                                self.assertEqual(out.source_start_frame, 91 + start)
                                self.assertEqual(out.source_frame_count, end - start)
                                self.assertEqual(out.capture_monotonic, 100.0 + start / rate)
                                self.assertEqual(out.speech_onset_monotonic, 100.0 + onset / rate)
                                self.assertEqual(out.pcm, wire[start * width:end * width])
                            self.assertEqual(seg.flush(), [])

    def test_target_window_closes_at_three_quiet_blocks(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    step = rate // 50
                    width = channels * 2
                    voice = bytes((0x34, 0x12)) * channels
                    second = bytes((0x78, 0x56)) * channels
                    seg = StreamingSegmenter(target_ms=400, max_ms=800,
                                             pause_ms=180, context_ms=100)
                    first = voice * (20 * step)
                    pos = 0
                    for seq, pcm in enumerate((first, bytes(2 * step * width))):
                        self.assertEqual(seg.feed(PCMFrame(
                            pcm, rate, channels, seq, 100.0 + pos / rate,
                            91 + pos)), [])
                        pos += len(pcm) // width
                    quiet = bytes(step * width)
                    # A partial third quiet block does not yet close the window.
                    self.assertEqual(seg.feed(PCMFrame(
                        quiet[:-width], rate, channels, 2, 100.0 + pos / rate,
                        91 + pos)), [])
                    pos += step - 1
                    outputs = seg.feed(PCMFrame(quiet[-width:], rate, channels,
                                                3, 100.0 + pos / rate, 91 + pos))
                    pos += 1
                    self.assertEqual(len(outputs), 1)
                    self.assertEqual(outputs[0].pcm, first + bytes(3 * step * width))
                    self.assertEqual(outputs[0].source_frame_count, 23 * step)
                    self.assertEqual(outputs[0].source_start_frame, 91)
                    self.assertEqual(outputs[0].sequence, 0)
                    # A natural boundary must not carry forced-window context.
                    gap = bytes(10 * step * width)
                    tail = second * (6 * step + 3)
                    outputs = seg.feed(PCMFrame(gap + tail, rate, channels, 4,
                                                100.0 + pos / rate, 91 + pos))
                    outputs += seg.flush()
                    self.assertEqual(len(outputs), 1)
                    out = outputs[0]
                    self.assertEqual(out.sequence, 1)
                    self.assertEqual(out.pcm, bytes(6 * step * width) + tail)
                    self.assertEqual(out.source_start_frame, 91 + pos + 4 * step)
                    self.assertEqual(out.source_frame_count, 12 * step + 3)
                    self.assertEqual(out.capture_monotonic, 100.0 + (pos + 4 * step) / rate)
                    self.assertEqual(out.speech_onset_monotonic, 100.0 + (pos + 10 * step) / rate)
                    self.assertEqual(seg.flush(), [])

    def test_single_capture_packet_emits_multiple_windows_and_short_tail(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    width = 2 * channels
                    count = rate * 34 // 10 + 3
                    codes = (np.arange(count, dtype=np.int32) % 127 + 4000).astype("<i2")
                    wire = codes.tobytes() if channels == 1 else np.column_stack(
                        (codes, -codes)).astype("<i2").tobytes()
                    seg = StreamingSegmenter(context_ms=100)
                    out = seg.feed(PCMFrame(wire, rate, channels, 9, 100.0, 777))
                    self.assertEqual(len(out), 3)
                    out += seg.flush()
                    self.assertEqual(len(out), 4)
                    for i, packet in enumerate(out):
                        start = i * rate * 11 // 10
                        end = min(start + rate * 12 // 10, count)
                        onset = 0 if i == 0 else start + rate // 10
                        self.assertEqual(packet.sequence, i)
                        self.assertEqual(packet.source_start_frame, 777 + start)
                        self.assertEqual(packet.source_frame_count, end - start)
                        self.assertEqual(packet.capture_monotonic, 100.0 + start / rate)
                        self.assertEqual(packet.speech_onset_monotonic, 100.0 + onset / rate)
                        self.assertEqual(packet.pcm, wire[start * width:end * width])
                    self.assertEqual(seg.flush(), [])

    def test_packetization_invariant_across_pause_and_forced_window(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    block = rate // 50
                    width = 2 * channels
                    voice = bytes((0x34, 0x12)) * channels
                    wire = (bytes(8 * block * width) + voice * (75 * block)
                            + bytes(15 * block * width)
                            + voice * (9 * block + 3))
                    count = len(wire) // width

                    def collect(sizes):
                        seg = StreamingSegmenter(context_ms=100)
                        out, pos, seq = [], 0, 0
                        while pos < count:
                            n = min(sizes[seq % len(sizes)], count - pos)
                            out += seg.feed(PCMFrame(
                                wire[pos * width:(pos + n) * width],
                                rate, channels, seq, 100.0 + pos / rate, 91 + pos))
                            pos += n
                            seq += 1
                        out += seg.flush()
                        self.assertEqual(seg.flush(), [])
                        return out

                    reference = collect((count,))
                    self.assertGreaterEqual(len(reference), 3)
                    for sizes in ((block,), (1, block - 1, block + 3, 7),
                                  (2 * block + 1, 11, 5 * block - 3)):
                        actual = collect(sizes)
                        self.assertEqual(actual, reference)

    def test_segmentation_preserves_source_span_near_int63_limit(self):
        # Exercise a forced window and a partial final analysis block at the
        # largest legal exclusive source endpoint, without narrowing positions.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    width = 2 * channels
                    forced = rate * 6 // 5
                    count = forced + rate // 10 + 3
                    origin = (2**63 - 1) - count
                    pcm = bytes((0x34, 0x12)) * channels * count
                    seg = StreamingSegmenter(context_ms=100)
                    split = forced - 1
                    self.assertEqual(seg.feed(PCMFrame(
                        pcm[:split * width], rate, channels, 2**63 - 2,
                        100.0, origin)), [])
                    out = seg.feed(PCMFrame(
                        pcm[split * width:], rate, channels, 2**63 - 1,
                        100.0 + split / rate, origin + split))
                    self.assertEqual(len(out), 1)
                    out += seg.flush()
                    self.assertEqual(len(out), 2)
                    start = forced - rate // 10
                    for i, (a, b) in enumerate(((0, forced), (start, count))):
                        self.assertEqual(out[i].sequence, i)
                        self.assertEqual(out[i].source_start_frame, origin + a)
                        self.assertEqual(out[i].source_frame_count, b - a)
                        self.assertEqual(out[i].capture_monotonic, 100.0 + a / rate)
                        self.assertEqual(out[i].pcm, pcm[a * width:b * width])
                    self.assertEqual(out[1].source_start_frame +
                                     out[1].source_frame_count, 2**63 - 1)
                    self.assertEqual(out[1].speech_onset_monotonic,
                                     100.0 + forced / rate)
                    self.assertEqual(seg.flush(), [])

    def test_reset_restores_adaptive_floor_before_fresh_capture(self):
        # A previous quiet capture must not bias the next speaker's VAD.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for old_code, fresh_code, expected_count in ((0, 30, 0), (35, 50, 1)):
                    with self.subTest(rate=rate, channels=channels, old=old_code):
                        seg = StreamingSegmenter(context_ms=100)
                        count = rate * 4
                        old = int(old_code).to_bytes(2, "little") * channels * count
                        self.assertEqual(seg.feed(PCMFrame(
                            old, rate, channels, 9, 100.0, 123)), [])
                        self.assertNotAlmostEqual(seg.noise_floor, seg.initial_noise)
                        seg.reset()
                        self.assertEqual(seg.noise_floor, seg.initial_noise)
                        self.assertEqual(seg.flush(), [])
                        count = rate * 120 // 1000
                        wire = int(fresh_code).to_bytes(2, "little") * channels * count
                        fresh = PCMFrame(wire, rate, channels, 0, 200.0, 7)
                        ref = StreamingSegmenter(context_ms=100)
                        expected = ref.feed(fresh) + ref.flush()
                        actual = seg.feed(fresh) + seg.flush()
                        self.assertEqual(actual, expected)
                        self.assertEqual(len(actual), expected_count)
                        if actual:
                            self.assertEqual(actual[0].pcm, wire)
                            self.assertEqual(actual[0].source_start_frame, 7)
                            self.assertEqual(actual[0].sequence, 0)
                            self.assertEqual(actual[0].speech_onset_monotonic, 200.0)
                        self.assertEqual(seg.flush(), [])

    def test_initial_refused_model_copy_does_not_bind_capture(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    source_rate = 16000 if rate == 8000 else 8000
                    raw = PCMFrame(bytes((0, 16)) * (source_rate // 5),
                                   source_rate, 1, 91, 900.0, 555)
                    model = resample_frame(raw, rate)
                    seg = StreamingSegmenter(context_ms=100)
                    with self.assertRaises(ValueError):
                        seg.feed(model)
                    self.assertEqual(seg.flush(), [])
                    count = rate * 13 // 10 + 1
                    fresh = PCMFrame(bytes((0, 16)) * channels * count,
                                     rate, channels, 7, 100.0, 23)
                    ref = StreamingSegmenter(context_ms=100)
                    expected = ref.feed(fresh) + ref.flush()
                    actual = seg.feed(fresh) + seg.flush()
                    self.assertEqual(actual, expected)
                    self.assertEqual(len(actual), 2)
                    self.assertEqual(actual[0].source_start_frame, 23)
                    self.assertEqual(actual[0].capture_monotonic, 100.0)
                    self.assertEqual(actual[0].sequence, 0)
                    self.assertEqual(actual[-1].source_start_frame +
                                     actual[-1].frames, 23 + count)
                    self.assertEqual(seg.flush(), [])

    def test_minimal_window_without_preroll_preserves_short_continuation(self):
        # At the lower legal window bound, a forced split still permits a
        # sub-minimum voiced tail, even when context and preroll are disabled.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    width = 2 * channels
                    forced = rate * 400 // 1000
                    count = forced + 1
                    wire = bytes((0x34, 0x12)) * channels * count
                    seg = StreamingSegmenter(target_ms=400, max_ms=400,
                                             preroll_ms=0, context_ms=0)
                    first = seg.feed(PCMFrame(wire[:forced * width],
                                              rate, channels, 7, 100.0, 91))
                    self.assertEqual(len(first), 1)
                    self.assertEqual(first[0].pcm, wire[:forced * width])
                    self.assertEqual(first[0].source_start_frame, 91)
                    self.assertEqual(first[0].sequence, 0)
                    self.assertEqual(seg.feed(PCMFrame(
                        wire[forced * width:], rate, channels, 8,
                        100.0 + forced / rate, 91 + forced)), [])
                    tail = seg.flush()
                    self.assertEqual(len(tail), 1)
                    self.assertEqual(tail[0].pcm, wire[forced * width:])
                    self.assertEqual(tail[0].source_start_frame, 91 + forced)
                    self.assertEqual(tail[0].source_frame_count, 1)
                    self.assertEqual(tail[0].capture_monotonic, 100.0 + forced / rate)
                    self.assertEqual(tail[0].speech_onset_monotonic,
                                     100.0 + forced / rate)
                    self.assertEqual(tail[0].sequence, 1)
                    self.assertEqual(seg.flush(), [])

    def test_stereo_energy_does_not_cancel_opposite_phase(self):
        # The capture detector operates on original multichannel PCM. A
        # downmix before VAD would erase anti-phase speech completely.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for left, right in ((4096, -4096), (4096, 0), (0, -4096)):
                with self.subTest(rate=rate, left=left, right=right):
                    block = rate // 50
                    pre = block * 3
                    count = rate * 2 // 5
                    tail = block * 3
                    unit = np.array([left, right], dtype="<i2").tobytes()
                    wire = bytes(pre * 4) + unit * count + bytes(tail * 4)
                    seg = StreamingSegmenter(target_ms=400, max_ms=800,
                                             preroll_ms=60, pause_ms=60)
                    cut = pre + block - 1
                    self.assertEqual(seg.feed(PCMFrame(
                        wire[:cut * 4], rate, 2, 7, 100.0, 91)), [])
                    out = seg.feed(PCMFrame(
                        wire[cut * 4:], rate, 2, 8, 100.0 + cut / rate, 91 + cut))
                    self.assertEqual(len(out), 1)
                    self.assertEqual(out[0].pcm, wire)
                    self.assertEqual(out[0].source_start_frame, 91)
                    self.assertEqual(out[0].source_frame_count, pre + count + tail)
                    self.assertEqual(out[0].speech_onset_monotonic, 100.0 + pre / rate)
                    self.assertEqual(out[0].capture_monotonic, 100.0)
                    self.assertEqual(out[0].sequence, 0)
                    self.assertEqual(seg.flush(), [])

    def test_attenuator_preserves_stereo_relationship_and_capture_provenance(self):
        # Both channels share one gain envelope; no channel-dependent AGC.
        # Exercise attack/recovery across consecutive model-copy frames.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for db in (0.0, 6.0, 12.0):
                with self.subTest(rate=rate, db=db):
                    dsp = AdaptiveNoiseSuppressor(max_attenuation_db=db)
                    count = rate // 50
                    start = 9000
                    gain = 1.0
                    for seq, amplitude in enumerate((16, 16, 4096, 4096, 16)):
                        pcm = np.tile(np.array([amplitude, -amplitude], dtype="<i2"),
                                      (count, 1)).tobytes()
                        original = PCMFrame(pcm, rate, 2, seq, 50.0 + seq * .02,
                                            start + seq * count)
                        target = 10 ** (-db / 20) if amplitude == 16 else 1.0
                        end = gain + (target - gain) * .5
                        expected = np.rint(amplitude * np.linspace(
                            gain, end, count, dtype=np.float32)).astype(np.int16)
                        result = dsp.process(original)
                        actual = np.frombuffer(result.pcm, dtype="<i2").reshape(-1, 2)
                        np.testing.assert_array_equal(actual[:, 0], expected)
                        np.testing.assert_array_equal(actual[:, 1], -expected)
                        self.assertEqual(dataclasses.replace(result, pcm=pcm), original)
                        self.assertEqual(original.pcm, pcm)
                        self.assertAlmostEqual(dsp.gain, end)
                        gain = end

    def test_segmenter_duration_configuration_rejects_invalid_types_and_bounds(self):
        fields = ("target_ms", "max_ms", "pause_ms", "min_voice_ms",
                  "preroll_ms", "context_ms")
        for field in fields:
            for value in (True, False, None, 400.0, "400", np.int64(400), 21):
                with self.subTest(field=field, value=value):
                    with self.assertRaises(ValueError):
                        StreamingSegmenter(**{field: value})
        for kwargs in (
            {"target_ms": 380}, {"max_ms": 1620}, {"target_ms": 1220},
            {"pause_ms": 0}, {"pause_ms": 1200}, {"min_voice_ms": 0},
            {"min_voice_ms": 820}, {"preroll_ms": -20},
            {"preroll_ms": 680}, {"context_ms": -20}, {"context_ms": 140},
        ):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    StreamingSegmenter(**kwargs)
        for kwargs in (
            {"target_ms": 400, "max_ms": 400, "pause_ms": 20,
             "min_voice_ms": 20, "preroll_ms": 0, "context_ms": 0},
            {"target_ms": 1600, "max_ms": 1600, "pause_ms": 1580,
             "min_voice_ms": 20, "preroll_ms": 1560, "context_ms": 1560},
        ):
            with self.subTest(kwargs=kwargs):
                segmenter = StreamingSegmenter(**kwargs)
                self.assertEqual(segmenter.flush(), [])
                for field, value in kwargs.items():
                    self.assertEqual(getattr(segmenter, field), value)

    def test_segmenter_rejects_invalid_adaptive_threshold_configuration(self):
        invalid = (None, True, False, "0.01", 2+0j, 10**400, -(10**400),
                   float("nan"), float("inf"), -float("inf"))
        for name, bounds in (("noise_floor", (0, -0.001, 0.05001)),
                             ("threshold_ratio", (1, 0, 8.0001))):
            for value in invalid + bounds:
                with self.subTest(name=name, value=value):
                    with self.assertRaises(ValueError):
                        StreamingSegmenter(**{name: value})
        for floor, ratio in ((0.0005, 2.5), (0.05, 8), (0.01, 2)):
            with self.subTest(floor=floor, ratio=ratio):
                segmenter = StreamingSegmenter(noise_floor=floor, threshold_ratio=ratio)
                self.assertEqual(segmenter.noise_floor, floor)
                self.assertEqual(segmenter.threshold_ratio, ratio)
                segmenter.reset()
                self.assertEqual(segmenter.noise_floor, floor)

    def test_attenuator_rejects_invalid_numeric_configuration(self):
        for value in (None, True, False, "6", 6+0j, 10**400,
                      -(10**400), float("nan"), float("inf"),
                      -float("inf"), -0.01, 12.01):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    AdaptiveNoiseSuppressor(max_attenuation_db=value)
        for value in (0, 0.0, 6, 6.5, 12, 12.0):
            with self.subTest(value=value):
                self.assertAlmostEqual(
                    AdaptiveNoiseSuppressor(max_attenuation_db=value).minimum_gain,
                    10 ** (-value / 20))

    def test_zero_attenuation_is_bit_exact_across_frame_lengths(self):
        # A disabled attenuator must not change even the asymmetric signed
        # PCM16 endpoints, including single-frame and long-frame calls.
        codes = np.arange(-32768, 32768, dtype=np.int32).astype("<i2")
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    dsp = AdaptiveNoiseSuppressor(max_attenuation_db=0)
                    data = codes if channels == 1 else np.column_stack(
                        (codes, codes[::-1])).astype("<i2")
                    pos = 0
                    seq = 0
                    for count in (1, rate // 50, rate // 25 + 1,
                                  65536 - 2 - rate // 50 - rate // 25):
                        pcm = data[pos:pos + count].tobytes()
                        original = PCMFrame(pcm, rate, channels, seq,
                                            100.0 + pos / rate, 91 + pos)
                        self.assertEqual(dsp.process(original), original)
                        self.assertEqual(dsp.gain, 1.0)
                        pos += count
                        seq += 1
                    self.assertEqual(pos, 65536)

    def test_attenuation_preserves_resampled_model_copy_provenance(self):
        # Attenuation must not replace original capture coordinates with
        # those of the model-rate PCM, even after a non-integral resample.
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for target in rates:
            for mono in (False, True):
                with self.subTest(target=target, mono=mono):
                    codes = np.tile(np.array([16, 8], dtype="<i2"), (1921, 1))
                    original = PCMFrame(codes.tobytes(), 48000, 2, 19,
                                        100.0, 9001, 100.001)
                    model = resample_frame(original, target, mono=mono)
                    dsp = AdaptiveNoiseSuppressor(max_attenuation_db=12)
                    result = dsp.process(model)
                    self.assertEqual(dataclasses.replace(result, pcm=model.pcm), model)
                    self.assertEqual(result.source_sample_rate, 48000)
                    self.assertEqual(result.source_frame_count, 1921)
                    self.assertEqual(result.source_start_frame, 9001)
                    before = np.frombuffer(model.pcm, dtype="<i2").astype(np.int32)
                    after = np.frombuffer(result.pcm, dtype="<i2").astype(np.int32)
                    self.assertTrue(np.all(np.abs(after) <= np.abs(before)))
                    self.assertLess(dsp.gain, 1.0)
                    self.assertEqual(original.pcm, codes.tobytes())

    def test_attenuator_never_amplifies_or_changes_format(self):
        dsp = AdaptiveNoiseSuppressor()
        original = frame(np.ones(960) * 0.0005)
        quiet = dsp.process(original)
        self.assertEqual(quiet.sample_rate, 48000)
        self.assertGreaterEqual(float(np.mean(np.abs(quiet.samples()))), 0.0005 * 0.45)
        self.assertLessEqual(float(np.max(np.abs(quiet.samples()))), 0.00051)
        loud = frame(np.ones(960) * 0.1, seq=1, start=960)
        self.assertLessEqual(float(np.max(dsp.process(loud).samples())), 0.10001)


if __name__ == "__main__":
    unittest.main()
