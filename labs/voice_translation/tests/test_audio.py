import dataclasses
from decimal import Decimal
from fractions import Fraction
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

    def test_stereo_kept_until_model_copy(self):
        t = np.arange(9600) / 48000
        x = np.column_stack((0.2 * np.sin(2 * np.pi * 12000 * t), np.zeros_like(t)))
        original = frame(x)
        resampled = resample_frame(original, 16000, mono=True)
        self.assertEqual(original.channels, 2)
        self.assertEqual(resampled.channels, 1)
        self.assertEqual(original.frames, 9600)
        self.assertEqual(resampled.frames, 3200)

    def test_resample_stereo_cancellation_and_source_span_all_rates(self):
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        count = 113  # deliberately not aligned with any 20 ms packet
        codes = (np.arange(count, dtype=np.int32) * 211 - 12000)
        pcm = np.column_stack((codes, -codes)).astype("<i2").tobytes()
        for source_rate in rates:
            source = PCMFrame(pcm, source_rate, 2, 17, 100.0, 12345,
                              speech_onset_monotonic=100.001)
            for target_rate in rates:
                with self.subTest(source=source_rate, target=target_rate):
                    result = resample_frame(source, target_rate, mono=True)
                    expected = (count * target_rate + source_rate - 1) // source_rate
                    self.assertEqual(result.frames, expected)
                    self.assertEqual(result.pcm, bytes(expected * 2))
                    self.assertEqual((result.channels, result.sample_rate), (1, target_rate))
                    self.assertEqual((result.source_sample_rate, result.source_frame_count,
                                      result.source_start_frame, result.sequence,
                                      result.capture_monotonic, result.speech_onset_monotonic),
                                     (source_rate, count, 12345, 17, 100.0, 100.001))
                    self.assertEqual(source.pcm, pcm)
                    self.assertEqual(source.channels, 2)

    def test_segmenter_rejects_invalid_adaptive_threshold_configuration(self):
        for field in ("noise_floor", "threshold_ratio"):
            for value in (None, "0.01", 0.01 + 0j, object(),
                          np.array([0.01, 0.02]), float("nan"), float("inf"),
                          -(10**400), 10**400):
                with self.subTest(field=field, value=value):
                    with self.assertRaises(ValueError):
                        StreamingSegmenter(**{field: value})
        for noise, ratio in ((0.05, 8), (0.0005, 2.5),
                             (np.float32(0.001), np.float64(2.0))):
            with self.subTest(noise=noise, ratio=ratio):
                segmenter = StreamingSegmenter(noise_floor=noise,
                                               threshold_ratio=ratio)
                self.assertEqual(segmenter.noise_floor, noise)
                self.assertEqual(segmenter.threshold_ratio, ratio)

    def test_segmenter_thresholds_are_immutable_real_scalars(self):
        for field, valid in (("noise_floor", 0.001), ("threshold_ratio", 2.0)):
            for value in (np.array(valid), np.array([valid]), Decimal(str(valid))):
                with self.subTest(field=field, type=type(value)):
                    with self.assertRaises(ValueError):
                        StreamingSegmenter(**{field: value})
        segmenter = StreamingSegmenter(noise_floor=Fraction(1, 1000),
                                       threshold_ratio=np.float32(2.0))
        self.assertIs(type(segmenter.initial_noise), float)
        self.assertIs(type(segmenter.threshold_ratio), float)
        segmenter.feed(frame(np.zeros(960)))
        segmenter.reset()
        self.assertEqual(segmenter.noise_floor, 0.001)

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
