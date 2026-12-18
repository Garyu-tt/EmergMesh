"""Independent cancellation/deadline regressions; no models or hardware used."""
import asyncio
import os
import threading
import unittest
from unittest.mock import patch

from aiohttp import ClientSession
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart, RemoteTTS
from labs.voice_translation.tts_worker import create_app as create_tts_app
from labs.voice_translation.worker import Direction, ModelSlot, Worker


class _Ws:
    closed = False

    async def send_json(self, value):
        pass


class _Pipeline:
    def __init__(self):
        self.calls = []

    def prepare(self, frame, source, target):
        self.calls.append(frame.source_start_frame)
        return None


class WorkerFaultReview(unittest.IsolatedAsyncioTestCase):
    async def _waiting_segment(self, *, cancel):
        pipeline = _Pipeline()
        worker = Worker(pipeline, 'review-fixture-not-a-secret-0000000000', queue_deadline=.03)
        state = Direction(epoch=1, enabled=True)
        frame = PCMFrame(b'\x00\x10' * 960, 48000, 1, 0, 100.)
        await worker.asr_slot.lock.acquire()
        waiting = asyncio.Event()
        original_call = worker.asr_slot.call

        async def observed_call(*args, **kwargs):
            waiting.set()
            return await original_call(*args, **kwargs)

        worker.asr_slot.call = observed_call
        await worker.enqueue(_Ws(), 'incoming', state, frame)
        consumer = asyncio.create_task(worker.consume(_Ws(), 'incoming', state))
        try:
            await asyncio.wait_for(waiting.wait(), 1)
            if cancel:
                state.invalidate()
                state.epoch = 2
                state.enabled = False
            else:
                await asyncio.sleep(.06)  # Deadline elapses while another job owns the slot.
            worker.asr_slot.lock.release()
            await asyncio.wait_for(state.queue.join(), 1)
            return pipeline.calls
        finally:
            if worker.asr_slot.lock.locked():
                worker.asr_slot.lock.release()
            consumer.cancel()
            await asyncio.gather(consumer, return_exceptions=True)

    async def test_cancelled_work_waiting_for_model_does_not_start(self):
        self.assertEqual(await self._waiting_segment(cancel=True), [])

    async def test_expired_work_waiting_for_model_does_not_start(self):
        self.assertEqual(await self._waiting_segment(cancel=False), [])

    async def test_repeated_waiter_cancellation_keeps_real_model_exclusive(self):
        slot = ModelSlot()
        entered = threading.Event()
        release = threading.Event()
        second_started = threading.Event()

        def first():
            entered.set()
            release.wait(2)

        task = asyncio.create_task(slot.call(first))
        second = None
        try:
            self.assertTrue(await asyncio.to_thread(entered.wait, 1))
            task.cancel()
            await asyncio.sleep(.03)
            task.cancel()
            second = asyncio.create_task(slot.call(second_started.set))
            await asyncio.sleep(.05)
            self.assertFalse(second_started.is_set(), 'second model job overlapped the real cancelled thread')
        finally:
            release.set()
            await asyncio.gather(task, *([second] if second else []), return_exceptions=True)


class _Voice:
    streaming = 'synthetic_fixture'
    prosody_controls = ()

    def synthesize(self, text, language, prosody):
        yield AudioPart(b'\x11\x00' * 480, 24000)
        yield AudioPart(b'\x22\x00' * 480, 24000)


class TTSFaultReview(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.token = 'review-local-fixture-token-0000000000'
        self.server = TestServer(create_tts_app({'en': _Voice()}, self.token))
        await self.server.start_server()

    async def asyncTearDown(self):
        await self.server.close()

    async def test_invalid_requests_are_client_errors(self):
        headers = {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'}
        async with ClientSession() as client:
            async with client.post(self.server.make_url('/v2/synthesize'),
                                   json={'text': 'test', 'language': [], 'prosody': {}},
                                   headers=headers) as response:
                self.assertEqual(response.status, 400)
            async with client.post(self.server.make_url('/v2/synthesize'),
                                   data=b'{invalid', headers=headers) as response:
                self.assertEqual(response.status, 400)

    async def test_remote_adapter_preserves_native_rate_and_pcm(self):
        with patch.dict(os.environ, {'EMERGMESH_REVIEW_TTS_TOKEN': self.token}):
            adapter = await asyncio.to_thread(RemoteTTS, {
                'url': str(self.server.make_url('/')).rstrip('/'),
                'token_env': 'EMERGMESH_REVIEW_TTS_TOKEN'})
            parts = await asyncio.to_thread(lambda: list(adapter.synthesize('fixture', 'en', {})))
        self.assertEqual([part.sample_rate for part in parts], [24000, 24000])
        self.assertEqual([part.pcm for part in parts], [b'\x11\x00' * 480, b'\x22\x00' * 480])


if __name__ == '__main__':
    unittest.main()
