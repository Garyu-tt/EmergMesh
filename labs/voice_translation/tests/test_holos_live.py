"""Synthetic model doubles with real scoped leases/PCM; no neural acceptance."""
from __future__ import annotations

import asyncio
from contextlib import nullcontext
import gc
import hashlib
import json
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import weakref

import numpy as np
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import RemoteTTS, TTS_TYPES
from labs.voice_translation import holos_live as live
from labs.voice_translation.holos_frontend import FrontendResult, normalize_input
from labs.voice_translation.holos_runtime import bounded_alignment, read_pcm_reference
from labs.voice_translation.deploy import bootstrap_holos_live as deploy
from labs.voice_translation.tts_worker import create_app
from labs.voice_translation.voice_permissions import OperatorVoicePermissions
from labs.voice_translation.voice_profiles import (
    ConsentGrant, ConsentRequired, ProfileInvalidated, VoiceBinding, VoiceProfileStore,
)


class Vector:
    def __init__(self, value):
        self.value = value


class Native:
    def __init__(self, values):
        self.values = np.asarray(values, dtype=np.float32)
    def detach(self):
        return self
    def float(self):
        return self
    def cpu(self):
        return self
    def numpy(self):
        return self.values


class RuntimeDouble:
    vocabulary = frozenset('pa!')
    max_chunk_samples = 240
    def __init__(self):
        self.events, self.references, self.weak_vectors = [], [], []
        self.before_yield = None
        self.sync_hook = None
        self.output = None
        self.closed = 0
    def inference_context(self):
        return nullcontext()
    def begin(self):
        self.events.append('begin')
    def synchronize(self):
        self.events.append('synchronize')
        if self.sync_hook:
            self.sync_hook()
    def reference_vector(self, path, check):
        check()
        samples, rate, evidence = read_pcm_reference(path)
        check()
        value = int(round(samples[0] * 32768))
        self.references.append((value, rate, evidence['reference_source_channels']))
        vector = Vector(value)
        self.weak_vectors.append(weakref.ref(vector))
        return vector, evidence
    def valid_vector(self, value):
        return isinstance(value, Vector)
    def stream(self, phonemes, voice):
        try:
            for index in range(2):
                self.events.append(('native', index))
                if self.before_yield:
                    self.before_yield(index)
                values = np.full((1, 120), voice.value / 32768, dtype=np.float32)
                yield Native(values if self.output is None else self.output)
        finally:
            self.closed += 1
            self.events.append('native_close')


def adapter():
    value = live.HolosLiveTTS.__new__(live.HolosLiveTTS)
    value.runtime = RuntimeDouble()
    def convert(text, language):
        value.runtime.events.append('frontend')
        normalized, diagnostics = normalize_input(text, language)
        return FrontendResult(normalized, normalized, 'pa!', diagnostics)
    value.frontend = SimpleNamespace(convert=convert)
    value.lock = threading.Lock()
    value._profile_poisoned, value.last_diagnostics = False, {}
    return value


def enroll(store, binding, *, sample=1000, grant=None):
    store.reset(binding.direction, binding.epoch)
    store.grant(grant or ConsentGrant(binding, 'fixture-'+binding.speaker_id, 'a'*64,
        'synthetic contract fixture; no real speaker permission', 0, sample_rate=16000, channels=2))
    pcm = np.tile(np.array([sample, sample + 2000], dtype='<i2'), (320, 1)).tobytes()
    for sequence in range(100):
        store.append(binding, PCMFrame(pcm, 16000, 2, sequence, sequence*.02, sequence*320),
                     speech=True, isolated_speaker=True)


class HolosLiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.store = VoiceProfileStore('holos-fixture', verify_consent=lambda _: True,
            reference_root=self.root, target_seconds=2., min_voiced_seconds=1., max_seconds=3.)
        self.a = VoiceBinding('holos-fixture', 'a', 'outgoing', 0)
        self.b = VoiceBinding('holos-fixture', 'b', 'incoming', 0)
        enroll(self.store, self.a, sample=1000)
        enroll(self.store, self.b, sample=3000)
        self.voice = adapter()
    def tearDown(self):
        self.store.close()
        self.temp.cleanup()
    def stream(self, lease, binding, text='Вітаю!'):
        return self.voice.synthesize(text, 'uk', {}, voice_profile=lease, voice_binding=binding)

    def test_requires_exact_live_profile_before_frontend_or_audio_access(self):
        with self.assertRaises(ConsentRequired):
            list(self.voice.synthesize('Вітаю!', 'uk', {}))
        with self.store.acquire(self.a) as lease:
            with self.assertRaises(ProfileInvalidated):
                list(self.stream(lease, self.b))
        self.assertEqual(self.voice.runtime.events, [])
        self.assertEqual(list(self.root.iterdir()), [])
        for field in ('voice_path', 'voice_sha256', 'voice_approval_file', 'permission_ref'):
            with self.subTest(field=field), self.assertRaises(ValueError):
                live.validate_config({'backend': 'holos_live', 'model_path': '/fixture', field: 'forbidden'})
        with self.assertRaises(ValueError):
            live.validate_config({'backend': 'holos_live', 'model_path': '/fixture', 'require_runtime_profile': False})

    def test_separate_speakers_downmix_and_no_retained_vector_or_reference(self):
        outputs = []
        for binding in (self.a, self.b):
            with self.store.acquire(binding) as lease:
                parts = list(self.stream(lease, binding))
                self.assertEqual(len(parts), 2)
                self.assertTrue(all((p.sample_rate, p.channels) == (24000, 1) for p in parts))
                outputs.append(np.frombuffer(parts[0].pcm, dtype='<i2')[0])
            self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(outputs, [2000, 4000])  # Both stereo channels used.
        self.assertEqual(self.voice.runtime.references, [(2000, 16000, 2), (4000, 16000, 2)])
        gc.collect()
        self.assertTrue(all(reference() is None for reference in self.voice.runtime.weak_vectors))
        self.assertFalse(hasattr(self.voice, 'reference'))
        self.assertFalse(self.voice.last_diagnostics['identity_quality_validated'])
        self.assertEqual(self.voice.last_diagnostics['prosody_hints_applied'], [])

    def test_revoke_between_chunks_stops_next_native_and_safe_reuse(self):
        with self.store.acquire(self.a) as lease:
            generator = self.stream(lease, self.a)
            next(generator)
            self.store.revoke(self.a)
            with self.assertRaises(ProfileInvalidated):
                next(generator)
        self.assertEqual([x for x in self.voice.runtime.events if isinstance(x, tuple)], [('native', 0)])
        self.assertEqual(self.voice.runtime.events[-2:], ['native_close', 'synchronize'])
        self.assertFalse(self.voice._profile_poisoned)
        self.assertTrue(self.voice.lock.acquire(blocking=False))
        self.voice.lock.release()
        with self.store.acquire(self.b) as lease:
            self.assertEqual(len(list(self.stream(lease, self.b))), 2)

    def test_revoke_during_native_discards_result_and_holds_lock_until_cleanup(self):
        entered, release, synchronized = threading.Event(), threading.Event(), threading.Event()
        result, errors = [], []
        def block(index):
            entered.set()
            if not release.wait(2):
                raise RuntimeError('bounded synthetic native wait expired')
        self.voice.runtime.before_yield = block
        self.voice.runtime.sync_hook = lambda: synchronized.set() if entered.is_set() else None
        with self.store.acquire(self.a) as lease:
            generator = self.stream(lease, self.a)
            def run():
                try:
                    result.extend(generator)
                except BaseException as error:
                    errors.append(type(error))
            thread = threading.Thread(target=run)
            thread.start()
            try:
                self.assertTrue(entered.wait(2))
                self.store.revoke(self.a)
                self.assertFalse(self.voice.lock.acquire(blocking=False))
                self.assertFalse(synchronized.is_set())
                self.assertEqual(list(self.root.iterdir()), [])
            finally:
                release.set()
                thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result, [])
        self.assertEqual(errors, [ProfileInvalidated])
        self.assertTrue(synchronized.is_set())
        self.assertEqual(self.voice.runtime.closed, 1)

    def test_cancel_closes_native_and_cleanup_failure_poison_preserves_original(self):
        with self.store.acquire(self.a) as lease:
            generator = self.stream(lease, self.a)
            next(generator)
            self.voice.runtime.sync_hook = lambda: (_ for _ in ()).throw(RuntimeError('synthetic CUDA cleanup failure'))
            generator.close()  # Preserve GeneratorExit; observable poisoned state.
        self.assertTrue(self.voice._profile_poisoned)
        self.assertEqual(self.voice.runtime.closed, 1)
        with self.store.acquire(self.b) as lease:
            with self.assertRaisesRegex(RuntimeError, 'worker process recycle'):
                list(self.stream(lease, self.b))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_unsupported_text_fails_explicitly_without_reference_encoder(self):
        for text, error in [('Через 5 хвилин.', live.HolosNumericTextUnsupported),
                            ('Це test.', live.HolosMixedOrUnsupportedSymbols)]:
            with self.subTest(text=text), self.store.acquire(self.a) as lease:
                with self.assertRaises(error):
                    list(self.stream(lease, self.a, text))
        self.assertEqual(self.voice.runtime.references, [])
        self.assertEqual(list(self.root.iterdir()), [])
        with self.assertRaises(live.HolosFrontendRejected):
            list(self.voice.synthesize('Hello.', 'en', {}))

    def test_native_shape_nan_and_vocabulary_fail_before_delivery(self):
        for output in (np.zeros((1, 241), dtype=np.float32), np.full((1, 2), np.nan, dtype=np.float32)):
            self.voice = adapter()
            self.voice.runtime.output = output
            with self.store.acquire(self.a) as lease, self.assertRaises(ValueError):
                next(self.stream(lease, self.a))
            self.assertEqual(self.voice.runtime.closed, 1)
        self.voice = adapter()
        self.voice.runtime.vocabulary = {'p', 'a'}
        with self.store.acquire(self.a) as lease, self.assertRaises(live.HolosPhonemeVocabularyUnsupported):
            list(self.stream(lease, self.a))
        self.assertEqual(self.voice.runtime.references, [])

    def test_alignment_budget_precedes_native_allocation(self):
        calls = []
        class Durations:
            def __init__(self, values):
                self.values = values
            def numel(self):
                return len(self.values)
            def min(self):
                return SimpleNamespace(item=lambda: min(self.values))
            def max(self):
                return SimpleNamespace(item=lambda: max(self.values))
            def sum(self):
                return SimpleNamespace(item=lambda: sum(self.values))
        original = lambda values, count: calls.append((values, count)) or 'native-result'
        for values in ([1201], [800, 800], [-1, 5], [0, 0]):
            with self.subTest(values=values), self.assertRaises(ValueError):
                bounded_alignment(original, Durations(values), len(values))
        self.assertEqual(calls, [])
        value = Durations([10, 20])
        self.assertEqual(bounded_alignment(original, value, 2), 'native-result')
        self.assertEqual(calls, [(value, 2)])

    def test_http_overlay_and_registry_are_process_scoped(self):
        lock, digest = deploy.load_lock()
        self.assertEqual(len(digest), 64)
        self.assertEqual(set(p['name'] for p in lock['packages']), set(deploy.VERSIONS))
        self.assertEqual(lock['total_wheel_bytes'], 3168581)
        self.assertFalse(any(p['name'] in ('torch', 'numpy', 'holos-tts') for p in lock['packages']))
        argv = deploy.launch_command('/repo', ['--config', '/private/config with spaces.json'])
        self.assertEqual(argv[-2:], ['--config', '/private/config with spaces.json'])
        self.assertIn('-I', argv)
        self.assertNotIn('holos_live', TTS_TYPES)
        with live.registered_worker():
            self.assertIs(TTS_TYPES['holos_live'], live.HolosLiveTTS)
        self.assertNotIn('holos_live', TTS_TYPES)


