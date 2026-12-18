"""Bounded queued-source scheduling, using synthetic PCM and blocked call doubles.

No device, native model, speech quality or achieved latency is tested here.
"""
import asyncio
from dataclasses import replace
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.worker import Direction, InputJob, InputQueue, Worker


TOKEN = 'coalescing-fixture-token-not-a-secret-0000'
RATE = 48000
HOP = 28800


def frame(start=0, *, count=HOP, sequence=0, value=1, channels=1):
    pcm = value.to_bytes(2, 'little', signed=True) * count * channels
    return PCMFrame(pcm, RATE, channels, sequence, 100 + start / RATE,
                    start, 100 + start / RATE + .02)


def job(source=None, *, context=None, cancelled=None, queued_at=100., final=False):
    return InputJob(1, cancelled if cancelled is not None else threading.Event(),
                    'ru', 'en', queued_at, source,
                    context if context is not None else object(), final,
                    ('synthetic-session', 'speaker', 'incoming', 1))


class Socket:
    closed = False

    def __init__(self):
        self.events = []

    async def send_json(self, event):
        self.events.append(event)


class Pipeline:
    """Record real worker admissions; optionally block only the first call."""
    def __init__(self, *, block_first=False, emit=False):
        self.calls = []
        self.entered = threading.Event()
        self.release = threading.Event()
        if not block_first:
            self.release.set()
        self.emit = emit

    def prepare(self, source, source_lang, target_lang, context, final=False):
        self.calls.append((source, source_lang, target_lang, context, final))
        if len(self.calls) == 1:
            self.entered.set()
            if not self.release.wait(2):
                raise RuntimeError('synthetic admission gate timed out')
        if source is None or not self.emit:
            return None
        return {'source_text': 'synthetic', 'translated_text': 'synthetic',
                '_source_frame': source, 'asr_stream': {'policy': 'synthetic'}}


class InputQueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_byte_exact_merge_preserves_earliest_deadline_and_source_identity(self):
        first = job(frame(channels=2), queued_at=100.)
        second = replace(first, frame=frame(HOP, sequence=1, value=2, channels=2),
                         queued_at=101.)
        queue = InputQueue(2)
        queue.put_nowait(first)
        queue.put_nowait(second)
        merged, count = queue.coalesce_available(queue.get_nowait(), 1.2)
        self.assertEqual(count, 2)
        self.assertEqual(queue.maxsize, 2)
        self.assertEqual(queue.qsize(), 0)
        self.assertEqual(merged.frame.pcm, first.frame.pcm + second.frame.pcm)
        self.assertEqual(merged.frame.frames, 2 * HOP)
        self.assertEqual(merged.frame.source_frame_count, 2 * HOP)
        self.assertEqual(merged.frame.source_start_frame, 0)
        self.assertEqual(merged.frame.capture_monotonic, first.frame.capture_monotonic)
        self.assertEqual(merged.frame.onset_monotonic, first.frame.onset_monotonic)
        self.assertEqual(merged.frame.sequence, second.frame.sequence)
        self.assertEqual(merged.queued_at, 100.)
        self.assertIs(merged.asr_context, first.asr_context)
        self.assertIs(merged.cancelled, first.cancelled)
        self.assertEqual(merged.voice_binding, first.voice_binding)
        for _ in range(count):
            queue.task_done()
        await asyncio.wait_for(queue.join(), .2)

    async def test_incompatible_head_never_leaves_pending_queue_or_adds_a_hidden_slot(self):
        first = job(frame())
        second = replace(first, frame=frame(HOP, sequence=1))
        stopped = threading.Event()
        stopped.set()
        alternatives = {
            'epoch': replace(second, epoch=2),
            'cancellation identity': replace(second, cancelled=threading.Event()),
            'cancelled': replace(second, cancelled=stopped),
            'context': replace(second, asr_context=object()),
            'voice binding': replace(second, voice_binding=('other-speaker',)),
            'source language': replace(second, source_lang='uk'),
            'target language': replace(second, target_lang='uk'),
            'format': replace(second, frame=frame(HOP, sequence=1, channels=2)),
            'source gap': replace(second, frame=frame(HOP + 960, sequence=1)),
            'overlap': replace(second, frame=frame(HOP - 960, sequence=1)),
            'capture clock': replace(second, frame=replace(second.frame, capture_monotonic=100.61,
                                                          speech_onset_monotonic=100.63)),
            'replay sequence': replace(second, frame=replace(second.frame, sequence=0)),
            'resampled metadata': replace(second, frame=replace(second.frame, source_sample_rate=24000)),
            'different source count': replace(second, frame=replace(second.frame, source_frame_count=HOP - 1)),
            'duration bound': replace(second, frame=frame(HOP, count=HOP + 960, sequence=1)),
        }
        for reason, incompatible in alternatives.items():
            with self.subTest(reason=reason):
                queue = InputQueue(2)
                queue.put_nowait(first)
                queue.put_nowait(incompatible)
                merged, count = queue.coalesce_available(queue.get_nowait(), 1.2)
                self.assertIs(merged, first)
                self.assertEqual(count, 1)
                self.assertEqual(queue.qsize(), 1)
                # Only one freed slot exists. The incompatible job was not
                # dequeued into an external "pending" variable.
                queue.put_nowait(second)
                with self.assertRaises(asyncio.QueueFull):
                    queue.put_nowait(second)
                self.assertIs(queue.get_nowait(), incompatible)
                queue.get_nowait()
                for _ in range(3):
                    queue.task_done()
                await asyncio.wait_for(queue.join(), .2)

    async def test_final_marker_attaches_without_crossing_final_or_stateless_boundaries(self):
        first = job(frame())
        following = replace(first, frame=frame(HOP, sequence=1), final=True)
        for second in (following, replace(first, frame=None, final=True)):
            with self.subTest(marker=second.frame is None):
                queue = InputQueue(2)
                queue.put_nowait(first)
                queue.put_nowait(second)
                merged, count = queue.coalesce_available(queue.get_nowait(), 1.2)
                self.assertTrue(merged.final)
                self.assertEqual(count, 2)
                self.assertIsNone(InputQueue._merge(merged, following, 1.2))
                for _ in range(count):
                    queue.task_done()
                await asyncio.wait_for(queue.join(), .2)
        self.assertIsNone(InputQueue._merge(replace(first, asr_context=None), following, 1.2))
        self.assertIsNone(InputQueue._merge(replace(first, final=True), following, 1.2))
        oversized = replace(first, frame=frame(count=76800))  # Existing 1.6 s hop remains separate.
        self.assertIsNone(InputQueue._merge(oversized, replace(first, frame=None, final=True), 1.2))

    async def test_no_wait_and_no_three_job_batch_even_with_external_first_job(self):
        first = job(frame(count=19200))
        queue = InputQueue(2)
        # A first job supplied outside the normal dequeue path cannot consume
        # a third job even when three 400 ms pieces would fit the PCM bound.
        second = replace(first, frame=frame(19200, count=19200, sequence=1))
        third = replace(first, frame=frame(38400, count=19200, sequence=2))
        queue.put_nowait(second)
        queue.put_nowait(third)
        merged, count = queue.coalesce_available(first, 1.2)
        self.assertEqual(count, 2)
        self.assertEqual(merged.frame.frames, 38400)
        self.assertIs(queue.get_nowait(), third)
        queue.task_done()
        queue.task_done()
        await asyncio.wait_for(queue.join(), .2)
        unchanged, count = queue.coalesce_available(first, 1.2)
        self.assertIs(unchanged, first)
        self.assertEqual(count, 1)


class WorkerCoalescingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tasks = []
        self.states = []
        self.pipelines = []

    async def asyncTearDown(self):
        for pipeline in self.pipelines:
            pipeline.release.set()
        for state in self.states:
            state.invalidate()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    def setup_lane(self, *, queue=None, block_first=False, emit=False):
        pipeline = Pipeline(block_first=block_first, emit=emit)
        worker = Worker(pipeline, TOKEN)
        state = Direction(epoch=1, enabled=True, source_lang='ru', target_lang='en')
        if queue is not None:
            state.queue = queue
        state.asr_context = object()
        state.voice_binding = ('synthetic-session', 'speaker', 'incoming', 1)
        socket = Socket()
        self.states.append(state)
        self.pipelines.append(pipeline)
        return worker, state, socket, pipeline

    def start_lane(self, worker, state, socket):
        task = asyncio.create_task(worker.consume(socket, 'incoming', state))
        self.tasks.append(task)
        return task

    async def wait_until(self, predicate):
        async def poll():
            while not predicate():
                await asyncio.sleep(.001)
        await asyncio.wait_for(poll(), 1)

    async def run_backlog_schedule(self, queue):
        worker, state, socket, pipeline = self.setup_lane(queue=queue, block_first=True)
        self.start_lane(worker, state, socket)
        sources = [frame(i * HOP, sequence=i, value=i+1) for i in range(3)]
        await worker.enqueue(socket, 'incoming', state, sources[0])
        self.assertTrue(await asyncio.to_thread(pipeline.entered.wait, 1))
        await worker.enqueue(socket, 'incoming', state, sources[1])
        await worker.enqueue(socket, 'incoming', state, sources[2])
        self.assertEqual(state.queue.qsize(), 2)
        self.assertEqual(len(pipeline.calls), 1)
        pipeline.release.set()
        await asyncio.wait_for(state.queue.join(), 1)
        self.assertFalse(any(x.get('type') in ('error', 'dropped') for x in socket.events))
        self.assertEqual(b''.join(call[0].pcm for call in pipeline.calls),
                         b''.join(source.pcm for source in sources))
        return [call[0].duration_s for call in pipeline.calls]

    async def test_real_consumer_drains_same_pending_source_with_two_calls_instead_of_three(self):
        # The same deterministic backlog schedule, first with the prior queue
        # behavior and then with coalescing. No faster-native-model claim.
        self.assertEqual(await self.run_backlog_schedule(asyncio.Queue(2)), [.6, .6, .6])
        self.assertEqual(await self.run_backlog_schedule(InputQueue(2)), [.6, 1.2])

    async def test_one_audio_update_and_final_drain_keep_source_metadata_and_batch_count(self):
        worker, state, socket, pipeline = self.setup_lane(emit=True)
        await worker.enqueue(socket, 'incoming', state, frame())
        await worker.enqueue(socket, 'incoming', state, frame(HOP, sequence=1), final=True)
        self.start_lane(worker, state, socket)
        await asyncio.wait_for(state.queue.join(), 1)
        self.assertEqual([(x[0] is None, x[4]) for x in pipeline.calls], [(False, False), (True, True)])
        self.assertEqual(pipeline.calls[0][0].frames, 2 * HOP)
        self.assertEqual(state.prepared_queue.qsize(), 1)
        prepared = state.prepared_queue.get_nowait()
        self.assertEqual(prepared.value['asr_stream']['input_batch_jobs'], 2)
        self.assertEqual(prepared.frame.source_start_frame, 0)
        self.assertTrue(prepared.input.final)
        self.assertIs(prepared.input.asr_context, state.asr_context)
        state.prepared_queue.task_done()

    async def test_earliest_age_is_rechecked_after_waiting_for_real_model_slot(self):
        worker, state, socket, pipeline = self.setup_lane()
        clock = [100.]
        first = job(frame(), context=state.asr_context, cancelled=state.cancelled, queued_at=98.)
        second = replace(first, frame=frame(HOP, sequence=1), queued_at=100.)
        state.queue.put_nowait(first)
        state.queue.put_nowait(second)
        await worker.asr_slot.lock.acquire()
        with mock.patch('labs.voice_translation.worker.time', SimpleNamespace(monotonic=lambda: clock[0])):
            self.start_lane(worker, state, socket)
            await self.wait_until(state.queue.empty)
            clock[0] = 101.
            worker.asr_slot.lock.release()
            await asyncio.wait_for(state.queue.join(), 1)
        self.assertEqual(pipeline.calls, [])
        self.assertEqual([(x.get('code'), x.get('source_start_frame')) for x in socket.events],
                         [('expired_before_inference', 0)])

    async def test_already_expired_job_does_not_absorb_fresh_pending_source(self):
        worker, state, socket, pipeline = self.setup_lane()
        now = time.monotonic()
        first = job(frame(), context=state.asr_context, cancelled=state.cancelled, queued_at=now-3.)
        second = replace(first, frame=frame(HOP, sequence=1), queued_at=now)
        state.queue.put_nowait(first)
        state.queue.put_nowait(second)
        self.start_lane(worker, state, socket)
        await asyncio.wait_for(state.queue.join(), 1)
        self.assertEqual([x[0].source_start_frame for x in pipeline.calls], [HOP])
        self.assertEqual([x.get('code') for x in socket.events], ['expired_before_inference'])

    async def test_epoch_change_discards_running_batch_without_resetting_its_owned_context(self):
        worker, state, socket, pipeline = self.setup_lane(block_first=True, emit=True)
        old_context = state.asr_context
        await worker.enqueue(socket, 'incoming', state, frame())
        await worker.enqueue(socket, 'incoming', state, frame(HOP, sequence=1), final=True)
        self.start_lane(worker, state, socket)
        self.assertTrue(await asyncio.to_thread(pipeline.entered.wait, 1))
        self.assertEqual(pipeline.calls[0][0].frames, 2 * HOP)
        state.invalidate()
        state.epoch = 2
        state.asr_context = object()
        new_context = state.asr_context
        await worker.enqueue(socket, 'incoming', state, frame())
        pipeline.release.set()
        await asyncio.wait_for(state.queue.join(), 1)
        self.assertEqual([x[3] for x in pipeline.calls], [old_context, new_context])
        self.assertTrue(all(not x[4] for x in pipeline.calls))  # Old final flush never ran.
        self.assertEqual(state.prepared_queue.qsize(), 1)
        prepared = state.prepared_queue.get_nowait()
        self.assertEqual(prepared.input.epoch, 2)
        self.assertIs(prepared.input.asr_context, new_context)
        state.prepared_queue.task_done()
        self.assertEqual(socket.events, [])

    async def test_cancelling_consumer_does_not_release_inflight_batch_or_leak_task_accounting(self):
        worker, state, socket, pipeline = self.setup_lane(block_first=True, emit=True)
        await worker.enqueue(socket, 'incoming', state, frame())
        await worker.enqueue(socket, 'incoming', state, frame(HOP, sequence=1))
        task = self.start_lane(worker, state, socket)
        self.assertTrue(await asyncio.to_thread(pipeline.entered.wait, 1))
        task.cancel()
        await asyncio.sleep(.01)
        task.cancel()
        await asyncio.sleep(.01)
        self.assertTrue(worker.asr_slot.lock.locked())
        self.assertFalse(task.done())
        self.assertEqual(state.queue._unfinished_tasks, 2)
        pipeline.release.set()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        await asyncio.wait_for(state.queue.join(), .2)
        self.assertFalse(worker.asr_slot.lock.locked())
        self.assertEqual(state.prepared_queue.qsize(), 0)


if __name__ == '__main__':
    unittest.main()
