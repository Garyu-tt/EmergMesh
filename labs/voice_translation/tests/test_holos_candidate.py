from contextlib import nullcontext
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import threading
import unittest
import wave
import zipfile

import numpy as np

from labs.voice_translation import holos_benchmark as holos
from labs.voice_translation import tts_benchmark
from labs.voice_translation.deploy import bootstrap_holos as bootstrap


class HolosCandidateTests(unittest.TestCase):
    def test_fixed_frontend_preserves_licensed_text_and_hashes(self):
        fixtures = holos.load_frontend()
        _, texts = tts_benchmark.load_texts(holos.FIXTURE.with_name('manifest.json'))
        self.assertEqual(set(fixtures), {t['text'] for t in texts if t['language'] == 'uk'})
        changed = json.loads(holos.FIXTURE.read_text())
        changed['texts'][0]['stressed_text'] += ' інше'
        with tempfile.TemporaryDirectory() as name:
            path = Path(name) / 'changed.json'
            path.write_text(json.dumps(changed, ensure_ascii=False))
            with self.assertRaises(ValueError):
                holos.load_frontend(path, expected_sha256=hashlib.sha256(path.read_bytes()).hexdigest())

    def test_explicit_approval_required_and_registry_restored(self):
        original = tts_benchmark.LOCAL_BACKENDS
        with self.assertRaises(ValueError):
            holos.validate_voice_config({'backend': 'holos'}, None)
        with self.assertRaises(ValueError):
            holos.validate_voice_config({'backend': 'holos', 'voice_path': 'fixture', 'device': 'cuda:8'}, {'basis': 'fixture'})
        from labs.voice_translation.backends import TTS_TYPES
        self.assertNotIn('holos', TTS_TYPES)
        with holos.registered_benchmark():
            self.assertIn('holos', TTS_TYPES)
            self.assertIn('holos', tts_benchmark.LOCAL_BACKENDS)
        self.assertNotIn('holos', TTS_TYPES)
        self.assertEqual(tts_benchmark.LOCAL_BACKENDS, original)

    def test_adapter_consumes_native_chunks_and_writes_complete_real_wav(self):
        class Native:
            def __init__(self, value):
                self.value = np.array([value], dtype=np.float32)
            def detach(self): return self
            def float(self): return self
            def cpu(self): return self
            def numpy(self): return self.value
        closed = []
        def stream(*args, **kwargs):
            try:
                yield Native([0., .5, 2.])
                yield Native([-.5, 0.])
            finally:
                closed.append(True)
        voice = holos.HolosCandidate.__new__(holos.HolosCandidate)
        voice.frontend, voice.lock = holos.load_frontend(), threading.Lock()
        voice.np, voice.device, voice.seed, voice.chunk_frames = np, 'cpu', 1, 20
        voice.reference, voice.last_diagnostics = Path('explicit-synthetic-test-fixture.wav'), {}
        voice.torch = SimpleNamespace(random=SimpleNamespace(default_generator=SimpleNamespace(manual_seed=lambda value: None)),
                                      inference_mode=nullcontext, isfinite=np.isfinite)
        voice.encoder = lambda *a, **k: np.zeros((1, 256), dtype=np.float32)
        voice.model = SimpleNamespace(stream=stream)
        text = next(iter(voice.frontend))
        with tempfile.TemporaryDirectory() as name:
            path = Path(name) / 'actual_pcm_fixture.wav'
            result = tts_benchmark.measure_tts(voice, {'text': text, 'language': 'uk'}, path)
            self.assertEqual(result['status'], 'ok')
            self.assertTrue(result['native_audio_streaming'])
            self.assertIsNone(result['end_to_end_latency_ms'])
            self.assertEqual(len(result['chunks']), 2)
            with wave.open(str(path), 'rb') as reader:
                self.assertEqual((reader.getnframes(), reader.getframerate(), reader.getnchannels()), (5, 24000, 1))
                self.assertEqual(len(reader.readframes(5)), 10)
        self.assertEqual(closed, [True])
        self.assertEqual(voice.last_diagnostics['clipped_samples'], 1)
        self.assertTrue(voice.last_diagnostics['reference_encoding_included_each_call'])
        with self.assertRaises(ValueError):
            list(voice.synthesize('arbitrary unprovisioned text', 'uk', {}))

    def test_lock_excludes_presets_and_pins_read_only_base(self):
        lock, digest = bootstrap.load_lock()
        self.assertEqual(len(digest), 64)
        self.assertNotIn('voices.pt', {p['path'] for p in lock['assets']})
        self.assertFalse(any(p['name'] in ('torch', 'torchaudio', 'transformers') for p in lock['packages']))
        self.assertEqual(lock['borrowed_packages']['torch'], '2.7.1+cu118')

    def test_wheel_paths_and_verify_do_not_repair_or_overwrite(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            site = root / 'site'
            site.mkdir()
            wheel = root / 'fixture.whl'
            with zipfile.ZipFile(wheel, 'w') as archive:
                archive.writestr('../outside', 'bad')
            with self.assertRaises(ValueError):
                bootstrap.unpack_wheel(wheel, site)
            self.assertFalse((root / 'outside').exists())
            with zipfile.ZipFile(wheel, 'w') as archive:
                archive.writestr('fixture.py', 'approved')
            with self.assertRaises(ValueError):
                bootstrap.unpack_wheel(wheel, site, verify_only=True)
            self.assertFalse((site / 'fixture.py').exists())
            bootstrap.unpack_wheel(wheel, site)
            bootstrap.unpack_wheel(wheel, site, verify_only=True)
            (site / 'fixture.py').write_text('changed')
            with self.assertRaises(ValueError):
                bootstrap.unpack_wheel(wheel, site)
            self.assertEqual((site / 'fixture.py').read_text(), 'changed')


if __name__ == '__main__':
    unittest.main()
