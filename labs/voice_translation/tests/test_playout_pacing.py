"""Real loopback WS pacing with synthetic audio; no GPU/device timing claims."""
import asyncio
import unittest

from aiohttp import ClientSession, WSMsgType
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart
from labs.voice_translation.protocol import AudioPacket, decode_packet, encode_packet
from labs.voice_translation.worker import Direction, PlayoutPacer, create_app


TOKEN = 'synthetic-playout-test-not-a-secret-0000'


class BurstPipeline:
    def __init__(self, seconds=1):
        self.seconds = seconds

    def capabilities(self):
        return {'tts': {'en': {'streaming': 'synthetic_fixture'}}, 'translation_pairs': ['ru:en']}

    def prepare(self, frame, source, target):
        return {'source_text': 'SYNTHETIC', 'translated_text': 'SYNTHETIC', 'prosody': {}}

    def synthesize(self, prepared):
        # A complete waveform becomes available at once, as with a non-streaming
        # backend. Its packets must still arrive at a bounded playout cadence.
        yield AudioPart(bytes(round(self.seconds * 24000) * 2), 24000)


class PacerTests(unittest.IsolatedAsyncioTestCase):
    async def test_no_accumulated_credit_after_undersupply_and_direction_isolation(self):
        first, other = Direction(), Direction()
        original_pacer = first.pacer
        for _ in range(5):
            self.assertTrue(await first.pacer.reserve(.02, lambda: True))
        waiting = asyncio.create_task(first.pacer.reserve(.02, lambda: True))
        self.assertTrue(await other.pacer.reserve(.02, lambda: True))
        self.assertFalse(waiting.done())
        await waiting
        await asyncio.sleep(.2)
        begin = asyncio.get_running_loop().time()
        for _ in range(10):
            await first.pacer.reserve(.02, lambda: True)
        self.assertGreaterEqual(asyncio.get_running_loop().time() - begin, .085)
        first.invalidate()
        self.assertIsNot(first.pacer, original_pacer)
        self.assertIsNone(first.pacer.queued_until)

    async def test_cancel_during_wait_revokes_reservation(self):
        pacer, live = PlayoutPacer(), [True]
        for _ in range(5):
            await pacer.reserve(.02, lambda: live[0])
        waiting = asyncio.create_task(pacer.reserve(.02, lambda: live[0]))
        await asyncio.sleep(.002)
        live[0] = False
        self.assertFalse(await asyncio.wait_for(waiting, .1))


class WorkerPacingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.pipeline = BurstPipeline()
        self.server = TestServer(create_app(self.pipeline, TOKEN))
        await self.server.start_server()
        self.client = ClientSession()
        self.ws = await self.client.ws_connect(self.server.make_url('/v2/stream'),
            headers={'Authorization': 'Bearer ' + TOKEN})
        await self.ws.receive_json(timeout=2)
        await self.configure(1)

    async def asyncTearDown(self):
        await self.ws.close()
        await self.client.close()
        await self.server.close()

    async def configure(self, epoch, enabled=True):
        await self.ws.send_json(dict(type='configure', direction='incoming', epoch=epoch,
                                    enabled=enabled, source_lang='ru', target_lang='en'))
        while True:
            message = await self.ws.receive(timeout=2)
            if message.type == WSMsgType.TEXT and message.json().get('type') == 'configured':
                return message.json()

    async def feed(self, epoch, start=0, sequence=0):
        for i in range(10):
            position = start + i * 960
            frame = PCMFrame(b'\x00\x10' * 960, 48000, 1, sequence + i, 100 + position / 48000, position)
            await self.ws.send_bytes(encode_packet(AudioPacket('incoming', epoch, frame)))
        await self.ws.send_json(dict(type='flush', direction='incoming', epoch=epoch))

    async def collect(self):
        received, end = [], None
        while end is None:
            message = await self.ws.receive(timeout=3)
            if message.type == WSMsgType.BINARY:
                received.append((asyncio.get_running_loop().time(), decode_packet(message.data)))
            elif message.type == WSMsgType.TEXT:
                value = message.json()
                self.assertNotEqual(value.get('type'), 'error', value)
                if value.get('type') == 'segment_end':
                    end = value
            else:
                self.fail('unexpected closed WebSocket')
        return received, end

    async def test_full_waveform_larger_than_client_budget_is_paced_and_complete(self):
        await self.feed(1)
        received, end = await self.collect()
        self.assertEqual(len(received), 50)
        self.assertEqual(sum(packet.frame.frames for _, packet in received), 24000)
        first = received[0][0]
        duration = 0
        for arrived, packet in received:
            duration += packet.frame.duration_s
            self.assertLessEqual(duration - (arrived - first), .125)
        self.assertGreaterEqual(received[-1][0] - first, .86)
        self.assertEqual(end['server_playout_lead_ms'], 100)
        self.assertFalse(end['tts_slot_includes_output_backpressure'])
        self.assertEqual(end['tts_elapsed_scope'], 'generation_plus_paced_wire_delivery')
        self.assertLess(end['tts_generation_elapsed_ms'], end['tts_elapsed_ms'])
        self.assertIsNone(end['onset_to_playback_ms'])

    async def test_pacing_budget_persists_across_segment_boundaries(self):
        self.pipeline.seconds = .08
        received = []
        for index in range(3):
            await self.feed(1, start=index * 9600, sequence=index * 10)
            packets, _ = await self.collect()
            received.extend(packets)
        self.assertEqual(len(received), 12)
        self.assertGreaterEqual(received[-1][0] - received[0][0], .115)

    async def test_mute_interrupts_pacing_and_new_epoch_does_not_wait_for_old_backpressure(self):
        await self.feed(1)
        while (message := await self.ws.receive(timeout=2)).type != WSMsgType.BINARY:
            pass
        begin = asyncio.get_running_loop().time()
        await self.configure(2, enabled=False)
        self.assertLess(asyncio.get_running_loop().time() - begin, .25)
        with self.assertRaises(asyncio.TimeoutError):
            await self.ws.receive(timeout=.12)
        await self.configure(3)
        await self.feed(3)
        restarted = asyncio.get_running_loop().time()
        received, _ = await self.collect()
        self.assertEqual(len(received), 50)
        self.assertLess(received[0][0] - restarted, .4)
        self.assertTrue(all(packet.epoch == 3 for _, packet in received))


if __name__ == '__main__':
    unittest.main()
