"""Synthetic network fault tests; no neural model or device evidence."""
import asyncio
import threading
import time
import unittest

from aiohttp import ClientSession, WSMsgType
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.backends import AudioPart
from labs.voice_translation.protocol import AudioPacket, decode_packet, encode_packet
from labs.voice_translation.worker import create_app

TOKEN = 'unit-test-only-not-a-real-secret-00000'


class FixturePipeline:
    def __init__(self):
        self.gate = threading.Event()
        self.gate.set()
        self.entered = threading.Event()

    def capabilities(self):
        return {'tts': {'en': {'streaming': 'fixture_only'}}, 'translation_pairs': ['ru:en']}

    def prepare(self, frame, source, target):
        self.entered.set()
        if not self.gate.wait(5):
            raise RuntimeError('test fixture timeout')
        return {'source_text': 'TEST ONLY', 'translated_text': 'TEST ONLY',
                'source_lang': source, 'target_lang': target, 'prosody': {},
                'asr_ms': 0, 'mt_ms': 0, 'prosody_ms': 0, 'asr_rtf': 0}

    def synthesize(self, prepared):
        yield AudioPart(bytes(960), 24000)
        yield AudioPart(bytes(960), 24000)


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.pipeline = FixturePipeline()
        self.server = TestServer(create_app(self.pipeline, TOKEN))
        await self.server.start_server()
        self.client = ClientSession()

    async def asyncTearDown(self):
        self.pipeline.gate.set()
        await self.client.close()
        await self.server.close()

    async def connect(self):
        ws = await self.client.ws_connect(self.server.make_url('/v2/stream'),
                                          headers={'Authorization': 'Bearer '+TOKEN})
        ready = await ws.receive_json(timeout=2)
        self.assertEqual(ready['type'], 'ready')
        return ws

    async def configure(self, ws, epoch, enabled=True):
        await ws.send_json(dict(type='configure', direction='incoming', epoch=epoch,
                                source_lang='ru', target_lang='en', enabled=enabled))
        while True:
            event = await ws.receive(timeout=2)
            if event.type == WSMsgType.TEXT:
                value = event.json()
                if value['type'] == 'configured':
                    return value

    async def feed(self, ws, epoch, first_sequence=0, source_start=0):
        for i in range(10):
            frame = PCMFrame(b'\x00\x10'*960, 48000, 1, first_sequence+i,
                             100.+(source_start+i*960)/48000, source_start+i*960)
            await ws.send_bytes(encode_packet(AudioPacket('incoming', epoch, frame)))
        await ws.send_json(dict(type='flush', direction='incoming', epoch=epoch))

    async def collect_end(self, ws):
        packets, events = [], []
        while True:
            message = await ws.receive(timeout=3)
            if message.type == WSMsgType.BINARY:
                packets.append(decode_packet(message.data))
            elif message.type == WSMsgType.TEXT:
                value = message.json()
                events.append(value)
                if value['type'] == 'segment_end':
                    return packets, events
                self.assertNotEqual(value['type'], 'error', value)
            else:
                self.fail('unexpected closed connection')

    async def test_authorization_and_origin_gate(self):
        async with self.client.get(self.server.make_url('/v2/capabilities')) as response:
            self.assertEqual(response.status, 401)
        async with self.client.get(self.server.make_url('/v2/stream'),
                                   headers={'Authorization': 'Bearer '+TOKEN, 'Origin': 'https://example.test'}) as response:
            self.assertEqual(response.status, 403)

    async def test_deep_control_closes_only_offending_session(self):
        bad = await self.connect()
        peer = await self.connect()
        try:
            await self.configure(bad, 1)
            await self.configure(peer, 1)
            # Fits the wire byte limit but exceeds the container depth limit.
            raw = '{"type":"flush","direction":"incoming","epoch":1,"x":' + '[' * 64 + '0' + ']' * 64 + '}'
            await bad.send_str(raw)
            message = await bad.receive(timeout=2)
            self.assertEqual(message.type, WSMsgType.TEXT)
            event = message.json()
            self.assertEqual(event['type'], 'error')
            self.assertEqual(event['code'], 'invalid_protocol')
            self.assertIn('nesting', event['detail'])
            closing = await bad.receive(timeout=2)
            self.assertEqual(closing.type, WSMsgType.CLOSE)
            self.assertEqual(closing.data, 1008)

            # The peer retains its own epoch and remains operational.
            await self.feed(peer, 1)
            packets, _ = await self.collect_end(peer)
            self.assertEqual(len(packets), 2)
            self.assertTrue(all(p.epoch == 1 for p in packets))

            # Session capacity is released and a fresh connection can configure.
            replacement = await self.connect()
            try:
                configured = await self.configure(replacement, 1)
                self.assertEqual(configured['epoch'], 1)
                self.assertTrue(configured['enabled'])
            finally:
                await replacement.close()
        finally:
            await bad.close()
            await peer.close()

    async def test_two_segments_keep_epoch_live_and_preserve_tts_rate(self):
        ws = await self.connect()
        await self.configure(ws, 1)
        await self.feed(ws, 1)
        packets, events = await self.collect_end(ws)
        self.assertEqual(len(packets), 2)
        self.assertTrue(all(x.frame.sample_rate == 24000 for x in packets))
        self.assertIsNone(events[-1]['onset_to_playback_ms'])
        await self.feed(ws, 1, 10, 9600)
        packets2, _ = await self.collect_end(ws)
        self.assertEqual(len(packets2), 2)
        self.assertEqual(packets2[0].frame.sequence, 2)
        await ws.close()

    async def test_mode_change_fences_blocked_model_result(self):
        self.pipeline.gate.clear()
        ws = await self.connect()
        await self.configure(ws, 1)
        await self.feed(ws, 1)
        await asyncio.wait_for(asyncio.to_thread(self.pipeline.entered.wait, 2), 3)
        started = time.monotonic()
        await self.configure(ws, 2, False)
        self.assertLess(time.monotonic()-started, .5)
        self.pipeline.gate.set()
        with self.assertRaises(asyncio.TimeoutError):
            await ws.receive(timeout=.2)
        await self.configure(ws, 3)
        await self.feed(ws, 3)
        packets, _ = await self.collect_end(ws)
        self.assertTrue(all(x.epoch == 3 for x in packets))
        await ws.close()

    async def test_reconnect_has_new_identity_and_requires_configure(self):
        ws = await self.connect()
        await self.configure(ws, 7)
        await ws.close()
        ws2 = await self.connect()
        frame = PCMFrame(b'\x00\x10'*960, 48000, 1, 0, 100.)
        await ws2.send_bytes(encode_packet(AudioPacket('incoming', 7, frame)))
        with self.assertRaises(asyncio.TimeoutError):
            await ws2.receive(timeout=.1)
        await self.configure(ws2, 1)
        await self.feed(ws2, 1)
        packets, _ = await self.collect_end(ws2)
        self.assertTrue(all(x.epoch == 1 for x in packets))
        await ws2.close()


if __name__ == '__main__':
    unittest.main()
