"""Scheduling/provenance checks with explicit doubles, never GPU evidence."""
import json
from pathlib import Path
import tempfile
import unittest
import wave

import numpy as np
from scipy.signal import resample_poly

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation import streaming_benchmark as bench
from labs.voice_translation.benchmark import sha256
from labs.voice_translation.streaming_asr import Hypothesis, Word


class StreamingBenchmarkTests(unittest.TestCase):
    def test_fixed_selection_matches_network_smoke_pcm_recipe_and_refuses_changed_wav(self):
        with tempfile.TemporaryDirectory() as directory:
            root, entries = Path(directory), []
            proof = json.dumps({'license': 'CC-BY-4.0', 'voice_identity_allowed': False,
                                'attribution': 'SYNTHETIC TEST ONLY, not FLEURS recording'}).encode()
            (root / 'license.json').write_bytes(proof)
            for index, language in enumerate(('ru', 'en', 'uk')):
                pcm = encode_pcm(.8 * np.sin(np.arange(99200) * (index + 1) * .17))
                path = root / (language + '.wav')
                with wave.open(str(path), 'wb') as writer:
                    writer.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                    writer.writeframes(pcm)
                entries.append({'id': 'synthetic_' + language, 'path': path.name,
                    'sha256': sha256(path.read_bytes()), 'language': language,
                    'direction': language + '->en', 'scenario': 'control',
                    'scenario_detail': 'natural_read_speech_FLEURS_test',
                    'reference': 'Longer synthetic reference',
                    'reference_sha256': sha256(b'Longer synthetic reference'),
                    'source': {'dataset': 'google/fleurs', 'revision': 'SYNTHETIC SCHEMA TEST'},
                    'consent': {'basis': 'licensed_dataset', 'file': 'license.json',
                                'sha256': sha256(proof), 'voice_identity_allowed': False}})
            manifest = root / 'manifest.json'
            manifest.write_text(json.dumps({'schema': 'emergmesh.voice-corpus.v1', 'samples': entries}))
            _, cases = bench.load_cases(manifest)
            self.assertEqual([case.metadata['language'] for case in cases], ['ru', 'en', 'uk'])
            self.assertEqual([case.network_target for case in cases], ['en', 'uk', 'ru'])
            for case in cases:
                original = np.frombuffer(case.pcm16, dtype='<i2').astype(np.float32) / 32768
                actual = resample_poly(original, 3, 1, window=('kaiser', 8.6)).astype(np.float32)
                expected = b''.join(encode_pcm(actual[i:i+960]) for i in range(0, len(actual), 960))
                self.assertEqual(case.pcm48, expected)
                self.assertEqual(len(case.pcm16), 192000)
                self.assertGreater(case.original_seconds, 6)
            (root / 'ru.wav').write_bytes(b'changed')
            with self.assertRaises(ValueError):
                bench.load_cases(manifest)

    def test_config_uses_existing_asr_and_does_not_return_other_private_sections(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'model').mkdir()
            path = root / 'worker.json'
            path.write_text(json.dumps({'asr': {'backend': 'faster-whisper', 'model_path': 'model',
                                                'device_index': 0, 'streaming': {'min_commit_words': 7}},
                                        'private_token': 'not-part-of-asr-report'}))
            config, evidence = bench.load_config(path)
            self.assertNotIn('private_token', config)
            self.assertNotIn('not-part-of-asr-report', json.dumps(evidence))
            self.assertEqual(config['streaming'], {'max_context_seconds': 8.})
            self.assertTrue(evidence['supplied_streaming_settings_overridden_with_defaults'])
            self.assertEqual(config['model_path'], str(root / 'model'))

    def test_profiles_keep_source_availability_separate_from_actual_compute_and_flush(self):
        class FakeASR:
            streaming_config = {'max_context_seconds': 8.}
            def transcribe_incremental(self, context, frame, language, final=False):
                return context.process(frame, language,
                    lambda audio, selected: Hypothesis(selected, (Word('Пример', .1, .3),
                        Word(' второго', .3, .6), Word(' слова', .6, .9))),
                    lambda audio: [{'start': 0, 'end': len(audio)}], final=final)
        pcm48 = encode_pcm(np.full(6 * 48000, .1, dtype=np.float32))
        case = bench.Case({'id': 'synthetic_profile', 'language': 'ru'}, b'', pcm48, 7., 'en')
        rows, counters = [], {'decode': 0}
        for maximum in bench.PROFILES_MS:
            summary = bench.run_profile(FakeASR(), case, maximum,
                lambda event, **fields: rows.append(dict(event=event, **fields)), counters=counters)
            self.assertFalse(summary['realtime_execution'])
            self.assertIsNone(summary['end_to_end_latency_ms'])
            self.assertIsNone(summary['wer'])
            self.assertFalse(summary['reference_is_time_aligned_to_excerpt'])
            self.assertEqual(summary['full_committed_text'], 'Пример второго слова')
        updates = [row for row in rows if row['event'] == 'update']
        self.assertTrue(all(0 <= row['source_audio_available_s'] <= 6 for row in updates))
        self.assertTrue(all(row['input_segment']['frames'] <= row['max_ms'] * 48
                            for row in updates if row['input_segment'] is not None))
        callbacks = [row for row in rows if row['event'] == 'callback' and row['kind'] == 'decode']
        self.assertEqual(sum(row['first_inference_after_model_load'] for row in callbacks), 1)
        self.assertEqual([row['inference_ordinal_after_model_load'] for row in callbacks], list(range(len(callbacks))))

    def test_idempotent_final_does_not_report_previous_decode_again(self):
        context = bench.ObservedContext()
        frame = PCMFrame(encode_pcm(np.full(19200, .1)), 16000, 1, 0, 0.)
        decode = lambda audio, language: Hypothesis(language, (Word('Да!', .1, .4),))
        vad = lambda audio: [{'start': 0, 'end': len(audio)}]
        context.process(frame, 'ru', decode, vad, final=True)
        self.assertEqual(len(context.observations), 2)
        self.assertEqual(context.last_diagnostics['total_asr_decode_count'], 1)
        self.assertIn('asr_model_ms', context.last_diagnostics)
        self.assertIn('vad_ms', context.last_diagnostics)
        self.assertIsNone(context.process(None, 'ru', decode, vad, final=True))
        self.assertEqual(context.observations, [])
        self.assertEqual(context.last_diagnostics, {
            'total_asr_decode_count': 0, 'total_asr_model_ms': 0., 'total_vad_ms': 0.})
        # A fresh zero-work summary must not repeat any previous pass timings.
        self.assertNotIn('asr_model_ms', context.last_diagnostics)
        self.assertNotIn('vad_ms', context.last_diagnostics)


if __name__ == '__main__':
    unittest.main()