class HolosHTTPTest(unittest.IsolatedAsyncioTestCase):
    async def test_real_authenticated_bridge_with_required_profile_and_uk_capability(self):
        token = 'holos-synthetic-internal-fixture-token-000000'
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            refs = root / 'references'; refs.mkdir(mode=0o700)
            def private(path, value):
                path.write_text(json.dumps(value)); path.chmod(0o600)
            evidence = root / 'synthetic-evidence.json'
            private(evidence, {'voice_identity_allowed': True, 'basis': 'speaker_explicit',
                'permission_for_unrelated_voices_or_future_tasks_inferred': False,
                'notice': 'Synthetic HTTP fixture only, no real human consent'})
            permission = root / 'permissions.json'
            private(permission, {'schema': 'emergmesh.voice_permissions.v1', 'test_id': 'holos-http-fixture',
                'identity_required': True, 'reference_root': str(refs),
                'revocations_path': str(root / 'revocations.json'), 'grant_seconds': 60.,
                'target_seconds': 2., 'min_voiced_seconds': 1.,
                'speakers': {'a': {'directions': ['outgoing'], 'single_speaker_route': True,
                    'scope': 'current_test_only', 'evidence_path': str(evidence),
                    'evidence_sha256': hashlib.sha256(evidence.read_bytes()).hexdigest(),
                    'permission_ref': 'synthetic fixture only'}}})
            policy = OperatorVoicePermissions(permission)
            store = VoiceProfileStore('holos-http-fixture', verify_consent=policy.verify,
                reference_root=refs, target_seconds=2., min_voiced_seconds=1., max_seconds=3.)
            binding = VoiceBinding('holos-http-fixture', 'a', 'outgoing', 1)
            enroll(store, binding, grant=policy.make_grant(binding, 'fixture-grant', 0, 16000, 2))
            voice = adapter()
            server = TestServer(create_app({'uk': voice}, token, voice_policy=policy))
            await server.start_server()
            try:
                with patch.dict(os.environ, {'EMERGMESH_TTS_TOKEN': token}):
                    remote = await asyncio.to_thread(RemoteTTS, {'url': str(server.make_url('/')).rstrip('/')})
                self.assertEqual(remote.profile_languages, frozenset(('uk',)))
                self.assertTrue(remote.require_runtime_profile)
                with self.assertRaises(ConsentRequired):
                    list(remote.synthesize('Вітаю!', 'uk', {}))
                with store.acquire(binding) as lease:
                    parts = await asyncio.to_thread(lambda: list(remote.synthesize(
                        'Вітаю!', 'uk', {}, voice_profile=lease, voice_binding=binding)))
                self.assertEqual(sum(len(p.pcm) for p in parts), 480)
                self.assertTrue(all((p.sample_rate, p.channels) == (24000, 1) for p in parts))
                self.assertEqual(voice.runtime.references, [(2000, 16000, 2)])
                self.assertEqual(list(refs.iterdir()), [])
            finally:
                store.close()
                await server.close()


if __name__ == '__main__':
    unittest.main()
