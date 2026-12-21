"""Synthetic PCM over real loopback HTTP; no neural voice/consent acceptance."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import struct
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import uuid
import wave

from aiohttp import ClientSession
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart, RemoteTTS
from labs.voice_translation.tts_worker import create_app, TTSService
from labs.voice_translation.voice_permissions import OperatorVoicePermissions
from labs.voice_translation.voice_profiles import (
    ConsentRequired, ProfileInvalidated, VoiceBinding, VoiceProfileStore,
    guard_profile_output, synthesis_reference,
)


TOKEN = 'unit-test-internal-tts-only-token-0000000000'
AUTH = {'Authorization': 'Bearer '+TOKEN}


def private_json(path, value):
    path.write_text(json.dumps(value))
    path.chmod(0o600)


class ProfileVoice:
    streaming = 'synthetic_fixture_only'
    prosody_controls = ()
    runtime_voice_profiles = True
    require_runtime_profile = True
    languages = frozenset(('ru', 'en'))

    def __init__(self):
        self.entered, self.release = threading.Event(), threading.Event()
        self.release.set()
        self.paths, self.samples, self.closed = [], [], []
        self.calls = 0
        self.pause_after_first = False
        self._profile_poisoned = False

    def synthesize(self, text, language, prosody, *, voice_profile=None, voice_binding=None):
        self.calls += 1
        with synthesis_reference(voice_profile, voice_binding, required=True) as path:
            self.paths.append(path)
            with wave.open(str(path), 'rb') as wav:
                self.samples.append(struct.unpack('<h', wav.readframes(1))[0])
            try:
                if self.pause_after_first:
                    yield AudioPart(b'\x11\x00'*480, 24000)
                self.entered.set()
                if not self.release.wait(5):
                    raise RuntimeError('bounded fixture gate timed out')
                guard_profile_output(voice_profile, voice_binding)
                yield AudioPart(b'\x22\x00'*480, 24000)
            finally:
                self.closed.append(True)


class RemoteVoiceBridgeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.refs = self.root / 'references'
        self.refs.mkdir(mode=0o700)
        evidence = self.root / 'fixture-evidence.json'
        private_json(evidence, {'voice_identity_allowed': True, 'basis': 'speaker_explicit',
            'permission_for_unrelated_voices_or_future_tasks_inferred': False,
            'notice': 'Synthetic unit fixture, not evidence of real human consent'})
        value = {'schema': 'emergmesh.voice_permissions.v1', 'test_id': 'synthetic-bridge',
            'identity_required': True, 'reference_root': str(self.refs),
            'revocations_path': str(self.root / 'revocations.json'),
            'grant_seconds': 60., 'target_seconds': 1., 'min_voiced_seconds': 1.,
            'speakers': {speaker: {'directions': [direction], 'single_speaker_route': True,
                'scope': 'current_test_only', 'evidence_path': str(evidence),
                'evidence_sha256': hashlib.sha256(evidence.read_bytes()).hexdigest(),
                'permission_ref': 'synthetic fixture only'}
                for speaker, direction in (('a', 'outgoing'), ('b', 'incoming'))}}
        self.permission_path = self.root / 'permissions.json'
        private_json(self.permission_path, value)
        self.policy = OperatorVoicePermissions(self.permission_path)
        self.store = VoiceProfileStore('fixture-session', verify_consent=self.policy.verify,
            reference_root=self.refs, target_seconds=1., min_voiced_seconds=1., max_seconds=2.)
        self.bindings, self.leases = {}, []
        for speaker, direction, sample in (('a', 'outgoing', 1000), ('b', 'incoming', 2000)):
            self.store.reset(direction, 1)
            binding = VoiceBinding('fixture-session', speaker, direction, 1)
            self.bindings[speaker] = binding
            self.store.grant(self.policy.make_grant(binding, 'grant-'+speaker, 0, 16000, 1))
            for index in range(50):
                frame = PCMFrame(struct.pack('<h', sample)*320, 16000, 1, index, index*.02, index*320)
                self.store.append(binding, frame, speech=True, isolated_speaker=True)
        self.voice = ProfileVoice()
        self.server = TestServer(create_app({'en': self.voice}, TOKEN, voice_policy=self.policy))
        await self.server.start_server()
        self.client = ClientSession()

    async def asyncTearDown(self):
        self.voice.release.set()
        for lease in self.leases:
            lease.close()
        self.store.close()
        await self.client.close()
        await self.server.close()
        self.temp.cleanup()

    def snapshot(self, speaker='a', request_id=None):
        binding = self.bindings[speaker]
        lease = self.store.acquire(binding)
        self.leases.append(lease)
        snapshot = lease.export_snapshot(binding)
        snapshot['pcm_b64'] = base64.b64encode(snapshot.pop('pcm')).decode('ascii')
        return {'text': 'Synthetic test only', 'language': 'en', 'prosody': {},
                'request_id': request_id or uuid.uuid4().hex, 'voice_profile': snapshot}

    async def remote(self):
        with mock.patch.dict(os.environ, {'EMERGMESH_TTS_TOKEN': TOKEN}):
            return await asyncio.to_thread(RemoteTTS, {'url': str(self.server.make_url('/')).rstrip('/')})

    async def wait_until(self, predicate, timeout=1.):
        deadline = time.monotonic()+timeout
        while not predicate():
            if time.monotonic() > deadline:
                self.fail('bounded condition did not become true')
            await asyncio.sleep(.01)

    async def test_authenticated_profile_route_preserves_speaker_scope_and_native_rate(self):
        remote = await self.remote()
        self.assertTrue(remote.runtime_voice_profiles)
        self.assertTrue(remote.require_runtime_profile)
        self.assertEqual(remote.profile_languages, frozenset(('en',)))
        for speaker in ('a', 'b'):
            binding = self.bindings[speaker]
            with self.store.acquire(binding) as lease:
                parts = await asyncio.to_thread(lambda: list(remote.synthesize('hello', 'en', {},
                                            voice_profile=lease, voice_binding=binding)))
            self.assertEqual(len(parts), 1)
            self.assertEqual((parts[0].sample_rate, parts[0].channels), (24000, 1))
        self.assertEqual(self.voice.samples, [1000, 2000])
        await self.wait_until(lambda: not list(self.refs.iterdir()))
        with self.assertRaises(ConsentRequired):
            list(remote.synthesize('hello', 'en', {}))

    async def test_auth_origin_and_policy_gate_precede_reference_decode(self):
        url = self.server.make_url('/v2/voice/synthesize')
        async with self.client.post(url, json={}) as response:
            self.assertEqual(response.status, 401)
        async with self.client.post(url, json={}, headers={**AUTH, 'Origin': 'https://example.test'}) as response:
            self.assertEqual(response.status, 403)
        body = self.snapshot()
        body['voice_profile']['binding']['speaker_id'] = 'unapproved'
        body['voice_profile']['pcm_b64'] = 'never decode this'
        with mock.patch('labs.voice_translation.tts_worker.base64.b64decode',
                        side_effect=AssertionError('unapproved PCM was decoded')):
            async with self.client.post(url, json=body, headers=AUTH) as response:
                self.assertEqual(response.status, 403)
        self.assertEqual(self.voice.calls, 0)
        self.assertEqual(list(self.refs.iterdir()), [])
        async with self.client.post(self.server.make_url('/v2/synthesize'),
                json={'text': 'hello', 'language': 'en', 'prosody': {}}, headers=AUTH) as response:
            self.assertEqual(response.status, 403)  # no stock-voice fallback

    async def test_cancel_before_registration_cannot_resurrect_a_profile(self):
        request_id = uuid.uuid4().hex
        async with self.client.post(self.server.make_url('/v2/voice/cancel'),
                json={'request_id': request_id}, headers=AUTH) as response:
            self.assertEqual(response.status, 200)
            self.assertFalse((await response.json())['native_call_cancelled'])
        async with self.client.post(self.server.make_url('/v2/voice/synthesize'),
                json=self.snapshot(request_id=request_id), headers=AUTH) as response:
            self.assertEqual(response.status, 409)
        self.assertEqual(self.voice.calls, 0)
        self.assertEqual(list(self.refs.iterdir()), [])

    async def test_local_lease_revoke_cancels_blocked_remote_call_and_removes_reference(self):
        self.voice.pause_after_first = True
        self.voice.release.clear()
        remote = await self.remote()
        binding = self.bindings['a']
        lease = self.store.acquire(binding)
        self.leases.append(lease)
        iterator = remote.synthesize('hello', 'en', {}, voice_profile=lease, voice_binding=binding)
        first = await asyncio.to_thread(next, iterator)
        self.assertEqual(first.sample_rate, 24000)
        await self.wait_until(self.voice.entered.is_set)
        self.assertTrue(self.voice.paths[0].exists())
        self.store.revoke(binding)
        await self.wait_until(lambda: not self.voice.paths[0].exists(), timeout=.8)
        self.assertFalse(self.voice.release.is_set())  # native fixture is still blocked
        with self.assertRaises(ProfileInvalidated):
            await asyncio.to_thread(next, iterator)
        self.assertEqual(len(self.voice.closed), 0)
        self.voice.release.set()
        await self.wait_until(lambda: bool(self.voice.closed))

    async def test_durable_revocation_is_prompt_and_does_not_invalidate_another_speaker(self):
        self.voice.release.clear()
        first = await self.client.post(self.server.make_url('/v2/voice/synthesize'),
                                       json=self.snapshot('a'), headers=AUTH)
        await self.wait_until(self.voice.entered.is_set)
        second = await self.client.post(self.server.make_url('/v2/voice/synthesize'),
                                        json=self.snapshot('b'), headers=AUTH)
        remote = await self.remote()
        started = time.monotonic()
        result = await asyncio.to_thread(remote.revoke_voice, VoiceBinding('old-session', 'a', 'outgoing', 0))
        self.assertLess(time.monotonic()-started, .5)
        self.assertEqual(result['logical_requests_invalidated'], 1)
        self.assertFalse(result['native_call_cancelled'])
        self.assertFalse(self.voice.paths[0].exists())
        fresh_policy = OperatorVoicePermissions(self.permission_path)
        with self.assertRaises(ConsentRequired):
            fresh_policy.make_grant(VoiceBinding('new-session', 'a', 'outgoing', 99), 'new', 0, 16000, 1)
        self.voice.release.set()
        self.assertNotIn(b'"type": "audio"', await first.read())
        other = await second.read()
        self.assertIn(b'"type": "audio"', other)
        self.assertIn(b'"type": "done"', other)
        self.assertEqual(self.voice.samples, [1000, 2000])
        self.assertEqual(list(self.refs.iterdir()), [])

    async def test_shared_ledger_revocation_is_seen_even_without_control_rpc(self):
        self.voice.release.clear()
        response = await self.client.post(self.server.make_url('/v2/voice/synthesize'),
                                          json=self.snapshot(), headers=AUTH)
        await self.wait_until(self.voice.entered.is_set)
        OperatorVoicePermissions(self.permission_path).revoke('a', 'outgoing')
        await self.wait_until(lambda: not self.voice.paths[0].exists(), timeout=.8)
        self.assertFalse(self.voice.release.is_set())
        self.voice.release.set()
        self.assertNotIn(b'"type": "audio"', await response.read())

    async def test_remote_reports_required_recycle_from_failed_profile_backend(self):
        def failed_profile(*_args, voice_profile=None, voice_binding=None):
            with synthesis_reference(voice_profile, voice_binding, required=True):
                self.voice._profile_poisoned = True
                raise RuntimeError('synthetic native failure')
            yield  # keep the fixture a generator
        self.voice.synthesize = failed_profile
        remote = await self.remote()
        with self.store.acquire(self.bindings['a']) as lease:
            with self.assertRaises(RuntimeError):
                await asyncio.to_thread(lambda: list(remote.synthesize('hello', 'en', {},
                    voice_profile=lease, voice_binding=self.bindings['a'])))
        self.assertTrue(remote.recycle_required)
        async with self.client.get(self.server.make_url('/v2/capabilities'), headers=AUTH) as response:
            self.assertTrue((await response.json())['languages']['en']['recycle_required'])
        self.assertEqual(list(self.refs.iterdir()), [])

    async def test_disconnect_removes_reference_while_native_ownership_is_retained(self):
        self.voice.release.clear()
        response = await self.client.post(self.server.make_url('/v2/voice/synthesize'),
                                          json=self.snapshot(), headers=AUTH)
        await self.wait_until(self.voice.entered.is_set)
        self.assertTrue(self.voice.paths[0].exists())
        response.close()
        await self.wait_until(lambda: not self.voice.paths[0].exists(), timeout=.8)
        self.assertFalse(self.voice.release.is_set())
        self.assertEqual(len(self.voice.closed), 0)
        self.voice.release.set()
        await self.wait_until(lambda: bool(self.voice.closed))

    async def test_repeated_handler_cancellation_keeps_capacity_until_native_finishes(self):
        class ResponseDouble:
            def __init__(self, **_):
                pass
            async def prepare(self, _request):
                pass
            async def write(self, _data):
                pass
            async def write_eof(self):
                pass

        self.voice.release.clear()
        service = TTSService({'en': self.voice}, TOKEN, voice_policy=self.policy)
        request = SimpleNamespace(transport=SimpleNamespace(is_closing=lambda: False))
        with mock.patch('labs.voice_translation.tts_worker.web.StreamResponse', ResponseDouble):
            task = asyncio.create_task(service.stream(request, self.snapshot(), profile=True))
            await self.wait_until(self.voice.entered.is_set)
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()  # while cleanup is awaiting the cancelled monitor
            await asyncio.sleep(.02)
            try:
                self.assertFalse(task.done())
                self.assertEqual(service.active, 1)
                self.assertEqual(len(service.voice_jobs), 1)
                self.assertFalse(self.voice.paths[0].exists())
            finally:
                self.voice.release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await task
        self.assertEqual(service.active, 0)
        self.assertEqual(service.voice_jobs, {})

    async def test_fixed_voice_baseline_still_uses_original_small_request_route(self):
        class FixedVoice:
            streaming, prosody_controls = 'fixture_only', ()
            def synthesize(self, *_):
                yield AudioPart(b'\x11\x00'*320, 16000)

        baseline = TestServer(create_app({'en': FixedVoice()}, TOKEN))
        await baseline.start_server()
        try:
            with mock.patch.dict(os.environ, {'EMERGMESH_TTS_TOKEN': TOKEN}):
                remote = await asyncio.to_thread(RemoteTTS, {'url': str(baseline.make_url('/')).rstrip('/')})
            self.assertFalse(remote.runtime_voice_profiles)
            self.assertFalse(remote.require_runtime_profile)
            result = await asyncio.to_thread(lambda: list(remote.synthesize('hello', 'en', {})))
            self.assertEqual(result[0].sample_rate, 16000)
            async with self.client.post(baseline.make_url('/v2/synthesize'), headers=AUTH,
                    json={'text': 'hello', 'language': [], 'prosody': {}}) as response:
                self.assertEqual(response.status, 400)
        finally:
            await baseline.close()

    async def test_snapshot_bounds_and_unsupported_language_fail_before_native(self):
        for field, value in (('ttl_seconds', 10**1000), ('ttl_seconds', -(10**1000)),
                             ('ttl_seconds', float('nan')), ('ttl_seconds', float('inf')),
                             ('ttl_seconds', True), ('ttl_seconds', '5'), ('channels', True),
                             ('source_start_frame', -1), ('voiced_frames', 0)):
            with self.subTest(field=field):
                body = self.snapshot()
                body['voice_profile'][field] = value
                try:
                    async with self.client.post(self.server.make_url('/v2/voice/synthesize'),
                            json=body, headers=AUTH) as response:
                        if field == 'ttl_seconds':
                            self.assertEqual(response.status, 400)
                        else:
                            self.assertIn(response.status, (400, 403))
                finally:
                    self.leases[-1].close()
        remote = await self.remote()
        with self.store.acquire(self.bindings['a']) as lease:
            with self.assertRaises(ValueError):
                list(remote.synthesize('hello', 'uk', {}, voice_profile=lease, voice_binding=self.bindings['a']))
        self.assertEqual(self.voice.calls, 0)
        self.assertEqual(list(self.refs.iterdir()), [])


class CancellationBudgetTests(unittest.TestCase):
    def test_tombstones_are_bounded_and_do_not_evict_unexpired_cancel_fences(self):
        from aiohttp import web
        service = TTSService({}, TOKEN)
        with mock.patch('labs.voice_translation.tts_worker.time.monotonic', return_value=0.):
            for index in range(256):
                service.remember(f'{index:032x}')
            with self.assertRaises(web.HTTPServiceUnavailable):
                service.remember(f'{256:032x}')
            self.assertIn('0'*32, service.tombstones)
            self.assertEqual(len(service.tombstones), 256)
        with mock.patch('labs.voice_translation.tts_worker.time.monotonic', return_value=61.):
            service.remember(f'{256:032x}')
        self.assertEqual(len(service.tombstones), 1)


if __name__ == '__main__':
    unittest.main()
