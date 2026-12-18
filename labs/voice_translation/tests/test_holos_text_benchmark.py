from pathlib import Path
from types import SimpleNamespace
import tempfile
import threading
import unittest
from unittest.mock import patch

from labs.voice_translation import holos_benchmark as fixed
from labs.voice_translation import holos_text_benchmark as general
from labs.voice_translation.holos_frontend import FrontendError, FrontendResult
from labs.voice_translation import tts_benchmark
from labs.voice_translation.backends import AudioPart, TTS_TYPES


class GeneralTextBenchmarkTests(unittest.TestCase):
    def candidate(self, events):
        voice = general.HolosUkrainianTextCandidate.__new__(general.HolosUkrainianTextCandidate)
        voice._text_lock = threading.Lock()
        voice.frontend = {'public_fixed_fixture': {}}
        voice.frontend_runtime_evidence = {'component_fixture': 'synthetic_no_model_inference'}
        def convert(text, language):
            events.append('frontend')
            if language != 'uk':
                raise FrontendError('unsupported_language')
            return FrontendResult(text, text, 'pa!', {'phonemes_sha256': 'fixture',
                                                     'total_frontend_ms': 0.})
        voice.text_frontend = SimpleNamespace(convert=convert)
        voice.last_diagnostics = {}
        return voice

    def test_measured_native_path_includes_frontend_and_removes_private_map(self):
        events = []
        voice = self.candidate(events)
        def synthesize(instance, text, language, prosody):
            events.append('native')
            self.assertEqual(instance.frontend, {text: {'phonemes': 'pa!', 'phonemes_sha256': 'fixture'}})
            instance.last_diagnostics = {'frontend_scope': 'old_fixed', 'frontend_fixture_sha256': 'old'}
            try:
                yield AudioPart(b'\x00\x00' * 24, 24000)
                yield AudioPart(b'\x00\x00' * 24, 24000)
            finally:
                events.append('closed')
        with tempfile.TemporaryDirectory() as name, patch.object(fixed.HolosCandidate, 'synthesize', synthesize):
            result = tts_benchmark.measure_tts(voice, {'text': 'Нове речення.', 'language': 'uk'}, Path(name)/'fixture.wav')
        self.assertEqual(events, ['frontend', 'native', 'closed'])
        self.assertEqual(result['status'], 'ok')
        self.assertIsNone(result['end_to_end_latency_ms'])
        self.assertEqual(result['artifact']['duration_seconds'], .002)
        self.assertEqual(voice.frontend, {'public_fixed_fixture': {}})
        self.assertEqual(voice.last_diagnostics['frontend_scope'], 'offline_uk_lexical_text')
        self.assertNotIn('frontend_fixture_sha256', voice.last_diagnostics)

    def test_cancellation_restores_map_and_registry_is_process_scoped(self):
        voice = self.candidate([])
        closed = []
        def synthesize(instance, *args):
            try:
                instance.last_diagnostics = {}
                yield AudioPart(b'\x00\x00', 24000)
                yield AudioPart(b'\x00\x00', 24000)
            finally:
                closed.append(True)
        with patch.object(fixed.HolosCandidate, 'synthesize', synthesize):
            iterator = iter(voice.synthesize('Нове речення.', 'uk', {}))
            next(iterator)
            iterator.close()
        self.assertEqual(closed, [True])
        self.assertEqual(voice.frontend, {'public_fixed_fixture': {}})
        with general.registered_benchmark():
            self.assertIn('holos_uk', TTS_TYPES)
        self.assertNotIn('holos_uk', TTS_TYPES)
        self.assertNotIn('holos_uk', tts_benchmark.LOCAL_BACKENDS)
        with self.assertRaises(FrontendError):
            list(voice.synthesize('Hello.', 'en', {}))
        self.assertEqual(voice.last_diagnostics['frontend_failure']['reason'], 'unsupported_language')


if __name__ == '__main__':
    unittest.main()
