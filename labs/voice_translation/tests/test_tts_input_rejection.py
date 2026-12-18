"""Synthetic HTTP/profile/error boundaries only; no model or device acceptance."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest import mock

from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart, RemoteTTS
from labs.voice_translation.tts_errors import (
    HOLOS_INPUT_REJECTIONS, TTSFrontendRejected, remote_frontend_rejection,
)
from labs.voice_translation.tts_worker import create_app
from labs.voice_translation.voice_profiles import (
    ConsentRequired, VoiceBinding, VoiceProfileStore, guard_profile_output,
    synthesis_reference,
)
from labs.voice_translation.worker import Direction, InputJob, PreparedJob, Worker
from labs.voice_translation.tests.test_worker_concurrency import Socket, frame
from labs.voice_translation.tests.test_worker_voice import permission_fixture


TOKEN = 'synthetic-tts-input-rejection-not-a-secret-0000'
REJECTED = 'HolosMixedOrUnsupportedSymbols'
NativeFixtureRejection = type(REJECTED, (ValueError,), {})


class RejectionClassificationTests(unittest.TestCase):
    def test_only_exact_allowlisted_terminal_pre_audio_error_is_typed(self):
        for error_type in HOLOS_INPUT_REJECTIONS:
            with self.subTest(error_type=error_type):
                result = remote_frontend_rejection(
                    {'type': 'error', 'error_type': error_type, 'recycle_required': False},
                    audio_seen=False, recycle_required=False)
                self.assertIs(type(result), TTSFrontendRejected)
                self.assertEqual(result.error_type, error_type)
                self.assertEqual(str(result), error_type)
        base = {'type': 'error', 'error_type': REJECTED, 'recycle_required': False}
        invalid = [dict(base, type='done'), dict(base, type='unknown'),
                   dict(base, error_type='HolosFrontendRejected'),
                   dict(base, error_type='ConsentRequired'),
                   dict(base, error_type='RuntimeError'), dict(base, error_type=None),
                   {key: value for key, value in base.items() if key != 'recycle_required'}]
        invalid += [dict(base, recycle_required=value) for value in (True, 0, None, 'false')]
        for event in invalid:
            with self.subTest(event=event):
                self.assertIsNone(remote_frontend_rejection(event, audio_seen=False, recycle_required=False))
        self.assertIsNone(remote_frontend_rejection(base, audio_seen=True, recycle_required=False))
        self.assertIsNone(remote_frontend_rejection(base, audio_seen=False, recycle_required=True))
        with self.assertRaises(ValueError):
            TTSFrontendRejected('RuntimeError')


class RefusingVoice:
    """The real HTTP service wraps this deterministic, consent-gated fixture."""
    languages = frozenset(('uk',))
    streaming = 'synthetic_fixture_only'
    prosody_controls = ()
    runtime_voice_profiles = True
    require_runtime_profile = True

    def __init__(self):
        self._profile_poisoned = False
        self.calls = []

    def synthesize(self, text, language, prosody, *, voice_profile=None, voice_binding=None):
        with synthesis_reference(voice_profile, voice_binding, required=True):
            guard_profile_output(voice_profile, voice_binding)
            self.calls.append(text)
            if text == 'permission':
                raise ConsentRequired('synthetic permission failure')
            if text == 'native':
                raise ValueError('synthetic native failure')
            if text == 'partial':
                yield AudioPart(b'\x11\x00' * 480, 24000)
            if text == 'poison':
                self._profile_poisoned = True
            if text in ('reject', 'partial', 'poison'):
                raise NativeFixtureRejection('synthetic unsupported text')
            yield AudioPart(b'\x22\x00' * 480, 24000)


class BridgePipeline:
    def __init__(self, remote, policy):
        self.remote, self.voice_policy = remote, policy

    def synthesize(self, prepared, **kwargs):
        return self.remote.synthesize(prepared['translated_text'], 'uk', prepared['prosody'], **kwargs)

    def voice_recycle_required(self, language=None):
        return self.remote.recycle_required


class InputRefusalHTTPTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.policy, _, _ = permission_fixture(self.root)
        self.store = VoiceProfileStore('synthetic-input-refusal', verify_consent=self.policy.verify,
            reference_root=self.root / 'refs', target_seconds=1., min_voiced_seconds=1., max_seconds=2.)
        self.binding = VoiceBinding('synthetic-input-refusal', 'operator', 'outgoing', 1)
        self.store.reset('outgoing', 1)
        self.store.grant(self.policy.make_grant(self.binding, 'synthetic-grant', 0, 16000, 1))
        for index in range(50):
            self.store.append(self.binding,
                PCMFrame(b'\x10\x00' * 320, 16000, 1, index, index*.02, index*320),
                speech=True, isolated_speaker=True)
        self.voice = RefusingVoice()
        self.server = TestServer(create_app({'uk': self.voice}, TOKEN, voice_policy=self.policy))
        await self.server.start_server()
        with mock.patch.dict(os.environ, {'EMERGMESH_TTS_TOKEN': TOKEN}):
            self.remote = await asyncio.to_thread(RemoteTTS,
                {'url': str(self.server.make_url('/')).rstrip('/'), 'require_runtime_profile': True})
        self.worker = Worker(BridgePipeline(self.remote, self.policy), TOKEN)
        self.state = Direction(epoch=1, enabled=True, target_lang='uk',
            voice_store=self.store, voice_binding=self.binding, voice_state='ready')
        self.socket = Socket()
        self.consumer = asyncio.create_task(self.worker.consume_prepared(self.socket, 'outgoing', self.state))

    async def asyncTearDown(self):
        self.state.invalidate()
        self.consumer.cancel()
        await asyncio.gather(self.consumer, return_exceptions=True)
        self.store.close()
        await self.server.close()
        self.temp.cleanup()

    async def enqueue(self, text, start=0):
        source = frame(start)
        job = InputJob(1, self.state.cancelled, 'ru', 'uk', time.monotonic(), source,
                       voice_binding=self.binding)
        value = {'source_text': 'SYNTHETIC', 'translated_text': text,
                 'source_lang': 'ru', 'target_lang': 'uk', 'prosody': {}}
        self.state.prepared_queue.put_nowait(PreparedJob(job, source, value))
        await asyncio.wait_for(self.state.prepared_queue.join(), 3)

    async def test_real_http_refusal_preserves_profile_epoch_and_next_segment(self):
        captured_cancel = self.state.cancelled
        await self.enqueue('reject', 9600)
        drops = [event for event in self.socket.events if event['type'] == 'dropped']
        self.assertEqual(drops, [{'type': 'dropped', 'direction': 'outgoing', 'epoch': 1,
            'source_start_frame': 9600, 'code': 'tts_frontend_rejected', 'error_type': REJECTED}])
        self.assertFalse(any(event['type'] in ('error', 'segment_end') for event in self.socket.events))
        self.assertEqual(self.socket.packets, [])
        self.assertIs(self.state.cancelled, captured_cancel)
        self.assertFalse(captured_cancel.is_set())
        self.assertEqual((self.state.epoch, self.state.voice_state, self.state.voice_binding),
                         (1, 'ready', self.binding))
        self.assertTrue(self.store.status(self.binding).ready)
        self.assertFalse(self.remote.recycle_required)

        await self.enqueue('valid', 19200)
        self.assertEqual(self.voice.calls, ['reject', 'valid'])
        self.assertEqual(len(self.socket.packets), 1)
        packet = self.socket.packets[0]
        self.assertEqual((packet.direction, packet.epoch, packet.frame.source_start_frame),
                         ('outgoing', 1, 19200))
        self.assertTrue(any(event['type'] == 'segment_end' and event['source_start_frame'] == 19200
                            for event in self.socket.events))
        self.assertTrue(self.store.status(self.binding).ready)

    async def test_real_http_partial_permission_and_native_errors_are_fatal_events(self):
        for index, text in enumerate(('partial', 'permission', 'native')):
            with self.subTest(text=text):
                first = len(self.socket.events)
                await self.enqueue(text, index * 9600)
                events = self.socket.events[first:]
                self.assertTrue(any(event['type'] == 'error' and event['code'] == 'inference_failed'
                                    for event in events), events)
                self.assertFalse(any(event['type'] == 'dropped' for event in events))
                self.assertFalse(any(event['type'] == 'segment_end' for event in events))
        self.assertEqual(len(self.socket.packets), 1)  # partial prefix, never relabelled as zero audio

    async def test_remote_poison_cannot_be_cleared_by_later_safe_named_error(self):
        with self.store.acquire(self.binding) as lease:
            for text in ('poison', 'reject'):
                if text == 'reject':
                    self.voice._profile_poisoned = False  # a false later report cannot reset the bridge
                with self.assertRaises(RuntimeError) as caught:
                    await asyncio.to_thread(lambda: list(self.remote.synthesize(text, 'uk', {},
                        voice_profile=lease, voice_binding=self.binding)))
                self.assertNotIsInstance(caught.exception, TTSFrontendRejected)
                self.assertTrue(self.remote.recycle_required)


class RefusalCleanupIterator:
    def __init__(self, *, tiny_prefix=False, cleanup_failure=False):
        self.tiny_prefix, self.cleanup_failure = tiny_prefix, cleanup_failure
        self.close_entered, self.release = threading.Event(), threading.Event()
        self.release.set()
        self.closed = False

    def __iter__(self):
        return self

    def __next__(self):
        if self.tiny_prefix:
            self.tiny_prefix = False
            return AudioPart(b'\x11\x00', 24000)  # pending below the wire aggregation minimum
        raise TTSFrontendRejected(REJECTED)

    def close(self):
        self.close_entered.set()
        if not self.release.wait(3):
            raise RuntimeError('bounded synthetic cleanup timeout')
        self.closed = True
        if self.cleanup_failure:
            if isinstance(self.cleanup_failure, Exception):
                raise self.cleanup_failure
            raise RuntimeError('synthetic native cleanup failure')


class RefusalCleanupPipeline:
    def __init__(self, iterator):
        self.iterator = iterator

    def synthesize(self, prepared):
        return self.iterator


class InputRefusalNativeBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def run_consumer(self, iterator):
        worker = Worker(RefusalCleanupPipeline(iterator), TOKEN)
        state, socket = Direction(epoch=1, enabled=True), Socket()
        source = frame()
        job = InputJob(1, state.cancelled, 'ru', 'uk', time.monotonic(), source)
        state.prepared_queue.put_nowait(PreparedJob(job, source,
            {'source_text': 'SYNTHETIC', 'translated_text': 'SYNTHETIC', 'prosody': {}}))
        task = asyncio.create_task(worker.consume_prepared(socket, 'outgoing', state))
        return worker, state, socket, task

    async def test_tiny_native_prefix_is_fatal_even_before_first_wire_audio(self):
        iterator = RefusalCleanupIterator(tiny_prefix=True)
        _, state, socket, task = await self.run_consumer(iterator)
        try:
            await asyncio.wait_for(state.prepared_queue.join(), 1)
            self.assertEqual(socket.packets, [])
            self.assertTrue(iterator.closed)
            self.assertTrue(any(event['type'] == 'error' for event in socket.events))
            self.assertFalse(any(event['type'] == 'dropped' for event in socket.events))
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_native_cleanup_failure_overrides_typed_refusal(self):
        for failure in (True, TTSFrontendRejected(REJECTED)):
            with self.subTest(cleanup_exception=type(failure).__name__):
                iterator = RefusalCleanupIterator(cleanup_failure=failure)
                _, state, socket, task = await self.run_consumer(iterator)
                try:
                    await asyncio.wait_for(state.prepared_queue.join(), 1)
                    self.assertTrue(any(event['type'] == 'error' for event in socket.events))
                    self.assertFalse(any(event['type'] == 'dropped' for event in socket.events))
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    async def test_repeated_cancel_during_cleanup_holds_slot_and_never_soft_drops(self):
        iterator = RefusalCleanupIterator()
        iterator.release.clear()
        worker, state, socket, task = await self.run_consumer(iterator)
        contender = None
        try:
            self.assertTrue(await asyncio.to_thread(iterator.close_entered.wait, 1))
            state.invalidate()
            task.cancel()
            contender = asyncio.create_task(worker.tts_slot.call(lambda: 'after native cleanup'))
            await asyncio.sleep(.025)
            task.cancel()
            await asyncio.sleep(.025)
            self.assertFalse(task.done())
            self.assertFalse(contender.done())
            self.assertTrue(worker.tts_slot.lock.locked())
            iterator.release.set()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
            self.assertEqual(await asyncio.wait_for(contender, 1), 'after native cleanup')
            self.assertTrue(iterator.closed)
            self.assertFalse(any(event['type'] in ('error', 'dropped', 'segment_end') for event in socket.events))
        finally:
            iterator.release.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            if contender is not None:
                await asyncio.gather(contender, return_exceptions=True)


if __name__ == '__main__':
    unittest.main()
