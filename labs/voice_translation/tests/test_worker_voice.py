"""Synthetic PCM over real localhost WS; no identity-quality or device claims."""
import asyncio
import hashlib
import json
from pathlib import Path
import struct
import tempfile
import threading
import time
import unittest
from unittest import mock
import wave

from aiohttp import ClientSession, WSMsgType
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart
from labs.voice_translation.protocol import AudioPacket, decode_packet, encode_packet
from labs.voice_translation.voice_permissions import OperatorVoicePermissions
from labs.voice_translation.voice_profiles import guard_profile_output, synthesis_reference
from labs.voice_translation.worker import create_app


TOKEN = 'local-fixture-voice-worker-not-a-secret-0000'


def private_json(path, value):
    path.write_text(json.dumps(value), encoding='utf-8')
    path.chmod(0o600)


def permission_fixture(root):
    refs = root / 'refs'
    refs.mkdir(mode=0o700)
    evidence = root / 'evidence.json'
    private_json(evidence, {'basis': 'operator_submitted_in_reply_to_voice_transfer_request',
        'voice_identity_allowed': True, 'permission_for_unrelated_voices_or_future_tasks_inferred': False,
        'notice': 'Synthetic fixture only; not a record of actual human consent'})
    value = {'schema': 'emergmesh.voice_permissions.v1', 'test_id': 'synthetic-worker-tests',
        'identity_required': True, 'reference_root': str(refs),
        'revocations_path': str(root / 'revocations.json'), 'grant_seconds': 60.,
        'target_seconds': 1., 'min_voiced_seconds': 1.,
        'speakers': {speaker: {'directions': [direction], 'single_speaker_route': True,
            'scope': 'current_test_only', 'evidence_path': str(evidence),
            'evidence_sha256': hashlib.sha256(evidence.read_bytes()).hexdigest(),
            'permission_ref': 'synthetic fixture only'}
            for speaker, direction in (('operator', 'outgoing'), ('other', 'incoming'))}}
    path = root / 'permissions.json'
    private_json(path, value)
    return OperatorVoicePermissions(path), path, value


class ProfilePipeline:
    def __init__(self, policy):
        self.voice_policy = policy
        self.analysis, self.prepared, self.paths, self.references = [], [], [], []
        self.entered, self.release = threading.Event(), threading.Event()
        self.release.set()
        self.targets = ['en']

    def profile_languages(self):
        return self.targets

    def capabilities(self):
        return {'tts': {'en': {'streaming': 'synthetic_fixture'}}, 'translation_pairs': ['ru:en']}

    def enrollment_speech(self, frame):
        self.analysis.append(frame)
        return [(0., frame.duration_s)]  # fixture decision, not a neural VAD result

    def prepare(self, frame, source, target):
        self.prepared.append(frame)
        return {'source_text': 'SYNTHETIC', 'translated_text': 'SYNTHETIC',
                'source_lang': source, 'target_lang': target, 'prosody': {}}

    def synthesize(self, prepared, *, voice_profile=None, voice_binding=None):
        with synthesis_reference(voice_profile, voice_binding, required=True) as path:
            self.paths.append(path)
            with wave.open(str(path), 'rb') as wav:
                self.references.append((wav.getframerate(), wav.getnchannels(),
                                        struct.unpack('<hh', wav.readframes(1))))
            self.entered.set()
            if not self.release.wait(5):
                raise RuntimeError('bounded synthetic native gate timed out')
            guard_profile_output(voice_profile, voice_binding)
            yield AudioPart(b'\x11\x00' * 480, 24000)


class WorkerVoiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.policy, self.policy_path, self.policy_value = permission_fixture(self.root)
        self.pipeline = ProfilePipeline(self.policy)
        self.app = create_app(self.pipeline, TOKEN)
        self.worker = self.app['worker']
        self.server = TestServer(self.app)
        await self.server.start_server()
        self.client = ClientSession()
        self.events, self.audio = [], []
        self.sockets = []

    async def asyncTearDown(self):
        self.pipeline.release.set()
        for socket in self.sockets:
            await socket.close()
        await self.client.close()
        await self.server.close()
        self.temp.cleanup()

    async def connect(self):
        ws = await self.client.ws_connect(self.server.make_url('/v2/stream'),
                                          headers={'Authorization': 'Bearer ' + TOKEN})
        self.sockets.append(ws)
        ready = await ws.receive_json(timeout=2)
        self.assertEqual(ready['type'], 'ready')
        return ws, ready

    async def until(self, ws, predicate, timeout=2.):
        async def receive():
            while True:
                message = await ws.receive()
                if message.type == WSMsgType.TEXT:
                    value = message.json()
                    self.events.append(value)
                    self.assertNotEqual(value.get('type'), 'error', value)
                    if predicate(value):
                        return value
                elif message.type == WSMsgType.BINARY:
                    self.audio.append(decode_packet(message.data))
                else:
                    self.fail('unexpected closed synthetic WS: ' + str(message.type))
        return await asyncio.wait_for(receive(), timeout)

    async def configure(self, ws, epoch):
        await ws.send_json({'type': 'configure', 'direction': 'outgoing', 'epoch': epoch,
                           'enabled': True, 'source_lang': 'ru', 'target_lang': 'en'})
        return await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['epoch'] == epoch)

    async def grant(self, ws, epoch, *, boundary=0):
        await ws.send_json({'type': 'voice_grant', 'version': 1, 'direction': 'outgoing',
            'epoch': epoch, 'speaker_id': 'operator', 'grant_id': 'nonce-' + str(epoch),
            'source_start_frame': boundary, 'sample_rate': 48000, 'channels': 2})
        return await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['epoch'] == epoch)

    async def feed(self, ws, epoch, count, *, start=0, boundary=0):
        for index in range(start, start + count):
            sample = 1000 if index * 960 >= boundary else -1000
            frame = PCMFrame(struct.pack('<hh', sample, sample + 1) * 960, 48000, 2, index,
                             100. + index * .02, index * 960)
            await ws.send_bytes(encode_packet(AudioPacket('outgoing', epoch, frame)))

    async def flush(self, ws, epoch):
        await ws.send_json({'type': 'flush', 'direction': 'outgoing', 'epoch': epoch})

    async def enroll(self, ws, epoch=1):
        await self.configure(ws, epoch)
        self.assertEqual((await self.grant(ws, epoch))['state'], 'enrolling')
        await self.feed(ws, epoch, 60)
        await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['state'] == 'ready')

    async def test_no_grant_never_retains_enrollment_or_runs_asr(self):
        ws, ready = await self.connect()
        caps = ready['capabilities']['voice_identity']
        self.assertTrue(caps['identity_required'])
        self.assertEqual(caps['version'], 1)
        self.assertFalse(caps['identity_quality_validated'])
        await self.configure(ws, 1)
        await self.feed(ws, 1, 25)
        await self.flush(ws, 1)
        await self.configure(ws, 2)  # ordered receive barrier
        self.assertEqual(self.pipeline.analysis, [])
        self.assertEqual(self.pipeline.prepared, [])
        self.assertEqual(self.pipeline.references, [])
        self.assertEqual(self.audio, [])
        public = json.dumps(ready)
        self.assertNotIn(str(self.root), public)
        self.assertNotIn('evidence_sha256', public)

    async def test_stereo_boundary_and_ready_profile_reach_native_adapter(self):
        ws, _ = await self.connect()
        await self.configure(ws, 1)
        await self.grant(ws, 1, boundary=4800)
        await self.feed(ws, 1, 65, boundary=4800)
        await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['state'] == 'ready')
        await self.feed(ws, 1, 10, start=65, boundary=4800)
        await self.flush(ws, 1)
        await self.until(ws, lambda x: x.get('type') == 'segment_end')
        self.assertTrue(self.pipeline.references)
        self.assertEqual(self.pipeline.references[0], (48000, 2, (1000, 1001)))
        self.assertTrue(all(x.source_start_frame >= 4800 for x in self.pipeline.analysis))
        self.assertTrue(all(x.source_start_frame >= 4800 for x in self.pipeline.prepared))
        self.assertTrue(self.audio)
        self.assertTrue(all(x.frame.sample_rate == 24000 for x in self.audio))
        self.assertIsNone(self.events[-1]['onset_to_playback_ms'])

    async def test_old_epoch_revoke_survives_reconfigure_and_reconnect(self):
        ws, _ = await self.connect()
        await self.enroll(ws)
        await self.configure(ws, 2)
        revoke = {'type': 'voice_revoke', 'version': 1, 'direction': 'outgoing',
                  'epoch': 1, 'speaker_id': 'operator'}
        for _ in range(2):
            await ws.send_json(revoke)
            ack = await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['state'] == 'revoked')
            self.assertEqual(ack['epoch'], 1)
        self.assertTrue((self.root / 'revocations.json').is_file())
        await ws.close()
        ws, _ = await self.connect()
        await self.configure(ws, 3)
        denied = await self.grant(ws, 3)
        self.assertEqual(denied['state'], 'awaiting_consent')
        self.assertEqual(denied['reason'], 'permission_not_authorized')

    async def test_withdrawal_fences_native_result_without_releasing_live_slot(self):
        self.pipeline.release.clear()
        ws, _ = await self.connect()
        await self.enroll(ws)
        await self.feed(ws, 1, 10, start=60)
        await self.flush(ws, 1)
        self.assertTrue(await asyncio.to_thread(self.pipeline.entered.wait, 2))
        await ws.send_json({'type': 'voice_revoke', 'version': 1, 'direction': 'outgoing',
                           'epoch': 1, 'speaker_id': 'operator'})
        await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['state'] == 'revoked')
        self.assertTrue(self.worker.tts_slot.lock.locked())
        self.assertFalse(any(path.exists() for path in self.pipeline.paths))
        self.pipeline.release.set()
        await asyncio.sleep(.1)
        await self.configure(ws, 2)
        self.assertEqual(self.audio, [])

    async def test_external_durable_revocation_is_observed_by_live_session(self):
        ws, _ = await self.connect()
        await self.enroll(ws)
        other_process_policy = OperatorVoicePermissions(self.policy_path)
        await asyncio.to_thread(other_process_policy.revoke, 'operator', 'outgoing')
        event = await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['state'] == 'revoked', timeout=1.)
        self.assertEqual(event['reason'], 'operator_permission_withdrawn')

    async def test_authority_io_fault_expires_profile_without_advancing_client_epoch(self):
        ws, _ = await self.connect()
        await self.enroll(ws)
        with mock.patch.object(self.policy, 'check', return_value='unavailable'):
            event = await self.until(ws, lambda x: x.get('type') == 'voice_status' and x['state'] == 'expired', timeout=1.)
        self.assertEqual(event['reason'], 'permission_authority_unavailable')
        self.assertEqual(event['epoch'], 1)
        await self.configure(ws, 2)
        self.assertEqual((await self.grant(ws, 2))['state'], 'enrolling')

    async def test_app_shutdown_closes_actual_ws_before_blocked_native_job_finishes(self):
        self.pipeline.release.clear()
        ws, _ = await self.connect()
        await self.enroll(ws)
        await self.feed(ws, 1, 10, start=60)
        await self.flush(ws, 1)
        self.assertTrue(await asyncio.to_thread(self.pipeline.entered.wait, 2))
        began = time.monotonic()
        shutdown = asyncio.create_task(self.app.shutdown())
        while True:
            message = await ws.receive(timeout=1.)
            if message.type in (WSMsgType.CLOSE, WSMsgType.CLOSED):
                break
        self.assertLess(time.monotonic() - began, 1.)
        self.assertEqual(ws.close_code, 1012)
        self.assertTrue(self.worker.tts_slot.lock.locked())
        self.assertFalse(any(path.exists() for path in self.pipeline.paths))
        await asyncio.wait_for(shutdown, 2.)
        self.pipeline.release.set()

    async def test_non_profile_backend_cannot_silently_supply_default_voice(self):
        self.pipeline.targets = []
        ws, ready = await self.connect()
        self.assertFalse(ready['capabilities']['voice_identity']['enabled'])
        self.assertEqual((await self.configure(ws, 1))['state'], 'backend_unavailable')
        self.assertEqual((await self.grant(ws, 1))['state'], 'backend_unavailable')
        await self.feed(ws, 1, 60)
        await self.configure(ws, 2)
        self.assertEqual(self.pipeline.references, [])
        self.assertEqual(self.pipeline.analysis, [])


if __name__ == '__main__':
    unittest.main()
