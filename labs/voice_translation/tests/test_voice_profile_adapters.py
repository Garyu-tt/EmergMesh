"""Adapter contract doubles, not neural voice or native GPU acceptance tests."""
from contextlib import nullcontext
import struct
import tempfile
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest import mock
import wave

import numpy as np

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import ChatterboxTTS, CosyVoice3TTS
from labs.voice_translation.voice_profiles import (
    ConsentGrant, ConsentRequired, ProfileInvalidated, VoiceBinding, VoiceProfileStore,
)


class TensorDouble:
    def detach(self):
        return self
    def cpu(self):
        return self
    def numpy(self):
        return np.full(480, .1, dtype=np.float32)


class VoiceAdapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = VoiceProfileStore('fixture', verify_consent=lambda _: True,
            reference_root=Path(self.tmp.name), target_seconds=1., min_voiced_seconds=1., max_seconds=2.)
        self.store.reset('outgoing', 0)
        self.a, self.b = (VoiceBinding('fixture', name, 'outgoing', 0) for name in ('a', 'b'))
        for binding, value in ((self.a, 1000), (self.b, 2000)):
            self.store.grant(ConsentGrant(binding, 'test-'+binding.speaker_id, 'a'*64,
                'synthetic unit fixture; no real speaker permission', 0, sample_rate=16000))
            for index in range(50):
                frame = PCMFrame(struct.pack('<h', value)*320, 16000, 1, index, index*.02, index*320)
                self.store.append(binding, frame, speech=True, isolated_speaker=True)

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def chatter(self, generate):
        engine = ChatterboxTTS.__new__(ChatterboxTTS)
        engine.require_runtime_profile, engine.prompt = True, None
        engine.lock = threading.Lock()
        engine.model = SimpleNamespace(conds=None, sr=24000)
        engine.model.generate = generate
        return engine

    def test_chatter_uses_each_explicit_reference_and_clears_conditioning_before_yield(self):
        seen = []
        def generate(text, **kwargs):
            self.assertIsNone(engine.model.conds)
            with wave.open(kwargs['audio_prompt_path'], 'rb') as wav:
                seen.append(struct.unpack('<h', wav.readframes(1))[0])
            engine.model.conds = {'private_speaker_tensor': seen[-1]}
            return TensorDouble()
        engine = self.chatter(generate)
        for binding in (self.a, self.b):
            with self.store.acquire(binding) as lease:
                generator = engine.synthesize('hello', 'en', {}, voice_profile=lease, voice_binding=binding)
                part = next(generator)
                self.assertEqual(part.sample_rate, 24000)
                self.assertIsNone(engine.model.conds)  # even while consumer is suspended
                generator.close()
        self.assertEqual(seen, [1000, 2000])

    def test_chatter_has_no_live_default_fallback_and_discards_revoked_native_result(self):
        calls = []
        def generate(text, **kwargs):
            calls.append(kwargs['audio_prompt_path'])
            engine.model.conds = {'private_speaker_tensor': True}
            self.store.revoke(self.a)
            return TensorDouble()
        engine = self.chatter(generate)
        with self.assertRaises(ConsentRequired):
            list(engine.synthesize('hello', 'en', {}))
        self.assertEqual(calls, [])
        with self.store.acquire(self.a) as lease:
            with self.assertRaises(ProfileInvalidated):
                list(engine.synthesize('hello', 'en', {}, voice_profile=lease, voice_binding=self.a))
        self.assertIsNone(engine.model.conds)
        self.assertEqual(len(calls), 1)
        self.assertFalse(Path(calls[0]).exists())

    def test_cosy_drops_revoked_stream_and_rejects_reuse_after_interruption(self):
        produced, closed, calls = [], [], []
        def inference(text, instructions, prompt, **kwargs):
            calls.append(kwargs)
            self.assertTrue(Path(prompt).is_file())
            try:
                for index in range(3):
                    produced.append(index)
                    yield {'tts_speech': TensorDouble()}
            finally:
                closed.append(True)
        engine = CosyVoice3TTS.__new__(CosyVoice3TTS)
        engine.require_runtime_profile, engine.prompt = True, None
        engine.device_index, engine._profile_poisoned, engine.lock = 0, False, threading.Lock()
        engine.model = SimpleNamespace(inference_instruct2=inference, sample_rate=24000)
        torch_double = SimpleNamespace(cuda=SimpleNamespace(device=lambda _: nullcontext()))
        with mock.patch.dict('sys.modules', {'torch': torch_double}):
            with self.store.acquire(self.a) as lease:
                generator = engine.synthesize('hello', 'en', {}, voice_profile=lease, voice_binding=self.a)
                next(generator)
                self.store.revoke(self.a)
                with self.assertRaises(ProfileInvalidated):
                    next(generator)
            self.assertEqual(produced, [0])
            self.assertEqual(closed, [True])
            self.assertEqual(calls, [{'zero_shot_spk_id': '', 'stream': True}])
            self.assertTrue(engine._profile_poisoned)
            with self.store.acquire(self.b) as lease:
                with self.assertRaisesRegex(RuntimeError, 'worker process recycle'):
                    list(engine.synthesize('hello', 'en', {}, voice_profile=lease, voice_binding=self.b))
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])


if __name__ == '__main__':
    unittest.main()
