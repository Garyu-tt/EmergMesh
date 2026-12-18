"""Synthetic duplex native-generation versus paced-delivery regression tests."""
import asyncio
import threading
import time
import unittest

from aiohttp import ClientSession, WSMsgType
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart
from labs.voice_translation.protocol import AudioPacket, decode_packet, encode_packet
from labs.voice_translation.worker import Direction, Worker, create_app


TOKEN = 'tts-slot-fixture-not-a-real-secret-0000'


class Socket:
    closed = False

    def __init__(self):
        self.packets, self.events = [], []

    async def send_bytes(self, value):
        self.packets.append(decode_packet(value))

    async def send_json(self, value):
        self.events.append(value)


async def until(condition, timeout=1):
    async def poll():
        while not condition():
            await asyncio.sleep(.005)
    await asyncio.wait_for(poll(), timeout)


def source():
    return PCMFrame(bytes(1920), 48000, 1, 0, 100.)


class Unpaced:
    """Only for duration-limit tests; never used by the duplex pacing test."""
    lead_s = .100

    async def reserve(self, duration, current):
        return current()


class SlotReleaseTests(unittest.IsolatedAsyncioTestCase):
    async def test_other_direction_generates_while_first_is_still_being_played(self):
        active, peak = 0, 0
        started = {name: threading.Event() for name in ('incoming', 'outgoing')}

        class Pipeline:
            def synthesize(self, prepared):
                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                started[prepared['direction']].set()
                try:
                    # A complete 1.2 s native sentence is available at once.
                    yield AudioPart(bytes(28800 * 2), 24000)
                finally:
                    active -= 1

        worker, socket = Worker(Pipeline(), TOKEN), Socket()
        first_state, second_state = Direction(epoch=1, enabled=True), Direction(epoch=1, enabled=True)
        first = asyncio.create_task(worker.render(socket, 'incoming', first_state, 1,
                                    first_state.cancelled, source(), {'direction': 'incoming'}, time.monotonic()))
        second = None
        try:
            await until(lambda: socket.packets)
            self.assertFalse(first.done())
            second = asyncio.create_task(worker.render(socket, 'outgoing', second_state, 1,
                                         second_state.cancelled, source(), {'direction': 'outgoing'}, time.monotonic()))
            self.assertTrue(await asyncio.to_thread(started['outgoing'].wait, .35),
                            'paced delivery of incoming audio held the real TTS model slot')
            self.assertFalse(first.done(), 'fixture must exercise overlap with first playback')
            await asyncio.wait_for(asyncio.gather(first, second), 2)
            self.assertEqual(peak, 1, 'real model generation must remain exclusive')
            for name in ('incoming', 'outgoing'):
                packets = [packet for packet in socket.packets if packet.direction == name]
                self.assertEqual(len(packets), 60)
                self.assertEqual(sum(packet.frame.frames for packet in packets), 28800)
                self.assertEqual([packet.frame.sequence for packet in packets], list(range(60)))
            ends = [event for event in socket.events if event['type'] == 'segment_end']
            self.assertEqual(len(ends), 2)
            self.assertTrue(all(not event['tts_slot_includes_output_backpressure'] for event in ends))
            self.assertTrue(all(event['tts_generation_elapsed_ms'] < 300 for event in ends))
            self.assertTrue(all(event['tts_elapsed_ms'] >= 1000 for event in ends))
        finally:
            first_state.invalidate()
            second_state.invalidate()
            for task in (first, second):
                if task is not None:
                    task.cancel()
            await asyncio.gather(*(task for task in (first, second) if task is not None), return_exceptions=True)

    async def test_tiny_native_yields_are_aggregated_without_losing_final_samples(self):
        class Pipeline:
            def synthesize(self, prepared):
                for _ in range(1201):
                    yield AudioPart(b'\x11\x00', 24000)

        worker, socket, state = Worker(Pipeline(), TOKEN), Socket(), Direction(epoch=1, enabled=True)
        await worker.render(socket, 'incoming', state, 1, state.cancelled, source(), {}, time.monotonic())
        self.assertEqual([packet.frame.frames for packet in socket.packets], [480, 480, 241])
        self.assertEqual(b''.join(packet.frame.pcm for packet in socket.packets), b'\x11\x00' * 1201)

    async def test_total_native_audio_budget_rejects_many_individually_valid_chunks(self):
        produced = []

        class Pipeline:
            def synthesize(self, prepared):
                for index in range(40):
                    produced.append(index)
                    yield AudioPart(bytes(8000 * 2), 8000)

        worker, socket = Worker(Pipeline(), TOKEN), Socket()
        state = Direction(epoch=1, enabled=True, pacer=Unpaced())
        with self.assertRaises(RuntimeError):
            await worker.render(socket, 'incoming', state, 1, state.cancelled, source(), {}, time.monotonic())
        self.assertEqual(len(produced), 31)
        self.assertLessEqual(sum(packet.frame.frames for packet in socket.packets), 30 * 8000)
        self.assertFalse(any(event['type'] == 'segment_end' for event in socket.events))


class WindowTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_window_emits_at_600ms_and_reports_distinct_age_budgets(self):
        prepared = []

        class Pipeline:
            def capabilities(self):
                return {'tts': {'en': {}}, 'translation_pairs': ['ru:en']}

            def prepare(self, frame, source_lang, target_lang):
                prepared.append(frame)
                return None

        server = TestServer(create_app(Pipeline(), TOKEN))
        await server.start_server()
        try:
            async with ClientSession() as client:
                async with client.ws_connect(server.make_url('/v2/stream'),
                                              headers={'Authorization': 'Bearer ' + TOKEN}) as ws:
                    ready = await ws.receive_json(timeout=1)
                    self.assertEqual(ready['pipeline_limits']['segment_max_ms'], 600)
                    self.assertEqual(ready['pipeline_limits']['segment_target_ms'], 400)
                    self.assertEqual(ready['pipeline_limits']['asr_queue_age_budget_s'], 2.5)
                    self.assertEqual(ready['pipeline_limits']['prepared_queue_age_budget_s'], 8.)
                    await ws.send_json(dict(type='configure', direction='incoming', epoch=1, enabled=True,
                                            source_lang='ru', target_lang='en'))
                    await ws.receive_json(timeout=1)
                    for sequence in range(30):
                        frame = PCMFrame(b'\x00\x10' * 960, 48000, 1, sequence,
                                         100 + sequence * .02, sequence * 960)
                        await ws.send_bytes(encode_packet(AudioPacket('incoming', 1, frame)))
                    await until(lambda: prepared)
                    self.assertEqual(len(prepared), 1)
                    self.assertEqual(prepared[0].frames, 28800)
        finally:
            await server.close()

    async def test_invalid_budget_cannot_disable_expiration_or_exceed_window_bound(self):
        for kwargs in ({'prepared_deadline': float('nan')}, {'prepared_deadline': 31},
                       {'queue_deadline': float('inf')}, {'segment_ms': 399}, {'segment_ms': 601}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                Worker(None, TOKEN, **kwargs)


if __name__ == '__main__':
    unittest.main()
