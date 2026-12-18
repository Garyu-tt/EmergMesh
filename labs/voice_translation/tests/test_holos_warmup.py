"""Startup contract only: synthetic native doubles, never neural measurements."""
import gc
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import wave

from labs.voice_translation import holos_live as live
from labs.voice_translation import holos_warmup as warm
from labs.voice_translation.tests.test_holos_live import RuntimeDouble, adapter


class HolosWarmupTests(unittest.TestCase):
    def test_nonhuman_signal_is_repeatable_and_private_with_checked_public_text(self):
        self.assertEqual(warm.public_warmup_text(), 'Вітаю.')
        with tempfile.TemporaryDirectory() as name:
            first, second = Path(name) / 'one.wav', Path(name) / 'two.wav'
            a, b = warm.write_nonhuman_reference(first), warm.write_nonhuman_reference(second)
            self.assertEqual(a, b)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            self.assertEqual(first.stat().st_mode & 0o777, 0o600)
            with wave.open(str(first), 'rb') as wav:
                self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getnframes()), (48000, 2, 288000))
            self.assertFalse(a['recorded_human_voice'])

    def test_complete_native_warmup_retains_only_scalar_evidence(self):
        voice = adapter()
        seen_paths = []
        original = voice.runtime.reference_vector
        def capture(path, check):
            seen_paths.append(Path(path))
            return original(path, check)
        voice.runtime.reference_vector = capture
        with patch.object(live, 'synthesis_reference', side_effect=AssertionError('no profile/consent path for warmup')):
            result = warm.warmup(voice.runtime, voice.frontend)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['sample_count'], 240)
        self.assertEqual(result['chunks'], 2)
        self.assertEqual(result['human_profiles_read'], 0)
        self.assertFalse(result['audio_forwarded'])
        self.assertTrue(all(not path.exists() for path in seen_paths))
        self.assertEqual(voice.runtime.events[-2:], ['native_close', 'synchronize'])
        gc.collect()
        self.assertTrue(all(reference() is None for reference in voice.runtime.weak_vectors))
        json.dumps(result, allow_nan=False)  # No tensor, waveform or profile leaked.

    def test_native_failure_closes_generator_and_constructor_fails_before_ready(self):
        voice = adapter()
        def fail(_):
            raise RuntimeError('synthetic native failure')
        voice.runtime.before_yield = fail
        with self.assertRaisesRegex(RuntimeError, 'synthetic native failure'):
            warm.warmup(voice.runtime, voice.frontend)
        self.assertEqual(voice.runtime.events[-2:], ['native_close', 'synchronize'])
        gc.collect()
        self.assertTrue(all(reference() is None for reference in voice.runtime.weak_vectors))
        runtime = RuntimeDouble(); runtime.evidence = {'synthetic_fixture': True}
        frontend = adapter().frontend; frontend.runtime_evidence = {'synthetic_fixture': True}
        with patch.object(live.deployment, 'verify_local_assets'), \
             patch.object(live, 'HolosResident', return_value=runtime), \
             patch.object(live, 'UkrainianTextFrontend', return_value=frontend), \
             patch.object(warm, 'warmup', side_effect=RuntimeError('synthetic warmup failed')), \
             patch('builtins.print') as printed:
            with self.assertRaisesRegex(RuntimeError, 'synthetic warmup failed'):
                live.HolosLiveTTS({'backend': 'holos_live', 'model_path': '/fixture'})
        event = json.loads(printed.call_args.args[0])
        self.assertEqual(event['event'], 'holos_live_startup_failed')
        self.assertEqual(event['human_profiles_read'], 0)
        self.assertIsNone(event['end_to_end_latency_ms'])


if __name__ == '__main__':
    unittest.main()
