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

    def test_resampling_rejects_non_boolean_channel_policy(self):
        original = frame(np.array([[0.25, -0.125], [0.125, 0.25]]))
        pcm = original.pcm
        for policy in (None, 0, 1, "false", "true", [], np.bool_(True),
                       np.array([True, False])):
            with self.subTest(policy=policy):
                with self.assertRaises(ValueError):
                    resample_frame(original, 48000, mono=policy)
        self.assertIs(resample_frame(original, 48000, mono=False), original)
        result = resample_frame(original, 48000, mono=True)
        self.assertEqual(result.channels, 1)
        self.assertEqual(result.source_frame_count, original.frames)
        self.assertEqual(original.pcm, pcm)

    def test_resampling_short_stereo_segments_preserves_capture_provenance(self):
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for source_rate in rates:
            for frames in (1, 19, 161):
                signal = np.linspace(-0.25, 0.25, frames, dtype=np.float32)
                pcm = encode_pcm(np.column_stack((signal, -signal)))
                origin = PCMFrame(pcm, source_rate, 2, 42, 123.5,
                                  98765, 123.5)
                for target_rate in rates:
                    with self.subTest(source=source_rate, target=target_rate,
                                      frames=frames):
                        model = resample_frame(origin, target_rate, mono=True)
                        expected = (frames * target_rate + source_rate - 1) // source_rate
                        self.assertEqual(model.frames, expected)
                        self.assertEqual(model.pcm, bytes(2 * expected))
                        self.assertEqual((model.sample_rate, model.channels),
                                         (target_rate, 1))
                        self.assertEqual((model.sequence, model.capture_monotonic,
                                          model.onset_monotonic, model.source_start_frame,
                                          model.source_sample_rate, model.source_frame_count),
                                         (42, 123.5, 123.5, 98765, source_rate, frames))
                        second = resample_frame(model, 16000)
                        self.assertEqual(second.source_sample_rate, source_rate)
                        self.assertEqual(second.source_frame_count, frames)
                        self.assertEqual(second.source_start_frame, 98765)
                        self.assertEqual(second.capture_monotonic, 123.5)
                        self.assertEqual(second.pcm, bytes(2 * second.frames))
                        self.assertEqual(origin.pcm, pcm)
                        self.assertEqual(origin.channels, 2)

    def test_model_copy_at_terminal_source_span_preserves_provenance(self):
        limit = 2**63 - 1
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for source_rate in rates:
            for channels in (1, 2):
                count = 19
                signal = np.linspace(-0.25, 0.125, count, dtype=np.float32)
                samples = signal if channels == 1 else np.column_stack((signal, signal / 2))
                pcm = encode_pcm(samples)
                original = PCMFrame(pcm, source_rate, channels, limit, 10.0,
                                    limit - count, 10.0001)
                for target_rate in rates:
                    with self.subTest(source=source_rate, target=target_rate, channels=channels):
                        model = resample_frame(original, target_rate, mono=True)
                        expected = (count * target_rate + source_rate - 1) // source_rate
                        self.assertEqual((model.frames, model.channels), (expected, 1))
                        self.assertEqual(dataclasses.replace(
                            model, pcm=pcm, sample_rate=source_rate, channels=channels,
                            model_copy=False), original)
                        self.assertEqual(model.source_start_frame + model.source_frame_count, limit)
                        self.assertTrue(np.any(model.samples()))
                        self.assertIs(original.pcm, pcm)
                        self.assertEqual(model.model_copy,
                                         target_rate != source_rate or channels != 1)
                        if model.model_copy:
                            with self.assertRaises(ValueError):
                                StreamingSegmenter().feed(model)

    def test_terminal_resampled_continuation_refusal_is_atomic(self):
        limit = 2**63 - 1
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for rate in rates:
            for channels in (1, 2):
                shape = lambda n: (n,) if channels == 1 else (n, channels)
                n = rate // 50 + 3
                count = rate * 120 // 1000
                first = frame(np.full(shape(n), 0.125, dtype=np.float32),
                              rate=rate, seq=limit - 1, start=limit - count, capture=10.0)
                last = frame(np.full(shape(count - n), -0.25, dtype=np.float32),
                             rate=rate, seq=limit, start=limit - count + n,
                             capture=10.0 + n / rate)
                ref = StreamingSegmenter(target_ms=400, max_ms=400)
                self.assertEqual(ref.feed(first), [])
                expected = ref.feed(last) + ref.flush()
                self.assertEqual(len(expected), 1)
                self.assertEqual(expected[0].pcm, first.pcm + last.pcm)
                self.assertEqual(expected[0].source_start_frame + expected[0].source_frame_count,
                                 limit)
                for target in rates:
                    if target == rate:
                        continue
                    with self.subTest(rate=rate, channels=channels, target=target):
                        poison = dataclasses.replace(last, pcm=encode_pcm(
                            np.full(shape(last.frames), 0.75, dtype=np.float32)))
                        derived = resample_frame(poison, target, mono=True)
                        trial = StreamingSegmenter(target_ms=400, max_ms=400)
                        self.assertEqual(trial.feed(first), [])
                        with self.assertRaisesRegex(ValueError, "original capture"):
                            trial.feed(derived)
                        self.assertEqual(trial.feed(last) + trial.flush(), expected)
                        self.assertEqual(trial.flush(), [])

    def test_terminal_same_rate_downmix_refusal_preserves_stereo(self):
        limit = 2**63 - 1
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            with self.subTest(rate=rate):
                count = rate * 120 // 1000
                n = rate // 50 + 3
                first = frame(np.tile([0.125, -0.25], (n, 1)), rate=rate,
                              seq=limit - 1, start=limit - count, capture=10.0)
                last = frame(np.tile([-0.375, 0.25], (count - n, 1)), rate=rate,
                             seq=limit, start=limit - count + n,
                             capture=10.0 + n / rate)
                ref = StreamingSegmenter(target_ms=400, max_ms=400)
                self.assertEqual(ref.feed(first), [])
                expected = ref.feed(last) + ref.flush()
                self.assertEqual(len(expected), 1)
                self.assertEqual(expected[0].pcm, first.pcm + last.pcm)
                self.assertEqual(expected[0].channels, 2)
                self.assertEqual(expected[0].source_start_frame +
                                 expected[0].source_frame_count, limit)
                derived = resample_frame(last, rate, mono=True)
                self.assertEqual((derived.sample_rate, derived.frames,
                                  derived.channels), (rate, last.frames, 1))
                self.assertEqual(derived.source_frame_count, last.frames)
                trial = StreamingSegmenter(target_ms=400, max_ms=400)
                self.assertEqual(trial.feed(first), [])
                with self.assertRaisesRegex(ValueError, "original capture"):
                    trial.feed(derived)
                self.assertEqual(trial.feed(last) + trial.flush(), expected)
                self.assertEqual(trial.flush(), [])

    def test_same_rate_downmix_refusal_after_flush_preserves_stream(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            with self.subTest(rate=rate):
                n = rate * 120 // 1000
                limit = 2**63 - 1
                first = frame(np.tile([0.125, -0.25], (n, 1)), rate=rate,
                              seq=limit - 1, start=limit - 2*n, capture=10.0)
                last = frame(np.tile([-0.375, 0.25], (n, 1)), rate=rate,
                             seq=limit, start=limit - n, capture=10.0 + n / rate)
                ref = StreamingSegmenter(target_ms=400, max_ms=400)
                trial = StreamingSegmenter(target_ms=400, max_ms=400)
                first_output = ref.feed(first) + ref.flush()
                self.assertEqual(len(first_output), 1)
                self.assertEqual(trial.feed(first) + trial.flush(), first_output)
                poison = dataclasses.replace(last, pcm=encode_pcm(
                    np.tile([0.75, 0.5], (n, 1))))
                derived = resample_frame(poison, rate, mono=True)
                for _ in range(2):
                    with self.assertRaisesRegex(ValueError, "original capture"):
                        trial.feed(derived)
                    self.assertEqual(trial.flush(), [])
                expected = ref.feed(last) + ref.flush()
                self.assertEqual(len(expected), 1)
                self.assertEqual(expected[0].pcm, last.pcm)
                self.assertEqual(expected[0].source_start_frame, limit - n)
                self.assertEqual(expected[0].source_frame_count, n)
                self.assertEqual(trial.feed(last) + trial.flush(), expected)
                self.assertEqual(trial.flush(), [])

    def test_same_rate_downmix_refusals_without_intermediate_flush(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            with self.subTest(rate=rate):
                n = rate * 120 // 1000
                limit = 2**63 - 1
                first = frame(np.tile([0.125, -0.25], (n, 1)), rate=rate,
                              seq=limit - 1, start=limit - 2*n, capture=10.0)
                last = frame(np.tile([-0.375, 0.25], (n, 1)), rate=rate,
                             seq=limit, start=limit - n, capture=10.0 + n / rate)
                ref = StreamingSegmenter(target_ms=400, max_ms=400)
                trial = StreamingSegmenter(target_ms=400, max_ms=400)
                first_output = ref.feed(first) + ref.flush()
                self.assertEqual(len(first_output), 1)
                self.assertEqual(trial.feed(first) + trial.flush(), first_output)
                poison = dataclasses.replace(last, pcm=encode_pcm(
                    np.tile([0.75, 0.5], (n, 1))))
                derived = resample_frame(poison, rate, mono=True)
                for _ in range(2):
                    with self.assertRaisesRegex(ValueError, "original capture"):
                        trial.feed(derived)
                expected = ref.feed(last) + ref.flush()
                self.assertEqual(len(expected), 1)
                self.assertEqual(expected[0].pcm, last.pcm)
                self.assertEqual(expected[0].source_start_frame, limit - n)
                self.assertEqual(expected[0].source_frame_count, n)
                self.assertEqual(trial.feed(last) + trial.flush(), expected)
                self.assertEqual(trial.flush(), [])

    def test_derived_pcm_cannot_reenter_original_capture(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            count = rate * 120 // 1000
            signal = np.linspace(0.125, 0.5, count, dtype=np.float32)
            original = frame(np.column_stack((signal, -signal / 2)), rate=rate)
            other = 48000 if rate != 48000 else 16000
            copies = (
                resample_frame(original, rate, mono=True),
                resample_frame(resample_frame(original, other), rate),
                AdaptiveNoiseSuppressor().process(original),
            )
            reference = StreamingSegmenter()
            expected = reference.feed(original) + reference.flush()
            self.assertEqual(len(expected), 1)
            self.assertEqual(expected[0].pcm, original.pcm)
            for kind, derived in enumerate(copies):
                with self.subTest(rate=rate, kind=kind):
                    self.assertTrue(derived.model_copy)
                    self.assertIs(resample_frame(derived, rate), derived)
                    self.assertEqual(derived.frames, original.frames)
                    self.assertEqual(derived.sample_rate, original.sample_rate)
                    trial = StreamingSegmenter()
                    with self.assertRaisesRegex(ValueError, "original capture"):
                        trial.feed(derived)
                    self.assertEqual(trial.feed(original) + trial.flush(), expected)
                    self.assertEqual(trial.flush(), [])

    def test_pcm_duration_limit_resampling_at_exact_boundary(self):
        for source_rate in (8000, 22050, 48000):
            for channels in (1, 2):
                count = source_rate * 30
                pcm = bytes(count * channels * 2)
                original = PCMFrame(pcm, source_rate, channels, 1, 100.0, 17)
                for target_rate in (8000, 48000):
                    with self.subTest(source=source_rate, target=target_rate, channels=channels):
                        result = resample_frame(original, target_rate)
                        self.assertEqual(result.frames, target_rate * 30)
                        self.assertEqual(result.duration_s, 30)
                        self.assertEqual(result.pcm, bytes(target_rate * 30 * channels * 2))
                        self.assertEqual((result.source_start_frame, result.source_sample_rate,
                                          result.source_frame_count), (17, source_rate, count))
                        self.assertIs(original.pcm, pcm)
                with self.assertRaises(ValueError):
                    PCMFrame(pcm + bytes(channels * 2), source_rate, channels, 1, 100.0)
                with self.assertRaises(ValueError):
                    decode_pcm(pcm + bytes(channels * 2), source_rate, channels)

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

    def test_forced_split_retains_sub_block_final_syllable(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for context_ms in (0, 80):
                    with self.subTest(rate=rate, channels=channels, context=context_ms):
                        n = rate * 6 // 5
                        shape = (n,) if channels == 1 else (n, channels)
                        tail_shape = (3,) if channels == 1 else (3, channels)
                        first = frame(np.full(shape, 0.125, dtype=np.float32),
                                      rate=rate, seq=7, start=31, capture=10.0)
                        tail = frame(np.full(tail_shape, -0.25, dtype=np.float32),
                                     rate=rate, seq=8, start=31 + n, capture=11.2)
                        segmenter = StreamingSegmenter(context_ms=context_ms)
                        prefix = segmenter.feed(first)
                        self.assertEqual(len(prefix), 1)
                        self.assertEqual(prefix[0].pcm, first.pcm)
                        self.assertEqual(segmenter.feed(tail), [])
                        final = segmenter.flush()
                        self.assertEqual(len(final), 1)
                        overlap = rate * context_ms // 1000
                        expected_pcm = first.pcm[(n - overlap) * channels * 2:] + tail.pcm
                        self.assertEqual(final[0].pcm, expected_pcm)
                        self.assertEqual(final[0].sequence, 1)
                        self.assertEqual(final[0].source_start_frame, 31 + n - overlap)
                        self.assertEqual(final[0].source_frame_count, overlap + 3)
                        self.assertAlmostEqual(final[0].capture_monotonic, 11.2 - context_ms / 1000)
                        self.assertAlmostEqual(final[0].speech_onset_monotonic, 11.2)
                        self.assertEqual(segmenter.flush(), [])

    def test_forced_split_continuation_expires_at_pause_boundary(self):
        # A forced window permits a short continuation, but a genuine
        # pause must not cause an isolated later click to be emitted.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for context_ms in (0, 80):
                    for pause_ms, delta in ((160, 0), (180, -1), (180, 0), (180, 1), (200, 0)):
                        with self.subTest(rate=rate, channels=channels,
                                          context=context_ms, pause_ms=pause_ms, delta=delta):
                            n = rate * 6 // 5
                            gap = rate * pause_ms // 1000 + delta
                            def shaped(count, value):
                                shape = (count,) if channels == 1 else (count, channels)
                                return np.full(shape, value, dtype=np.float32)
                            segmenter = StreamingSegmenter(context_ms=context_ms)
                            first = frame(shaped(n, 0.125), rate=rate, seq=7, start=31)
                            quiet = frame(shaped(gap, 0), rate=rate, seq=8, start=31+n)
                            click = frame(shaped(3, -0.25), rate=rate, seq=9, start=31+n+gap)
                            prefix = segmenter.feed(first)
                            self.assertEqual(len(prefix), 1)
                            self.assertEqual(prefix[0].pcm, first.pcm)
                            self.assertEqual(segmenter.feed(quiet), [])
                            self.assertEqual(segmenter.feed(click), [])
                            tail = segmenter.flush()
                            if gap * 1000 < 180 * rate:
                                self.assertEqual(len(tail), 1)
                                pre = rate * 120 // 1000
                                # Energy detection timestamps the start of the
                                # 20 ms block, not the first individual sample.
                                onset = gap // (rate // 50) * (rate // 50)
                                self.assertEqual(tail[0].pcm,
                                                 bytes((pre+gap-onset)*channels*2) + click.pcm)
                                self.assertEqual(tail[0].source_start_frame, 31+n+onset-pre)
                                self.assertEqual(tail[0].sequence, 1)
                                self.assertAlmostEqual(tail[0].speech_onset_monotonic,
                                                       first.capture_monotonic + (n+onset)/rate)
                            else:
                                self.assertEqual(tail, [])
                            self.assertEqual(segmenter.flush(), [])
                            # Split the pause one sample before its end, so
                            # the last packet crosses the silence/voice edge.
                            # The transport packetization must not change
                            # the continuation expiry or emitted provenance.
                            trial = StreamingSegmenter(context_ms=context_ms)
                            self.assertEqual(trial.feed(first), prefix)
                            self.assertEqual(trial.feed(frame(
                                shaped(gap - 1, 0), rate=rate, seq=8, start=31+n)), [])
                            mixed = np.concatenate((shaped(1, 0), shaped(3, -0.25)), axis=0)
                            self.assertEqual(trial.feed(frame(
                                mixed, rate=rate, seq=9, start=31+n+gap-1)), [])
                            self.assertEqual(trial.flush(), tail)
                            self.assertEqual(trial.flush(), [])
                            # Cross the edge in the opposite direction: the
                            # first packet includes only the first voiced sample.
                            trial = StreamingSegmenter(context_ms=context_ms)
                            self.assertEqual(trial.feed(first), prefix)
                            mixed = np.concatenate((shaped(gap, 0), shaped(1, -0.25)), axis=0)
                            self.assertEqual(trial.feed(frame(
                                mixed, rate=rate, seq=8, start=31+n)), [])
                            self.assertEqual(trial.feed(frame(
                                shaped(2, -0.25), rate=rate, seq=9, start=31+n+gap+1)), [])
                            self.assertEqual(trial.flush(), tail)
                            self.assertEqual(trial.flush(), [])
                            # Fragment the final click into individual samples,
                            # including a packet boundary inside the onset block.
                            trial = StreamingSegmenter(context_ms=context_ms)
                            self.assertEqual(trial.feed(first), prefix)
                            self.assertEqual(trial.feed(quiet), [])
                            for offset in range(3):
                                self.assertEqual(trial.feed(frame(
                                    shaped(1, -0.25), rate=rate, seq=9+offset,
                                    start=31+n+gap+offset)), [])
                            self.assertEqual(trial.flush(), tail)
                            self.assertEqual(trial.flush(), [])

    def test_forced_split_pause_and_click_in_one_transport_packet(self):
        # Multiple analysis blocks and a forced split can occur in one feed.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for context_ms in (0, 80):
                    for delta in (-1, 0, 1):
                        with self.subTest(rate=rate, channels=channels,
                                          context=context_ms, delta=delta):
                            n = rate * 6 // 5
                            gap = rate * 180 // 1000 + delta
                            def shaped(count, value):
                                return np.full((count, channels), value, dtype=np.float32)
                            first = frame(shaped(n, 0.125), rate=rate, seq=7, start=31)
                            quiet = frame(shaped(gap, 0), rate=rate, seq=8, start=31+n)
                            click = frame(shaped(3, -0.25), rate=rate, seq=9,
                                          start=31+n+gap)
                            aligned = StreamingSegmenter(context_ms=context_ms)
                            expected = aligned.feed(first) + aligned.feed(quiet) + aligned.feed(click)
                            expected_tail = aligned.flush()
                            self.assertEqual(len(expected), 1)
                            self.assertEqual(len(expected_tail), int(delta < 0))
                            trial = StreamingSegmenter(context_ms=context_ms)
                            combined = PCMFrame(first.pcm + quiet.pcm + click.pcm,
                                                rate, channels, 7,
                                                first.capture_monotonic, 31)
                            self.assertEqual(trial.feed(combined), expected)
                            self.assertEqual(trial.flush(), expected_tail)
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

    def test_context_segments_are_invariant_to_packetization_at_all_rates(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    step = rate // 50
                    source = np.zeros(step * 100 + 7, dtype=np.float32)
                    source[step * 8:step * 76] = 0.125
                    source[step * 88:] = -0.125
                    if channels == 2:
                        source = np.column_stack((source, source * -0.5))
                    pcm = encode_pcm(source)
                    origin, clock = 1234567, 150.25

                    def segment(sizes):
                        detector = StreamingSegmenter(target_ms=400, max_ms=600,
                                                      context_ms=80)
                        out, offset, seq = [], 0, 17
                        while offset < len(source):
                            count = min(sizes[(seq - 17) % len(sizes)], len(source) - offset)
                            out.extend(detector.feed(PCMFrame(
                                pcm[offset * channels * 2:(offset + count) * channels * 2],
                                rate, channels, seq, clock + offset / rate, origin + offset)))
                            offset += count
                            seq += 1
                        out.extend(detector.flush())
                        self.assertEqual(detector.flush(), [])
                        return out

                    expected = segment((len(source),))
                    actual = segment((1, step - 1, step + 3, 7, step * 3))
                    self.assertGreaterEqual(len(expected), 3)
                    self.assertEqual(actual, expected)
                    for seq, output in enumerate(actual):
                        self.assertEqual(output.sequence, seq)
                        offset = output.source_start_frame - origin
                        self.assertEqual(output.capture_monotonic, clock + offset / rate)
                        self.assertEqual(output.pcm, pcm[offset * channels * 2:
                                                         (offset + output.frames) * channels * 2])
                        self.assertLessEqual(output.frames, step * 30)
                        self.assertGreaterEqual(output.onset_monotonic, output.capture_monotonic)

    def test_stereo_activity_does_not_cancel_across_channels(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            step = rate // 50
            signal = np.full(step * 66 + 3, 0.125, dtype=np.float32)
            silent = np.zeros_like(signal)
            for left, right in ((signal, -signal), (signal, silent), (silent, signal)):
                with self.subTest(rate=rate, left_active=bool(left[0]),
                                  right_value=float(right[0])):
                    source = np.column_stack((left, right))
                    pcm = encode_pcm(source)
                    def run(sizes):
                        detector = StreamingSegmenter(context_ms=0)
                        out, pos, seq = [], 0, 0
                        while pos < len(source):
                            n = min(sizes[seq % len(sizes)], len(source) - pos)
                            out.extend(detector.feed(frame(
                                source[pos:pos+n], rate=rate, seq=seq,
                                start=31+pos)))
                            pos += n
                            seq += 1
                        out.extend(detector.flush())
                        self.assertEqual(detector.flush(), [])
                        return out

                    expected = run((len(source),))
                    self.assertGreaterEqual(len(expected), 2)
                    self.assertEqual(b"".join(x.pcm for x in expected), pcm)
                    actual = run((1, step - 1, step + 3, 17))
                    self.assertEqual(actual, expected)
                    self.assertTrue(all(x.channels == 2 for x in actual))
                    # Independent source oracle: default 1200 ms forced split,
                    # then the remaining six blocks and three samples.
                    self.assertEqual(len(actual), 2)
                    anchor = 100.0 + 31 / rate
                    for sequence, (output, offset, frames) in enumerate(zip(
                            actual, (0, 60 * step), (60 * step, 6 * step + 3))):
                        self.assertEqual(output.sequence, sequence)
                        self.assertEqual(output.source_start_frame, 31 + offset)
                        self.assertEqual(output.source_sample_rate, rate)
                        self.assertEqual(output.source_frame_count, frames)
                        self.assertEqual(output.frames, frames)
                        self.assertEqual(output.capture_monotonic, anchor + offset / rate)
                        self.assertEqual(output.onset_monotonic, anchor + offset / rate)
                        self.assertEqual(output.pcm, pcm[4 * offset:4 * (offset + frames)])

    def test_stereo_forced_overlap_retains_exact_channels_and_onset(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            step = rate // 50
            # Distinct, varying channels expose swapped channels and stale overlap.
            signal = np.where(np.arange(66 * step + 3) % 7, 0.125, 0.25)
            silence = np.zeros_like(signal)
            for left, right in ((signal, -signal), (signal, silence), (silence, signal)):
                with self.subTest(rate=rate, left=bool(left[0]), right=float(right[0])):
                    source = np.column_stack((left, right))
                    pcm = encode_pcm(source)
                    origin, anchor = 1234567, 150.25
                    def run(sizes):
                        detector = StreamingSegmenter(context_ms=80)
                        out, pos, seq = [], 0, 0
                        while pos < len(source):
                            n = min(sizes[seq % len(sizes)], len(source) - pos)
                            out.extend(detector.feed(PCMFrame(
                                pcm[4 * pos:4 * (pos + n)], rate, 2, seq,
                                anchor + pos / rate, origin + pos)))
                            pos += n
                            seq += 1
                        out.extend(detector.flush())
                        self.assertEqual(detector.flush(), [])
                        return out
                    actual = run((1, step - 1, step + 3, 17))
                    self.assertEqual(actual, run((len(source),)))
                    self.assertEqual(len(actual), 2)
                    for seq, (output, start, end, onset) in enumerate(zip(
                            actual, (0, 56 * step), (60 * step, len(source)),
                            (0, 60 * step))):
                        self.assertEqual(output.sequence, seq)
                        self.assertEqual(output.channels, 2)
                        self.assertEqual(output.source_start_frame, origin + start)
                        self.assertEqual(output.source_sample_rate, rate)
                        self.assertEqual(output.source_frame_count, end - start)
                        self.assertEqual(output.frames, end - start)
                        self.assertEqual(output.pcm, pcm[4 * start:4 * end])
                        self.assertEqual(output.capture_monotonic, anchor + start / rate)
                        self.assertEqual(output.onset_monotonic, anchor + onset / rate)

    def test_stereo_repeated_forced_overlap_with_channel_handoff(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for target_ms, max_ms, context_ms in (
                    (800, 1200, 80), (400, 400, 0),
                    (400, 600, 40), (800, 1600, 120)):
                with self.subTest(rate=rate, max_ms=max_ms, context_ms=context_ms):
                    step = rate // 50
                    window = max_ms // 20 * step
                    overlap = context_ms // 20 * step
                    positions = np.arange(2 * window - overlap + 6 * step + 3)
                    values = np.where(positions % 11, 0.125, 0.25)
                    left_active = (positions // step) % 2 == 0
                    source = np.column_stack((values * left_active,
                                              -values * ~left_active))
                    pcm = encode_pcm(source)
                    origin, clock = 7654321, 250.5

                    def run(sizes):
                        detector = StreamingSegmenter(target_ms=target_ms, max_ms=max_ms,
                                                      context_ms=context_ms)
                        out, pos, seq = [], 0, 41
                        while pos < len(source):
                            n = min(sizes[(seq - 41) % len(sizes)], len(source) - pos)
                            out.extend(detector.feed(PCMFrame(
                                pcm[4 * pos:4 * (pos + n)], rate, 2, seq,
                                clock + pos / rate, origin + pos)))
                            pos += n
                            seq += 1
                        out.extend(detector.flush())
                        self.assertEqual(detector.flush(), [])
                        return out

                    actual = run((step - 1, 1, step + 3, 17))
                    self.assertEqual(actual, run((len(source),)))
                    self.assertEqual(len(actual), 3)
                    for seq, (output, start, end, onset) in enumerate(zip(
                            actual, (0, window - overlap, 2 * (window - overlap)),
                            (window, 2 * window - overlap, len(source)),
                            (0, window, 2 * window - overlap))):
                        self.assertEqual(output.sequence, seq)
                        self.assertEqual(output.channels, 2)
                        self.assertEqual(output.source_sample_rate, rate)
                        self.assertEqual(output.source_start_frame, origin + start)
                        self.assertEqual(output.source_frame_count, end - start)
                        self.assertEqual(output.frames, end - start)
                        self.assertEqual(output.pcm, pcm[4 * start:4 * end])
                        self.assertEqual(output.capture_monotonic, clock + start / rate)
                        self.assertEqual(output.onset_monotonic, clock + onset / rate)

    def test_repeated_forced_overlap_flush_without_phantom_segment(self):
        # The retained context alone must never become another utterance.
        # A new voiced sample, unlike a quiet tail, must survive flush.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for target_ms, max_ms, context_ms in (
                    (400, 400, 0), (400, 600, 40),
                    (800, 1200, 80), (800, 1600, 120)):
                step = rate // 50
                window = max_ms // 20 * step
                overlap = context_ms // 20 * step
                boundary = 2 * window - overlap
                for tail, loud in ((0, False), (1, False), (step + 1, False),
                                   (1, True)):
                    with self.subTest(rate=rate, max_ms=max_ms,
                                      context_ms=context_ms, tail=tail, loud=loud):
                        source = np.zeros((boundary + tail, 2), dtype=np.float32)
                        source[:boundary, 0] = 0.125
                        source[:boundary, 1] = -0.25
                        if loud:
                            source[boundary:, 1] = -0.25
                        pcm = encode_pcm(source)
                        origin, clock = 56789, 12.5

                        def run(sizes):
                            detector = StreamingSegmenter(target_ms=target_ms,
                                                          max_ms=max_ms,
                                                          context_ms=context_ms)
                            output, pos, seq = [], 0, 0
                            while pos < len(source):
                                n = min(sizes[seq % len(sizes)], len(source) - pos)
                                output.extend(detector.feed(PCMFrame(
                                    pcm[4 * pos:4 * (pos + n)], rate, 2, seq,
                                    clock + pos / rate, origin + pos)))
                                pos += n
                                seq += 1
                            self.assertEqual(len(output), 2)
                            output.extend(detector.flush())
                            self.assertEqual(detector.flush(), [])
                            return output

                        actual = run((step - 1, 1, step + 3))
                        self.assertEqual(actual, run((len(source),)))
                        spans = [(0, window, 0),
                                 (window - overlap, boundary, window)]
                        if loud:
                            spans.append((boundary - overlap, boundary + tail,
                                          boundary))
                        self.assertEqual(len(actual), len(spans))
                        for seq, (out, (start, end, onset)) in enumerate(zip(actual, spans)):
                            self.assertEqual(out.sequence, seq)
                            self.assertEqual(out.source_start_frame, origin + start)
                            self.assertEqual(out.source_frame_count, end - start)
                            self.assertEqual(out.pcm, pcm[4 * start:4 * end])
                            self.assertEqual(out.capture_monotonic, clock + start / rate)
                            self.assertEqual(out.onset_monotonic, clock + onset / rate)

    def test_repeated_split_quiet_preroll_and_continuation_expiry(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for target, maximum, context in ((400, 400, 0), (400, 600, 40),
                                               (800, 1200, 80), (800, 1600, 120)):
                step = rate // 50
                window = maximum // 20 * step
                overlap = context // 20 * step
                boundary = 2 * window - overlap
                for quiet in (1, 8, 9):
                    with self.subTest(rate=rate, maximum=maximum, quiet=quiet):
                        onset = boundary + quiet * step
                        source = np.zeros((onset + 1, 2), dtype=np.float32)
                        source[:boundary, 0] = 0.125
                        source[:boundary, 1] = -0.25
                        source[onset, 1] = -0.25
                        pcm = encode_pcm(source)
                        origin, clock = 12345, 25.5

                        def run(sizes):
                            detector = StreamingSegmenter(target_ms=target,
                                                          max_ms=maximum,
                                                          context_ms=context)
                            out, pos, seq = [], 0, 0
                            while pos < len(source):
                                n = min(sizes[seq % len(sizes)], len(source) - pos)
                                out.extend(detector.feed(PCMFrame(
                                    pcm[4 * pos:4 * (pos + n)], rate, 2, seq,
                                    clock + pos / rate, origin + pos)))
                                pos += n
                                seq += 1
                            self.assertEqual(len(out), 2)
                            out.extend(detector.flush())
                            self.assertEqual(detector.flush(), [])
                            return out

                        actual = run((step - 1, 1, step + 3))
                        self.assertEqual(actual, run((len(source),)))
                        spans = [(0, window, 0),
                                 (window - overlap, boundary, window)]
                        if quiet < 9:
                            start = max(boundary - overlap, onset - 6 * step)
                            spans.append((start, onset + 1, onset))
                        self.assertEqual(len(actual), len(spans))
                        for seq, (out, (start, end, voiced)) in enumerate(zip(actual, spans)):
                            self.assertEqual(out.sequence, seq)
                            self.assertEqual(out.source_start_frame, origin + start)
                            self.assertEqual(out.source_frame_count, end - start)
                            self.assertEqual(out.pcm, pcm[4 * start:4 * end])
                            self.assertEqual(out.capture_monotonic, clock + start / rate)
                            self.assertEqual(out.onset_monotonic, clock + voiced / rate)

    def test_stereo_forced_boundary_flush_has_no_context_only_replay(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for context_ms in (0, 40, 120):
                for tail_kind in (0, 1, 2):
                    with self.subTest(rate=rate, context_ms=context_ms, tail_kind=tail_kind):
                        delta = int(tail_kind != 0)
                        voiced_tail = int(tail_kind == 1)
                        step = rate // 50
                        window = 20 * step
                        overlap = context_ms // 20 * step
                        count = 2 * window - overlap + delta
                        positions = np.arange(count)
                        left = np.where(positions % 3, 0.125, 0.25)
                        if tail_kind == 2:
                            left[-1] = 0.0
                        source = np.column_stack((left, -left))
                        pcm = encode_pcm(source)
                        origin, clock = 125, 40.0
                        def run(cuts, *, jitter=False, reuse=False):
                            detector = StreamingSegmenter(target_ms=400, max_ms=400,
                                                          context_ms=context_ms)
                            if reuse:
                                # Leave an old capture anchor and a partial tail behind.
                                if reuse in ("both", "channels", "rate"):
                                    old_rate = rate
                                    if reuse != "channels":
                                        old_rate = 16000 if rate != 16000 else 8000
                                    old_channels = 2 if reuse == "rate" else 1
                                    old_frames = old_rate * 2 // 5 + 1
                                    old_signal = np.full((old_frames, old_channels), 0.2)
                                    old_pcm = encode_pcm(old_signal)
                                    old = detector.feed(PCMFrame(
                                        old_pcm, old_rate, old_channels, 19, 200.0, 50000))
                                else:
                                    old = detector.feed(PCMFrame(
                                        pcm[:4 * (window + 1)], rate, 2, 0, 2.0, 3))
                                self.assertEqual(len(old), 1)
                                detector.reset()
                            out, pos = [], 0
                            for seq, end in enumerate(cuts):
                                if end == pos:
                                    continue
                                # Subsequent packet timestamps are metadata, not a new
                                # origin for the sample-index timeline.
                                capture = clock + pos / rate
                                if jitter and pos:
                                    capture += 0.075 if seq % 2 else -0.035
                                out.extend(detector.feed(PCMFrame(
                                    pcm[4 * pos:4 * end], rate, 2, seq,
                                    capture, origin + pos)))
                                pos = end
                            self.assertEqual(pos, count)
                            self.assertEqual(len(out), 2)
                            tail = detector.flush()
                            self.assertEqual(len(tail), voiced_tail)
                            self.assertEqual(detector.flush(), [])
                            return out + tail

                        boundary = count - delta
                        out = run((boundary - 1, count))
                        self.assertEqual(out, run((count,)))
                        self.assertEqual(out, run((window, boundary, count)))
                        self.assertEqual(out, run((1, window - 1, window + 1,
                                                   boundary - 1, count), jitter=True))
                        self.assertEqual(out, run((1, window - 1, window + 1,
                                                   boundary - 1, count), jitter=True, reuse=True))
                        # A reset must also discard the old channel count, rate,
                        # sequence, and source origin, not just the timestamp.
                        for previous_format in ("both", "channels", "rate"):
                            with self.subTest(previous_format=previous_format):
                                self.assertEqual(out, run((1, window - 1, window + 1,
                                                           boundary - 1, count),
                                                          jitter=True, reuse=previous_format))
                        expected = [(0, window, 0),
                                    (window - overlap, 2 * window - overlap, window)]
                        if voiced_tail:
                            expected.append((2 * window - 2 * overlap, count, count - 1))
                        for seq, (item, (start, end, onset)) in enumerate(zip(out, expected)):
                            self.assertEqual(item.sequence, seq)
                            self.assertEqual(item.channels, 2)
                            self.assertEqual(item.source_sample_rate, rate)
                            self.assertEqual(item.source_start_frame, origin + start)
                            self.assertEqual(item.source_frame_count, end - start)
                            self.assertEqual(item.pcm, pcm[4 * start:4 * end])
                            self.assertEqual(item.capture_monotonic, clock + start / rate)
                            self.assertEqual(item.onset_monotonic, clock + onset / rate)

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

    def test_segmenter_rejects_invalid_adaptive_threshold_types(self):
        for field, values in (
            ("noise_floor", (None, "0.001", complex(0.001), float("nan"),
                             float("inf"), 0, -0.001, 0.051, True)),
            ("threshold_ratio", (None, "2.5", complex(2.5), float("nan"),
                                 float("inf"), 1, 9, True)),
        ):
            for value in values:
                with self.subTest(field=field, value=value):
                    with self.assertRaises(ValueError):
                        StreamingSegmenter(**{field: value})
        for noise, ratio in ((0.0005, 2), (0.05, 8.0)):
            segmenter = StreamingSegmenter(noise_floor=noise, threshold_ratio=ratio)
            segmenter.reset()
            self.assertEqual(segmenter.noise_floor, noise)

    def test_attenuator_rejects_unrepresentable_configuration(self):
        for value in (10**400, -(10**400), float("nan"), float("inf"),
                      -1, 13, None, "6", True):
            with self.subTest(kind=type(value), value=value):
                with self.assertRaises(ValueError):
                    AdaptiveNoiseSuppressor(max_attenuation_db=value)
        for value in (0, 6.0, 12):
            self.assertGreater(AdaptiveNoiseSuppressor(
                max_attenuation_db=value).minimum_gain, 0)

    def test_rejected_packet_preserves_pending_samples_and_context(self):
        rate = 16000
        source = np.full(16000, 0.125, dtype=np.float32)
        first = frame(source[:333], rate=rate, seq=7, start=50)
        rest = frame(source[333:], rate=rate, seq=8, start=383)
        clean = StreamingSegmenter(context_ms=80)
        expected = clean.feed(first) + clean.feed(rest) + clean.flush()
        trial = StreamingSegmenter(context_ms=80)
        actual = trial.feed(first)
        for bad in (dataclasses.replace(rest, sequence=9),
                    dataclasses.replace(rest, source_start_frame=384),
                    frame(source[333:], rate=32000, seq=8, start=383)):
            with self.assertRaises(ValueError):
                trial.feed(bad)
        actual += trial.feed(rest) + trial.flush()
        self.assertEqual(actual, expected)
        self.assertTrue(actual)

    def test_reset_and_derived_frame_refusal_preserve_segment_boundaries(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    step = rate // 50
                    def chunk(count, seq, start, capture):
                        shape = (count,) if channels == 1 else (count, channels)
                        return frame(np.full(shape, 0.125, dtype=np.float32),
                                     rate=rate, seq=seq, start=start, capture=capture)
                    first = chunk(step + 3, 7, 31, 10.0)
                    rest = chunk(rate - first.frames, 8, 31 + first.frames,
                                 10.0 + first.frames / rate)
                    clean = StreamingSegmenter(context_ms=80)
                    expected = clean.feed(first) + clean.feed(rest) + clean.flush()
                    trial = StreamingSegmenter(context_ms=80)
                    actual = trial.feed(first)
                    alternate = 16000 if rate != 16000 else 48000
                    for derived in (dataclasses.replace(rest, source_sample_rate=alternate),
                                    dataclasses.replace(rest, source_frame_count=rest.frames + 1)):
                        with self.assertRaises(ValueError):
                            trial.feed(derived)
                    actual += trial.feed(rest) + trial.flush()
                    self.assertTrue(expected)
                    self.assertEqual(actual, expected)
                    self.assertEqual(trial.flush(), [])

                    # Reset discards an incomplete active utterance and its
                    # pending sample tail, including the old clock origin.
                    trial.feed(chunk(step * 8 + 3, 9, 31 + rate, 11.0))
                    trial.reset()
                    fresh = chunk(rate, 0, 900, 50.0)
                    reference = StreamingSegmenter(context_ms=80)
                    expected = reference.feed(fresh) + reference.flush()
                    self.assertEqual(trial.feed(fresh) + trial.flush(), expected)
                    self.assertEqual(expected[0].sequence, 0)
                    self.assertEqual(expected[0].source_start_frame, 900)
                    self.assertEqual(expected[0].capture_monotonic, 50.0)

    def test_reset_clears_adaptive_floor_and_allows_new_capture_format(self):
        for old_rate, new_rate in ((8000, 48000), (48000, 22050), (44100, 16000)):
            for old_channels in (1, 2):
                with self.subTest(old_rate=old_rate, new_rate=new_rate,
                                  old_channels=old_channels):
                    new_channels = 3 - old_channels
                    def samples(count, channels, level):
                        shape = (count,) if channels == 1 else (count, channels)
                        return np.full(shape, level, dtype=np.float32)
                    trial = StreamingSegmenter(context_ms=80)
                    quiet = frame(samples(old_rate, old_channels, 0),
                                  rate=old_rate, seq=20, start=100, capture=5.0)
                    self.assertEqual(trial.feed(quiet), [])
                    self.assertLess(trial.noise_floor, trial.initial_noise)
                    count = old_rate // 10 + 3
                    partial = frame(samples(count, old_channels, 0.125),
                                    rate=old_rate, seq=21, start=100 + old_rate,
                                    capture=6.0)
                    self.assertEqual(trial.feed(partial), [])
                    trial.reset()
                    self.assertEqual(trial.noise_floor, trial.initial_noise)
                    self.assertEqual(trial.flush(), [])
                    fresh = frame(samples(new_rate, new_channels, 0.125),
                                  rate=new_rate, seq=0, start=500, capture=20.0)
                    reference = StreamingSegmenter(context_ms=80)
                    expected = reference.feed(fresh) + reference.flush()
                    self.assertTrue(expected)
                    self.assertEqual(trial.feed(fresh) + trial.flush(), expected)
                    self.assertEqual(expected[0].pcm, fresh.pcm)
                    self.assertEqual(expected[0].sequence, 0)
                    self.assertEqual(expected[0].source_start_frame, 500)

    def test_reset_discards_emitted_context_and_pending_tail(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    count = rate * 6 // 5 + rate // 50 + 3
                    shape = (count,) if channels == 1 else (count, channels)
                    old = frame(np.full(shape, 0.125, dtype=np.float32),
                                rate=rate, seq=10, start=77, capture=5.0)
                    trial = StreamingSegmenter(context_ms=80)
                    emitted = trial.feed(old)
                    self.assertEqual(len(emitted), 1)
                    self.assertEqual(emitted[0].sequence, 0)
                    self.assertEqual(emitted[0].source_start_frame, 77)
                    trial.reset()
                    self.assertEqual(trial.flush(), [])
                    fresh_shape = (rate,) if channels == 1 else (rate, channels)
                    fresh = frame(np.full(fresh_shape, -0.25, dtype=np.float32),
                                  rate=rate, seq=0, start=900, capture=20.0)
                    reference = StreamingSegmenter(context_ms=80)
                    expected = reference.feed(fresh) + reference.flush()
                    actual = trial.feed(fresh) + trial.flush()
                    self.assertEqual(actual, expected)
                    self.assertEqual(len(actual), 1)
                    self.assertEqual(actual[0].pcm, fresh.pcm)
                    self.assertEqual(actual[0].sequence, 0)
                    self.assertEqual(actual[0].source_start_frame, 900)
                    self.assertEqual(actual[0].capture_monotonic, 20.0)
                    self.assertEqual(trial.flush(), [])

    def test_reset_does_not_inherit_short_utterance_eligibility(self):
        # Forced emission grants continuation eligibility only within
        # the same capture; a new utterance must meet min_voice_ms.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    def signal(n, level, seq, start, capture):
                        shape = (n,) if channels == 1 else (n, channels)
                        return frame(np.full(shape, level, dtype=np.float32),
                                     rate=rate, seq=seq, start=start, capture=capture)
                    trial = StreamingSegmenter(target_ms=400, max_ms=400,
                                               context_ms=80)
                    old = signal(rate * 2 // 5 + 1, 0.125, 17, 900, 10.0)
                    self.assertEqual(len(trial.feed(old)), 1)
                    trial.reset()
                    self.assertEqual(trial.flush(), [])
                    trial.reset()
                    short = signal(rate // 20 + 1, -0.25, 0, 100, 50.0)
                    self.assertEqual(trial.feed(short), [])
                    self.assertEqual(trial.flush(), [])
                    self.assertEqual(trial.flush(), [])
                    trial.reset()
                    fresh = signal(rate * 2 // 5, -0.25, 0, 500, 60.0)
                    reference = StreamingSegmenter(target_ms=400, max_ms=400,
                                                  context_ms=80)
                    actual = trial.feed(fresh) + trial.flush()
                    self.assertEqual(actual, reference.feed(fresh) + reference.flush())
                    self.assertEqual(len(actual), 1)
                    self.assertEqual(actual[0].pcm, fresh.pcm)
                    self.assertEqual(actual[0].sequence, 0)
                    self.assertEqual(actual[0].source_start_frame, 500)

    def test_rejected_first_model_copy_after_reset_preserves_new_capture(self):
        # A rejected model-rate or model-span copy must not establish the
        # next capture's format, sequence, source origin or clock.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    shape = (rate,) if channels == 1 else (rate, channels)
                    fresh = frame(np.full(shape, -0.25, dtype=np.float32),
                                  rate=rate, seq=9, start=1234, capture=60.0)
                    other_rate = 16000 if rate == 8000 else 8000
                    bad_shape = (other_rate, 2) if channels == 1 else (other_rate,)
                    other = frame(np.full(bad_shape, 0.125, dtype=np.float32),
                                  rate=other_rate, seq=40, start=400, capture=10.0)
                    bad_rate = dataclasses.replace(other, source_sample_rate=rate)
                    bad_span = dataclasses.replace(other, source_frame_count=other.frames + 1)
                    reference = StreamingSegmenter(context_ms=80)
                    expected = reference.feed(fresh) + reference.flush()
                    self.assertEqual(len(expected), 1)
                    self.assertEqual(expected[0].pcm, fresh.pcm)
                    self.assertEqual(expected[0].capture_monotonic, 60.0)
                    self.assertEqual(expected[0].source_start_frame, 1234)
                    self.assertEqual(expected[0].sequence, 0)
                    for rejected in ((bad_rate,), (bad_span,), (bad_rate, bad_span, bad_rate)):
                        trial = StreamingSegmenter(context_ms=80)
                        trial.feed(other)
                        trial.reset()
                        for bad in rejected:
                            with self.assertRaises(ValueError):
                                trial.feed(bad)
                        self.assertEqual(trial.flush(), [])
                        self.assertEqual(trial.feed(fresh) + trial.flush(), expected)
                        self.assertEqual(trial.flush(), [])

    def test_rejected_origin_then_exact_minimum_voice_after_reset(self):
        # No intermediate flush: a rejected first frame must not contaminate
        # eligibility or capture metadata at the exact sample boundary.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for delta in (-1, 0, 1):
                    with self.subTest(rate=rate, channels=channels, delta=delta):
                        shape = lambda n: (n,) if channels == 1 else (n, channels)
                        trial = StreamingSegmenter(target_ms=400, max_ms=400,
                                                   min_voice_ms=120, context_ms=80)
                        other_rate = 16000 if rate == 8000 else 8000
                        old = frame(np.full((other_rate,), 0.125, dtype=np.float32),
                                    rate=other_rate, seq=17, start=900, capture=10.0)
                        self.assertEqual(len(trial.feed(old)), 2)
                        trial.reset()
                        for bad in (dataclasses.replace(old, source_sample_rate=rate),
                                    dataclasses.replace(old, source_frame_count=old.frames + 1)):
                            with self.assertRaises(ValueError):
                                trial.feed(bad)
                        count = rate * 120 // 1000 + delta
                        first = frame(np.full(shape(count - 1), -0.25, dtype=np.float32),
                                      rate=rate, seq=0, start=700, capture=50.0)
                        last = frame(np.full(shape(1), -0.25, dtype=np.float32),
                                     rate=rate, seq=1, start=700 + count - 1,
                                     capture=50.0 + (count - 1) / rate)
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

    def test_rejected_continuation_at_minimum_voice_after_reset(self):
        # Refused continuations must leave the last partial analysis block
        # and its fresh capture origin intact, without an intermediate flush.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for delta in (-1, 0, 1):
                    with self.subTest(rate=rate, channels=channels, delta=delta):
                        shape = lambda n: (n,) if channels == 1 else (n, channels)
                        trial = StreamingSegmenter(target_ms=400, max_ms=400,
                                                   min_voice_ms=120, context_ms=80)
                        other_rate = 16000 if rate == 8000 else 8000
                        old = frame(np.full((other_rate,), 0.125, dtype=np.float32),
                                    rate=other_rate, seq=17, start=900, capture=10.0)
                        self.assertEqual(len(trial.feed(old)), 2)
                        trial.reset()
                        for bad in (dataclasses.replace(old, source_sample_rate=rate),
                                    dataclasses.replace(old, source_frame_count=old.frames + 1)):
                            with self.assertRaises(ValueError):
                                trial.feed(bad)
                        count = rate * 120 // 1000 + delta
                        first = frame(np.full(shape(count - 1), -0.25, dtype=np.float32),
                                      rate=rate, seq=0, start=700, capture=50.0)
                        last = frame(np.full(shape(1), -0.25, dtype=np.float32),
                                     rate=rate, seq=1, start=700 + count - 1,
                                     capture=50.0 + (count - 1) / rate)
                        self.assertEqual(trial.feed(first), [])
                        for bad in (dataclasses.replace(last, sequence=2),
                                    dataclasses.replace(last, source_start_frame=701 + count - 1),
                                    dataclasses.replace(last, source_sample_rate=other_rate),
                                    dataclasses.replace(last, source_frame_count=2)):
                            with self.assertRaises(ValueError):
                                trial.feed(bad)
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
                            self.assertEqual(actual[0].sample_rate, rate)
                            self.assertEqual(actual[0].channels, channels)
                            self.assertEqual(actual[0].source_sample_rate, rate)
                            self.assertEqual(actual[0].source_frame_count, count)
                        self.assertEqual(trial.flush(), [])

    def test_each_rejected_final_sample_is_atomic_after_reset(self):
        # Isolate each refusal: a later refusal must not repair an earlier one.
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                for delta in (-1, 0, 1):
                    shape = lambda n: (n,) if channels == 1 else (n, channels)
                    count = rate * 120 // 1000 + delta
                    first = frame(np.full(shape(count - 1), -0.25, dtype=np.float32),
                                  rate=rate, seq=0, start=700, capture=50.0)
                    last = frame(np.full(shape(1), -0.25, dtype=np.float32),
                                 rate=rate, seq=1, start=700 + count - 1,
                                 capture=50.0 + (count - 1) / rate)
                    poison = frame(np.full(shape(1), 0.75, dtype=np.float32),
                                   rate=rate, seq=1, start=last.source_start_frame,
                                   capture=last.capture_monotonic)
                    other_rate = 16000 if rate == 8000 else 8000
                    rejected = (
                        dataclasses.replace(poison, sequence=2),
                        dataclasses.replace(poison, source_start_frame=last.source_start_frame + 1),
                        dataclasses.replace(poison, source_sample_rate=other_rate),
                        dataclasses.replace(poison, source_frame_count=2),
                    )
                    def fresh():
                        segmenter = StreamingSegmenter(target_ms=400, max_ms=400,
                                                       min_voice_ms=120, context_ms=80)
                        old = frame(np.full(other_rate, 0.125, dtype=np.float32),
                                    rate=other_rate, seq=17, start=900, capture=10.0)
                        self.assertEqual(len(segmenter.feed(old)), 2)
                        segmenter.reset()
                        self.assertEqual(segmenter.feed(first), [])
                        return segmenter

                    control = fresh()
                    expected = control.feed(last) + control.flush()
                    self.assertEqual(len(expected), int(delta >= 0))
                    for case, bad in enumerate(rejected):
                        with self.subTest(rate=rate, channels=channels, delta=delta, case=case):
                            trial = fresh()
                            with self.assertRaises(ValueError):
                                trial.feed(bad)
                            self.assertEqual(trial.feed(last) + trial.flush(), expected)
                            self.assertEqual(trial.flush(), [])

    def test_terminal_sequence_without_source_exhaustion(self):
        limit = 2**63 - 1
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    count = rate * 120 // 1000
                    shape = (count,) if channels == 1 else (count, channels)
                    pcm = np.full(shape, -0.25, dtype=np.float32)
                    final = frame(pcm, rate=rate, seq=limit, start=17, capture=10.0)
                    # Keep the source position legal and contiguous: sequence
                    # exhaustion alone must require an explicit reset.
                    restart = frame(-pcm, rate=rate, seq=0, start=17 + count,
                                    capture=10.0 + count / rate)
                    segmenter = StreamingSegmenter(target_ms=400, max_ms=400)
                    reference = StreamingSegmenter(target_ms=400, max_ms=400)
                    self.assertEqual(reference.feed(final), [])
                    self.assertEqual(segmenter.feed(final), [])
                    with self.assertRaisesRegex(ValueError, "sequence discontinuity"):
                        segmenter.feed(restart)
                    expected = reference.flush()
                    self.assertEqual(len(expected), 1)
                    self.assertEqual(segmenter.flush(), expected)
                    with self.assertRaisesRegex(ValueError, "sequence discontinuity"):
                        segmenter.feed(restart)
                    self.assertEqual(segmenter.flush(), [])
                    segmenter.reset()
                    self.assertEqual(segmenter.feed(restart), [])
                    self.assertEqual(segmenter.flush(), [
                        dataclasses.replace(restart,
                                            speech_onset_monotonic=restart.capture_monotonic)])
                    self.assertEqual(segmenter.flush(), [])

    def test_reset_after_last_representable_source_span(self):
        # The wire contract has signed-63-bit positions and sequences.
        limit = 2**63 - 1
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    count = rate * 120 // 1000
                    shape = lambda n: (n,) if channels == 1 else (n, channels)
                    pcm = np.full(shape(count), -0.25, dtype=np.float32)
                    first = frame(pcm[:-1], rate=rate, seq=limit - 1,
                                  start=limit - count, capture=10.0)
                    last = frame(pcm[-1:], rate=rate, seq=limit,
                                 start=limit - 1, capture=10.0 + (count - 1) / rate)
                    segmenter = StreamingSegmenter(target_ms=400, max_ms=400)
                    self.assertEqual(segmenter.feed(first), [])
                    stale = frame(-pcm[-1:], rate=rate, seq=limit - 2,
                                  start=limit - 1, capture=last.capture_monotonic)
                    with self.assertRaisesRegex(ValueError, "sequence discontinuity"):
                        segmenter.feed(stale)
                    self.assertEqual(segmenter.feed(last), [])
                    # A valid PCM packet from a wrapped/new origin is not
                    # a legal continuation of this exhausted sequence.
                    for seq, origin in ((0, 0), (limit, limit - 1)):
                        refused = frame(-pcm[-1:], rate=rate, seq=seq,
                                        start=origin, capture=99.0)
                        with self.assertRaisesRegex(ValueError, "sequence discontinuity"):
                            segmenter.feed(refused)
                    emitted = segmenter.flush()
                    self.assertEqual(len(emitted), 1)
                    self.assertEqual(emitted[0].capture_monotonic, 10.0)
                    self.assertEqual(emitted[0].speech_onset_monotonic, 10.0)
                    self.assertEqual(emitted[0].pcm, encode_pcm(pcm))
                    self.assertEqual((emitted[0].source_start_frame,
                                      emitted[0].source_frame_count,
                                      emitted[0].sequence), (limit - count, count, 0))
                    with self.assertRaises(ValueError):
                        frame(pcm[-1:], rate=rate, seq=limit + 1, start=0)
                    with self.assertRaises(ValueError):
                        frame(pcm[-1:], rate=rate, seq=0, start=limit)
                    segmenter.reset()
                    fresh = frame(-pcm, rate=rate, seq=0, start=0, capture=20.0)
                    self.assertEqual(segmenter.feed(fresh), [])
                    self.assertEqual(segmenter.flush(), [dataclasses.replace(fresh, speech_onset_monotonic=20.0)])
                    self.assertEqual(segmenter.flush(), [])

    def test_rejected_continuation_after_emission_preserves_overlap(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    n = rate * 6 // 5 + rate // 50 + 3
                    shape = (n,) if channels == 1 else (n, channels)
                    first = frame(np.full(shape, 0.125, dtype=np.float32),
                                  rate=rate, seq=7, start=31, capture=10.0)
                    shape = (rate,) if channels == 1 else (rate, channels)
                    rest = frame(np.full(shape, -0.25, dtype=np.float32),
                                 rate=rate, seq=8, start=31 + n,
                                 capture=10.0 + n / rate)
                    reference = StreamingSegmenter(context_ms=80)
                    trial = StreamingSegmenter(context_ms=80)
                    prefix = reference.feed(first)
                    self.assertEqual(len(prefix), 1)
                    self.assertEqual(trial.feed(first), prefix)
                    other_rate = 16000 if rate == 8000 else 8000
                    wrong_rate = frame(np.full(shape, -0.25, dtype=np.float32),
                                       rate=other_rate, seq=8, start=31 + n,
                                       capture=rest.capture_monotonic)
                    other_shape = (rate, 2) if channels == 1 else (rate,)
                    wrong_channels = frame(np.full(other_shape, -0.25, dtype=np.float32),
                                           rate=rate, seq=8, start=31 + n,
                                           capture=rest.capture_monotonic)
                    rejected = (dataclasses.replace(rest, sequence=9),
                                dataclasses.replace(rest, source_start_frame=32 + n),
                                dataclasses.replace(rest, source_frame_count=rest.frames + 1),
                                wrong_rate, wrong_channels)
                    expected = reference.feed(rest) + reference.flush()
                    self.assertTrue(expected)
                    self.assertEqual(expected[0].sequence, 1)
                    # Each invalid input must be independently atomic. A
                    # sequence of different failures could mask corruption
                    # if a later failure happens to restore an earlier field.
                    for case, bad in enumerate(rejected):
                        with self.subTest(rejected_case=case):
                            isolated = StreamingSegmenter(context_ms=80)
                            self.assertEqual(isolated.feed(first), prefix)
                            with self.assertRaises(ValueError):
                                isolated.feed(bad)
                            self.assertEqual(isolated.feed(rest) + isolated.flush(), expected)
                            self.assertEqual(isolated.flush(), [])
                    # Repeated and mixed failures must also leave the same
                    # continuation, including PCM, provenance and sequence.
                    for bad in rejected + rejected:
                        with self.assertRaises(ValueError):
                            trial.feed(bad)
                    self.assertEqual(trial.feed(rest) + trial.flush(), expected)
                    self.assertEqual(trial.flush(), [])

    def test_attenuator_never_amplifies_or_changes_format(self):
        dsp = AdaptiveNoiseSuppressor()
        original = frame(np.ones(960) * 0.0005)
        quiet = dsp.process(original)
        self.assertEqual(quiet.sample_rate, 48000)
        self.assertGreaterEqual(float(np.mean(np.abs(quiet.samples()))), 0.0005 * 0.45)
        self.assertLessEqual(float(np.max(np.abs(quiet.samples()))), 0.00051)
        loud = frame(np.ones(960) * 0.1, seq=1, start=960)
        self.assertLessEqual(float(np.max(dsp.process(loud).samples())), 0.10001)

    def test_zero_db_attenuation_is_bit_exact_with_capture_provenance(self):
        # Explicit zero attenuation preserves every PCM16 wire code.
        codes = np.arange(-32768, 32768, dtype=np.int32).astype("<i2")
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    dsp = AdaptiveNoiseSuppressor(max_attenuation_db=0)
                    quiet = PCMFrame(bytes((rate // 50) * channels * 2),
                                     rate, channels, 1, 5.0, 0)
                    self.assertIs(dsp.process(quiet), quiet)
                    pcm = (codes if channels == 1 else
                           np.column_stack((codes, codes[::-1]))).astype("<i2").tobytes()
                    original = PCMFrame(pcm, rate, channels, 2, 5.02,
                                        rate // 50, 5.025)
                    self.assertIs(dsp.process(original), original)
                    self.assertEqual(original.pcm, pcm)
                    self.assertEqual(dsp.gain, 1.0)
                    self.assertIs(dsp.process(quiet), quiet)

    def test_attenuation_preserves_stereo_provenance_and_bounds(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            with self.subTest(rate=rate):
                dsp = AdaptiveNoiseSuppressor(max_attenuation_db=12)
                count = rate // 50
                for seq, code in enumerate((16, 16, 16384, 16)):
                    stereo = np.tile(np.array([code, -code], dtype="<i2"), (count, 1))
                    original = PCMFrame(stereo.tobytes(), rate, 2, seq,
                                        20.0 + seq * 0.02, seq * count,
                                        20.0 + seq * 0.02)
                    result = dsp.process(original)
                    self.assertTrue(result.model_copy)
                    self.assertEqual(dataclasses.replace(result, pcm=original.pcm,
                                                        model_copy=False), original)
                    observed = np.frombuffer(result.pcm, dtype="<i2").reshape(-1, 2)
                    np.testing.assert_array_equal(observed[:, 0], -observed[:, 1])
                    self.assertTrue(np.all(observed[:, 0] <= code))
                    self.assertTrue(np.all(observed[:, 0] >= code * dsp.minimum_gain - 0.5))
                    self.assertEqual(original.pcm, stereo.tobytes())


if __name__ == "__main__":
    unittest.main()
