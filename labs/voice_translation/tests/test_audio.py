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

    def test_unrepresentable_capture_timestamps_are_refused(self):
        pcm = b"\0\0"
        for field in ("capture_monotonic", "speech_onset_monotonic"):
            for invalid in (10**400, -(10**400), float("inf"), float("nan")):
                kwargs = {"capture_monotonic": 100.0, field: invalid}
                with self.subTest(field=field, kind=type(invalid)):
                    with self.assertRaisesRegex(ValueError, "capture timestamp"):
                        PCMFrame(pcm, 48000, 1, 0, **kwargs)
        self.assertEqual(PCMFrame(pcm, 48000, 1, 0, 100,
                                  speech_onset_monotonic=101).onset_monotonic, 101)

    def test_complex_pcm_is_refused_instead_of_discarding_quadrature(self):
        for values in (np.array([0.1 + 0.2j]), np.array([0.1 + 0j]),
                       np.array([[0.1 + 0.2j, -0.1 + 0.3j]])):
            with self.subTest(shape=values.shape):
                with self.assertRaises(ValueError):
                    encode_pcm(values)
        self.assertEqual(encode_pcm(np.array([0.5, -0.5])), bytes((0, 64, 0, 192)))

    def test_non_numeric_pcm_is_refused_consistently(self):
        for values in (np.array(["0.5"]), np.array([0.5], dtype=object),
                       np.array(["2026-12-19"], dtype="datetime64[D]"),
                       np.array([1], dtype="timedelta64[s]")):
            with self.subTest(dtype=values.dtype):
                with self.assertRaisesRegex(ValueError, "real numeric"):
                    encode_pcm(values)
        for dtype in (np.int8, np.uint16, np.float32, np.float64, np.bool_):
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

    def test_reset_minimum_voice_exact_sample_boundary(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for delta in (-1, 0, 1):
                    with self.subTest(rate=rate, channels=channels, delta=delta):
                        def signal(n, level, seq, start, capture):
                            shape = (n,) if channels == 1 else (n, channels)
                            return frame(np.full(shape, level, dtype=np.float32),
                                         rate=rate, seq=seq, start=start, capture=capture)
                        trial = StreamingSegmenter(target_ms=400, max_ms=400,
                                                   min_voice_ms=120, context_ms=80)
                        old = signal(rate * 2 // 5 + 1, 0.125, 17, 900, 10.0)
                        self.assertEqual(len(trial.feed(old)), 1)
                        trial.reset()
                        count = rate * 120 // 1000 + delta
                        first = signal(count - 1, -0.25, 0, 700, 50.0)
                        last = signal(1, -0.25, 1, 700 + count - 1,
                                      50.0 + (count - 1) / rate)
                        self.assertEqual(trial.feed(first), [])
                        self.assertEqual(trial.feed(last), [])
                        actual = trial.flush()
                        if delta < 0:
                            self.assertEqual(actual, [])
                        else:
                            self.assertEqual(len(actual), 1)
                            self.assertEqual(actual[0].pcm, first.pcm + last.pcm)
                            self.assertEqual(actual[0].frames, count)
                            self.assertEqual(actual[0].sequence, 0)
                            self.assertEqual(actual[0].source_start_frame, 700)
                            self.assertEqual(actual[0].capture_monotonic, 50.0)
                        self.assertEqual(trial.flush(), [])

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
