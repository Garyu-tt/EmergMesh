import asyncio
import unittest
from aiohttp import ClientSession, WSMsgType
from aiohttp.test_utils import TestServer
from labs.voice_translation.relay import create_app, validate_upstream
from labs.voice_translation.worker import create_app as worker_app
from labs.voice_translation.tests.test_worker import FixturePipeline, TOKEN


class RelayTests(unittest.IsolatedAsyncioTestCase):
    async def test_shutdown_closes_live_clients_and_releases_upstream_sessions(self):
        worker = TestServer(worker_app(FixturePipeline(), TOKEN))
        await worker.start_server()
        relay = TestServer(create_app(str(worker.make_url('/v2/stream')).replace('http:', 'ws:'),
                                     TOKEN+'local', TOKEN))
        await relay.start_server()
        try:
            async with ClientSession() as client:
                sockets = []
                for _ in range(2):
                    ws = await client.ws_connect(relay.make_url('/v2/stream'),
                        headers={'Authorization': 'Bearer '+TOKEN+'local'})
                    self.assertEqual((await ws.receive_json(timeout=2))['type'], 'ready')
                    sockets.append(ws)
                closing = asyncio.create_task(relay.close())
                try:
                    for ws in sockets:
                        message = await ws.receive(timeout=2)
                        self.assertEqual(message.type, WSMsgType.CLOSE)
                        self.assertEqual(message.data, 1012)
                        await ws.close()
                    await asyncio.wait_for(closing, timeout=2)
                finally:
                    if not closing.done():
                        closing.cancel()
                    await asyncio.gather(closing, return_exceptions=True)
                deadline = asyncio.get_running_loop().time() + 2
                while True:
                    async with client.get(worker.make_url('/healthz')) as response:
                        count = (await response.json())['active_sessions']
                    if count == 0:
                        break
                    if asyncio.get_running_loop().time() >= deadline:
                        self.fail('relay shutdown left an upstream session alive')
                    await asyncio.sleep(.01)
        finally:
            await relay.close()
            await worker.close()

    async def test_stopping_relay_rejects_new_connections(self):
        worker = TestServer(worker_app(FixturePipeline(), TOKEN))
        await worker.start_server()
        relay = TestServer(create_app(str(worker.make_url('/v2/stream')).replace('http:', 'ws:'),
                                     TOKEN+'local', TOKEN))
        await relay.start_server()
        try:
            await relay.app.shutdown()
            async with ClientSession() as client:
                async with client.get(relay.make_url('/v2/stream'),
                    headers={'Authorization': 'Bearer '+TOKEN+'local'}) as response:
                    self.assertEqual(response.status, 503)
                async with client.get(worker.make_url('/healthz')) as response:
                    self.assertEqual((await response.json())['active_sessions'], 0)
        finally:
            await relay.close()
            await worker.close()

    def test_constructor_rejects_reusing_the_upstream_token_for_clients(self):
        with self.assertRaisesRegex(ValueError, 'tokens must differ'):
            create_app('ws://127.0.0.1:18766/v2/stream', TOKEN, TOKEN)

    async def test_real_private_forwarding_and_upstream_loss(self):
        worker = TestServer(worker_app(FixturePipeline(), TOKEN))
        await worker.start_server()
        relay = TestServer(create_app(str(worker.make_url('/v2/stream')).replace('http:', 'ws:'),
                                       TOKEN+'local', TOKEN))
        await relay.start_server()
        try:
            async with ClientSession() as client:
                ws = await client.ws_connect(relay.make_url('/v2/stream'),
                    headers={'Authorization': 'Bearer '+TOKEN+'local'})
                self.assertEqual((await ws.receive_json(timeout=2))['type'], 'ready')
                await ws.close()
            await worker.close()
            async with ClientSession() as client:
                async with client.get(relay.make_url('/v2/stream'),
                    headers={'Authorization': 'Bearer '+TOKEN+'local'}) as response:
                    self.assertEqual(response.status, 503)
        finally:
            await relay.close()
            await worker.close()

    def test_upstream_requires_tls_or_loopback_and_no_credentials(self):
        for url in ('ws://gpu.example/v2/stream', 'wss://u:p@gpu.example/v2/stream',
                    'wss://gpu.example/v2/stream?token=bad', 'file:///v2/stream'):
            with self.assertRaises(ValueError):
                validate_upstream(url)
        self.assertEqual(validate_upstream('ws://127.0.0.1:8766/v2/stream'),
                         'ws://127.0.0.1:8766/v2/stream')


if __name__ == '__main__':
    unittest.main()
