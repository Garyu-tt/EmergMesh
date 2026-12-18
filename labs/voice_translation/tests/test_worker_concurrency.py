"""Pipeline overlap/fault tests with synthetic PCM; no GPU or device claims."""
import asyncio
import threading
import unittest

from aiohttp import ClientSession, WSMsgType
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart
from labs.voice_translation.protocol import AudioPacket, decode_packet, encode_packet
from labs.voice_translation.worker import Direction, Worker, create_app


TOKEN = 'concurrency-fixture-not-a-secret-00000'


def frame(start=0, sequence=0, count=9600):
    return PCMFrame(b'\x00\x10' * count, 48000, 1, sequence,
                    100 + start / 48000, start)


class Socket:
    closed = False

    def __init__(self):
        self.events = []
        self.packets = []

    async def send_json(self, value):
        self.events.append(value)

    async def send_bytes(self, value):
        self.packets.append(decode_packet(value))


class ContextPipeline:
    def __init__(self, *, deferred=False):
        self.deferred = deferred
        self.contexts = []
        self.prepared = []
        self.synthesized = []
        self.entered = threading.Event()
        self.release = threading.Event()
        self.release.set()

    def capabilities(self):
        return {'tts': {'en': {'streaming': 'synthetic_fixture'}},
                'translation_pairs': ['ru:en']}

    def new_asr_context(self, direction, epoch):
        result = {'direction': direction, 'epoch': epoch, 'pending': None}
        self.contexts.append(result)
        return result

    def prepare(self, source_frame, source, target, context, final=False):
        self.prepared.append((context, source_frame, final))
        if source_frame is not None and self.deferred:
            context['pending'] = source_frame
            return None
        if source_frame is None:
            source_frame, context['pending'] = context['pending'], None
            if source_frame is None:
                return None
        return {'source_text': 'SYNTHETIC', 'translated_text': 'SYNTHETIC',
                'prosody': {}, '_source_frame': source_frame,
                'fixture_epoch': context['epoch'], 'fixture_start': source_frame.source_start_frame}

    def synthesize(self, prepared):
        self.synthesized.append((prepared['fixture_epoch'], prepared['fixture_start']))
        self.entered.set()
        if not self.release.wait(3):
            raise RuntimeError('synthetic TTS gate timeout')
        yield AudioPart(b'\x01\x00' * 480, 24000)


class StageOverlapTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.pipeline = ContextPipeline()
        self.pipeline.release.clear()
        self.worker = Worker(self.pipeline, TOKEN)
        self.socket = Socket()
        self.state = Direction(epoch=1, enabled=True)
        self.state.asr_context = self.pipeline.new_asr_context('incoming', 1)
        self.tasks = [asyncio.create_task(consume(self.socket, 'incoming', self.state))
                      for consume in (self.worker.consume, self.worker.consume_prepared)]

    async def asyncTearDown(self):
        self.pipeline.release.set()
        self.state.invalidate()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def enqueue(self, start):
        await self.worker.enqueue(self.socket, 'incoming', self.state, frame(start))
        await asyncio.wait_for(self.state.queue.join(), 1)

    async def start_blocked_tts(self):
        await self.enqueue(0)
        self.assertTrue(await asyncio.to_thread(self.pipeline.entered.wait, 1))

    async def drain(self):
        self.pipeline.release.set()
        await asyncio.wait_for(self.state.prepared_queue.join(), 2)

    async def test_next_asr_runs_while_previous_tts_is_blocked_and_order_is_preserved(self):
        await self.start_blocked_tts()
        await self.enqueue(9600)
        self.assertEqual([x[1].source_start_frame for x in self.pipeline.prepared], [0, 9600])
        self.assertEqual(self.pipeline.synthesized, [(1, 0)])
        self.assertEqual(self.state.prepared_queue.qsize(), 1)
        await self.drain()
        self.assertEqual(self.pipeline.synthesized, [(1, 0), (1, 9600)])
        starts = [x['source_start_frame'] for x in self.socket.events if x['type'] == 'segment']
        self.assertEqual(starts, [0, 9600])
        self.assertEqual([x.frame.sequence for x in self.socket.packets], [0, 1])
        self.assertTrue(all(x.frame.sample_rate == 24000 for x in self.socket.packets))
        self.assertTrue(all('_source_frame' not in x for x in self.socket.events))

    async def test_epoch_change_discards_old_prepared_results_without_mutating_live_context(self):
        await self.start_blocked_tts()
        await self.enqueue(9600)
        await self.enqueue(19200)
        old_context = self.state.asr_context
        old_context['pending'] = frame(28800)
        self.state.invalidate()
        self.state.epoch = 2
        self.state.asr_context = self.pipeline.new_asr_context('incoming', 2)
        self.assertIsNot(self.state.asr_context, old_context)
        self.assertEqual(old_context['pending'].source_start_frame, 28800)
        self.assertEqual(self.state.prepared_queue.qsize(), 0)
        await self.enqueue(0)
        await self.drain()
        self.assertEqual(self.pipeline.synthesized, [(1, 0), (2, 0)])
        self.assertTrue(self.socket.packets)
        self.assertTrue(all(x.epoch == 2 for x in self.socket.packets))

    async def test_prepared_backlog_is_bounded_and_overflow_is_reported(self):
        await self.start_blocked_tts()
        for start in (9600, 19200, 28800, 38400):
            await self.enqueue(start)
        self.assertEqual(self.state.prepared_queue.maxsize, 2)
        self.assertEqual(self.state.prepared_queue.qsize(), 2)
        drops = [x for x in self.socket.events if x['type'] == 'dropped']
        self.assertEqual([(x['code'], x['source_start_frame']) for x in drops],
                         [('prepared_queue_full', 28800), ('prepared_queue_full', 38400)])
        await self.drain()
        self.assertEqual(self.pipeline.synthesized, [(1, 0), (1, 9600), (1, 19200)])

    async def test_prepared_result_expired_behind_tts_is_not_synthesized(self):
        self.worker.prepared_deadline = .035
        await self.start_blocked_tts()
        await self.enqueue(9600)
        await asyncio.sleep(.055)
        await self.drain()
        self.assertEqual(self.pipeline.synthesized, [(1, 0)])
        drops = [x for x in self.socket.events if x['type'] == 'dropped']
        self.assertEqual([(x['code'], x['source_start_frame']) for x in drops],
                         [('expired_before_synthesis', 9600)])

    async def test_tts_waiting_for_other_direction_rechecks_deadline_inside_slot(self):
        self.worker.prepared_deadline = .035
        await self.worker.tts_slot.lock.acquire()
        try:
            await self.enqueue(0)
            await asyncio.sleep(.055)
        finally:
            self.worker.tts_slot.lock.release()
        await self.drain()
        self.assertEqual(self.pipeline.synthesized, [])
        drops = [x for x in self.socket.events if x['type'] == 'dropped']
        self.assertEqual([(x['code'], x['source_start_frame']) for x in drops],
                         [('expired_before_synthesis', 0)])
        self.assertEqual(self.socket.packets, [])
        self.assertFalse(any(x['type'] == 'segment_end' for x in self.socket.events))


class ContextWireTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.pipeline = ContextPipeline(deferred=True)
        self.server = TestServer(create_app(self.pipeline, TOKEN, segment_ms=1200))
        await self.server.start_server()
        self.client = ClientSession()

    async def asyncTearDown(self):
        await self.client.close()
        await self.server.close()

    async def connect(self):
        ws = await self.client.ws_connect(self.server.make_url('/v2/stream'),
                                          headers={'Authorization': 'Bearer ' + TOKEN})
        self.assertEqual((await ws.receive_json(timeout=1))['type'], 'ready')
        await ws.send_json(dict(type='configure', direction='incoming', epoch=1,
                                enabled=True, source_lang='ru', target_lang='en'))
        self.assertEqual((await ws.receive_json(timeout=1))['type'], 'configured')
        return ws

    async def send_frames(self, ws, count):
        for i in range(count):
            await ws.send_bytes(encode_packet(AudioPacket('incoming', 1, frame(i * 960, i, 960))))

    async def until(self, condition):
        async def wait():
            while not condition():
                await asyncio.sleep(.005)
        await asyncio.wait_for(wait(), 1)

    async def flush(self, ws):
        await ws.send_json(dict(type='flush', direction='incoming', epoch=1))

    async def collect_end(self, ws):
        events, packets = [], []
        while True:
            message = await ws.receive(timeout=2)
            if message.type == WSMsgType.TEXT:
                value = message.json()
                self.assertNotEqual(value['type'], 'error', value)
                events.append(value)
                if value['type'] == 'segment_end':
                    return events, packets
            elif message.type == WSMsgType.BINARY:
                packets.append(decode_packet(message.data))
            else:
                self.fail('unexpected closed socket')

    async def test_empty_segmenter_flush_drains_committed_original_source_span(self):
        ws = await self.connect()
        await self.send_frames(ws, 60)  # Exactly one forced 1.2 s segment.
        await self.until(lambda: len(self.pipeline.prepared) == 1)
        await self.flush(ws)
        events, packets = await self.collect_end(ws)
        segment = next(x for x in events if x['type'] == 'segment')
        self.assertEqual(segment['source_start_frame'], 0)
        self.assertEqual(segment['source_frames'], 57600)
        self.assertEqual(segment['source_rate'], 48000)
        self.assertEqual(segment['capture_monotonic'], 100)
        self.assertNotIn('_source_frame', segment)
        self.assertEqual(packets[0].source_frames, 57600)
        self.assertTrue(any(x[1] is None and x[2] for x in self.pipeline.prepared))
        await ws.close()

    async def test_reconnect_has_fresh_asr_context_and_no_pending_old_words(self):
        first = await self.connect()
        await self.send_frames(first, 60)
        await self.until(lambda: len(self.pipeline.prepared) == 1)
        old_context = self.pipeline.contexts[-1]
        self.assertIsNotNone(old_context['pending'])
        await first.close()
        second = await self.connect()
        new_context = self.pipeline.contexts[-1]
        self.assertIsNot(old_context, new_context)
        await self.flush(second)
        with self.assertRaises(asyncio.TimeoutError):
            await second.receive(timeout=.08)
        await self.send_frames(second, 10)
        await self.flush(second)
        events, packets = await self.collect_end(second)
        segment = next(x for x in events if x['type'] == 'segment')
        self.assertEqual(segment['source_frames'], 9600)
        self.assertEqual(segment['source_start_frame'], 0)
        self.assertEqual(len(packets), 1)
        self.assertTrue(all(context is new_context for context, _, _ in self.pipeline.prepared[1:]))
        await second.close()


if __name__ == '__main__':
    unittest.main()
