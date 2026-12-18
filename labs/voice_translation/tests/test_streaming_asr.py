"""Streaming policy/source-clock tests with deterministic model and VAD doubles.

These establish orchestration invariants, not speech accuracy or GPU latency.
"""
import unittest
from unittest import mock

import numpy as np

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.streaming_asr import LocalAgreementContext, Hypothesis, Word


RATE = 16000


def frame(start=0, seconds=1.2, sequence=0, level=.1):
    count = round(seconds*RATE)
    return PCMFrame(encode_pcm(np.full(count, level, dtype=np.float32)), RATE, 1,
                    sequence, 100+start/RATE, start)


def voiced(audio):
    return [{'start': 0, 'end': len(audio)}]


def hypothesis(*triples, language='ru'):
    return Hypothesis(language, tuple(Word(*item) for item in triples))


class StreamingASRTests(unittest.TestCase):
    def test_bad_short_hypothesis_is_replaced_before_stable_prefix_is_emitted(self):
        decode = mock.Mock(side_effect=[
            hypothesis(('Субтитры', .05, .5), (' Новикова', .5, 1.1)),
            hypothesis(('В', .05, .2), (' древнем', .2, .7), (' Китае', .7, 1.1), (' появилась', 1.2, 1.8)),
            hypothesis(('В', .06, .2), (' древнем', .2, .72), (' Китае', .72, 1.1), (' появилась', 1.2, 1.85), (' идея', 2.8, 3.4)),
        ])
        context = LocalAgreementContext()
        self.assertIsNone(context.process(frame(), 'ru', decode, voiced))
        self.assertIsNone(context.process(frame(19200, sequence=1), 'ru', decode, voiced))
        result = context.process(frame(38400, sequence=2), 'ru', decode, voiced)
        self.assertEqual(result.text, 'В древнем Китае появилась')
        self.assertNotIn('Субтитры', result.text)
        self.assertEqual(result.diagnostics['confirmation'], 'two_distinct_audio_updates')
        self.assertEqual(result.frame.source_start_frame, 0)
        self.assertEqual(result.frame.frames, round(1.85*RATE))
        self.assertEqual([len(c.args[0]) for c in decode.call_args_list], [19200, 38400, 57600])

    def test_explicit_final_keeps_pending_tail_and_is_idempotent(self):
        base = (('Раз', .1, .3), (' два', .3, .6), (' три', .6, .9))
        whole = hypothesis(*base, (' четыре', 2.0, 2.38))
        decode = mock.Mock(side_effect=[hypothesis(*base), whole, whole])
        context = LocalAgreementContext()
        context.process(frame(), 'ru', decode, voiced)
        confirmed = context.process(frame(19200, sequence=1), 'ru', decode, voiced)
        self.assertEqual(confirmed.text, 'Раз два три')
        final = context.process(None, 'ru', decode, voiced, final=True)
        self.assertEqual(final.text, 'четыре')
        self.assertEqual(final.frame.source_start_frame, confirmed.frame.frames)
        self.assertEqual(final.diagnostics['confirmation'], 'explicit_final')
        self.assertIsNone(context.process(None, 'ru', decode, voiced, final=True))
        self.assertEqual(decode.call_count, 3)

    def test_replay_does_not_count_as_local_agreement_and_legitimate_repetition_is_kept(self):
        whole = hypothesis(('Да', .1, .3), (' да', .31, .55), (' конечно.', .56, .9))
        decode = mock.Mock(return_value=whole)
        context = LocalAgreementContext()
        same = frame()
        self.assertIsNone(context.process(same, 'ru', decode, voiced))
        self.assertIsNone(context.process(same, 'ru', decode, voiced))
        self.assertEqual(decode.call_count, 1)
        result = context.process(frame(19200, sequence=1), 'ru', decode, voiced)
        self.assertEqual(result.text, 'Да да конечно.')
        self.assertIsNone(context.process(None, 'ru', decode, voiced, final=True))

    def test_vad_rejects_non_speech_without_running_asr(self):
        decode = mock.Mock()
        context = LocalAgreementContext()
        self.assertIsNone(context.process(frame(level=0), 'ru', decode, lambda audio: []))
        self.assertIsNone(context.process(None, 'ru', decode, lambda audio: [], final=True))
        decode.assert_not_called()
        self.assertTrue(context.last_diagnostics['no_speech'])

    def test_vad_endpoint_can_emit_short_complete_utterance_and_records_reason(self):
        context = LocalAgreementContext()
        decode = mock.Mock(return_value=hypothesis(('Да!', .1, .5)))
        result = context.process(frame(), 'ru', decode, lambda audio: [{'start': 0, 'end': RATE//2}])
        self.assertEqual(result.text, 'Да!')
        self.assertEqual(result.diagnostics['confirmation'], 'vad_endpoint')

    def test_two_epochs_are_isolated_and_source_language_change_requires_new_context(self):
        old, fresh = LocalAgreementContext('incoming', 3), LocalAgreementContext('incoming', 4)
        decoder = mock.Mock(return_value=hypothesis(('one', .1, .3), (' two', .3, .6), (' three', .6, .9), language='en'))
        old.process(frame(), 'en', decoder, voiced)
        self.assertIsNone(fresh.process(frame(96000, sequence=0), 'en', decoder, voiced))
        self.assertEqual(old.start, 0)
        self.assertEqual(fresh.start, 96000)
        with self.assertRaisesRegex(ValueError, 'new epoch'):
            old.process(frame(19200, sequence=1), 'ru', decoder, voiced)

    def test_gap_finalizes_previous_tail_preserves_offsets_and_final_marker_drains_new_audio(self):
        context = LocalAgreementContext()
        decode = mock.Mock(side_effect=[hypothesis(('Первое', .1, .7)),
                                        hypothesis(('Первое', .1, .7)),
                                        hypothesis(('Второе', .1, .7))])
        context.process(frame(), 'ru', decode, voiced)
        # A long omitted quiet span must not glue the next source to 1.2 s.
        old = context.process(frame(12*RATE, sequence=1), 'ru', decode, voiced)
        self.assertEqual(old.text, 'Первое')
        self.assertEqual(old.frame.source_start_frame, 0)
        final = context.process(None, 'ru', decode, voiced, final=True)
        self.assertEqual(final.text, 'Второе')
        self.assertEqual(final.frame.source_start_frame, 12*RATE)
        self.assertEqual(final.frame.capture_monotonic, 112)
        self.assertAlmostEqual(final.diagnostics['new_audio_seconds'], 1.2)
        self.assertIsNone(context.process(None, 'ru', decode, voiced, final=True))

    def test_bounded_window_reports_unconfirmed_drop_and_never_compresses_short_gap(self):
        context = LocalAgreementContext(max_context_seconds=2.)
        decode = mock.Mock(return_value=Hypothesis('ru', ()))
        context.process(frame(seconds=1.), 'ru', decode, voiced)
        context.process(frame(RATE+1600, seconds=1., sequence=1), 'ru', decode, voiced)
        self.assertEqual(context.start, 1600)
        self.assertEqual(context.end, 33600)
        self.assertEqual(len(context._pcm), RATE*2*2)
        self.assertEqual(context.last_diagnostics['dropped_unconfirmed_source_frames'], 1600)
        self.assertAlmostEqual(context.last_diagnostics['new_audio_seconds'], 1.)
        raw = np.frombuffer(context._pcm, dtype='<i2')
        self.assertTrue((raw[14400:16000] == 0).all())
        self.assertEqual(context._missing, [(16000, 17600)])


if __name__ == '__main__':
    unittest.main()
