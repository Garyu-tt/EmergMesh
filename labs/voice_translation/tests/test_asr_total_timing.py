"""All-decode timing with deterministic synthetic callbacks; no GPU claims."""
import json
import unittest
from unittest import mock

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.endpoint_voice_acceptance import control_diagnostics
from labs.voice_translation.protocol import MAX_JSON, decode_control
from labs.voice_translation.segment_control import build_segment_control
from labs.voice_translation.streaming_asr import Hypothesis, LocalAgreementContext, Word


RATE = 16000


def frame(start=0, seconds=1.2, sequence=0):
    return PCMFrame(b'\x00\x10' * round(seconds * RATE), RATE, 1, sequence,
                    100 + start / RATE, start)


class Clock:
    def __init__(self):
        self.value = 0.

    def perf_counter(self):
        return self.value

    def advance(self, seconds):
        self.value += seconds


class TotalASRTimingTests(unittest.TestCase):
    def test_gap_final_and_new_decode_are_both_counted_in_same_process_call(self):
        clock = Clock()
        model_seconds = iter((.4, 2.4, .53))
        hypotheses = iter((Hypothesis('en', ()), Hypothesis('en', ()),
                           Hypothesis('en', (Word('Synthetic!', 1.9, 2.1),))))
        vad_seconds = iter((.01, .02, .03))

        def decode(audio, language):
            clock.advance(next(model_seconds))
            return next(hypotheses)

        def vad(audio):
            clock.advance(next(vad_seconds))
            # First/old windows have no trailing silence; the enlarged window
            # has a 200 ms endpoint, allowing a result from the third decode.
            end = len(audio) if len(audio) == 19200 else len(audio) - 3200
            return [{'start': 0, 'end': end}]

        context = LocalAgreementContext()
        with mock.patch('labs.voice_translation.streaming_asr.time', clock):
            self.assertIsNone(context.process(frame(), 'en', decode, vad))
            self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 1)
            result = context.process(frame(round(1.8 * RATE), .6, 1), 'en', decode, vad)
        self.assertIsNotNone(result)
        stats = result.diagnostics
        self.assertEqual(stats['total_asr_decode_count'], 2)
        self.assertAlmostEqual(stats['total_asr_model_ms'], 2930.)
        self.assertAlmostEqual(stats['asr_model_ms'], 530.)
        self.assertAlmostEqual(stats['total_vad_ms'], 50.)
        self.assertAlmostEqual(stats['vad_ms'], 30.)
        self.assertAlmostEqual(stats['new_audio_seconds'], .6)
        self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 2)
        self.assertEqual(stats['confirmation'], 'vad_endpoint')

        # New counters survive the real bounded control builder, without
        # widening the 8 KiB JSON budget or copying acoustic arrays.
        prepared = {'source_text': 'Synthetic!', 'translated_text': 'Synthetic!',
                    'asr_stream': dict(stats, input_batch_jobs=2)}
        event = build_segment_control('incoming', 1, result.frame, prepared)
        self.assertEqual(event['asr_stream']['total_asr_decode_count'], 2)
        self.assertAlmostEqual(event['asr_stream']['total_asr_model_ms'], 2930.)
        self.assertEqual(event['asr_stream']['input_batch_jobs'], 2)
        # The acceptance harness imports the same scalar allowlist, so the
        # actual evidence filter retains these values without a harness edit.
        recorded = control_diagnostics(event)
        for key in ('total_asr_decode_count', 'total_asr_model_ms',
                    'total_vad_ms', 'input_batch_jobs'):
            self.assertEqual(recorded['asr_stream'][key], event['asr_stream'][key])
        wire = json.dumps(event)
        self.assertLessEqual(len(wire.encode()), MAX_JSON)
        self.assertEqual(decode_control(wire), event)

    def test_waiting_and_replayed_audio_do_not_invent_new_decodes(self):
        context = LocalAgreementContext()
        decoder = mock.Mock(return_value=Hypothesis('en', ()))
        vad = mock.Mock(side_effect=lambda audio: [{'start': 0, 'end': len(audio)}])
        first = frame(seconds=.6)
        self.assertIsNone(context.process(first, 'en', decoder, vad))
        self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 0)
        self.assertEqual(context.last_diagnostics['total_asr_model_ms'], 0.)
        self.assertEqual(context.last_diagnostics['total_vad_ms'], 0.)
        decoder.assert_not_called()
        vad.assert_not_called()
        context.process(frame(round(.6 * RATE), .6, 1), 'en', decoder, vad)
        self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 1)
        context.process(frame(round(.6 * RATE), .6, 1), 'en', decoder, vad)
        self.assertEqual(context.last_diagnostics['confirmation'], 'replay_ignored')
        self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 0)
        self.assertEqual(context.last_diagnostics['total_asr_model_ms'], 0.)
        self.assertEqual(context.last_diagnostics['total_vad_ms'], 0.)
        self.assertEqual(decoder.call_count, 1)

    def test_silence_runs_vad_but_no_decoder_and_final_is_idempotent(self):
        clock = Clock()
        decoder = mock.Mock()

        def silence(audio):
            clock.advance(.025)
            return []

        context = LocalAgreementContext()
        with mock.patch('labs.voice_translation.streaming_asr.time', clock):
            context.process(frame(), 'en', decoder, silence, final=True)
            self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 0)
            self.assertEqual(context.last_diagnostics['total_asr_model_ms'], 0.)
            self.assertAlmostEqual(context.last_diagnostics['total_vad_ms'], 25.)
            context.process(None, 'en', decoder, silence, final=True)
            self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 0)
            self.assertEqual(context.last_diagnostics['total_vad_ms'], 0.)
        decoder.assert_not_called()

    def test_merged_audio_is_one_agreement_update_not_two_implicit_confirmations(self):
        context = LocalAgreementContext()
        decoder = mock.Mock(return_value=Hypothesis('en', (
            Word('One', .1, .2), Word(' two', .3, .4), Word(' three', .5, .6))))
        vad = lambda audio: [{'start': 0, 'end': len(audio)}]
        self.assertIsNone(context.process(frame(seconds=1.2), 'en', decoder, vad))
        self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 1)
        result = context.process(frame(round(1.2 * RATE), 1.2, 1), 'en', decoder, vad)
        self.assertIsNotNone(result)
        self.assertEqual(result.diagnostics['confirmation'], 'two_distinct_audio_updates')
        self.assertEqual(result.diagnostics['total_asr_decode_count'], 1)
        self.assertEqual(decoder.call_count, 2)


if __name__ == '__main__':
    unittest.main()
