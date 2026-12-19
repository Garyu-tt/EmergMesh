"""Exercise raw control JSON over actual loopback HTTP and WebSocket."""
import unittest

from aiohttp import ClientSession, WSMsgType, web
from aiohttp.test_utils import TestServer

from labs.voice_translation.control_broker import install_control_routes


class ControlJsonTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app = web.Application()
        self.broker = install_control_routes(
            app, origin="https://control.invalid",
            agent_token="A" * 40, operator_token="B" * 40)
        self.server = TestServer(app)
        await self.server.start_server()
        self.client = ClientSession()

    async def asyncTearDown(self):
        await self.client.close()
        await self.server.close()

    async def test_duplicate_login_key_is_rejected_before_session_creation(self):
        headers = {"Origin": "https://control.invalid",
                   "Content-Type": "application/json"}
        body = '{"access_code":"wrong","access_code":"' + "B" * 40 + '"}'
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, data=body) as response:
            self.assertEqual(response.status, 400)
            self.assertEqual(await response.text(), "invalid_json")
        self.assertFalse(self.broker.sessions)
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, json={"access_code": "B" * 40}) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(self.broker.sessions), 1)

    async def test_duplicate_native_result_key_closes_protocol(self):
        async with self.client.ws_connect(
                self.server.make_url("/r02/agent"),
                headers={"Authorization": "Bearer " + "A" * 40}) as socket:
            # The last object is otherwise a valid failure result. A duplicate
            # nested key must be rejected even when no command is pending.
            await socket.send_str(
                '{"type":"result","command_id":"' + "a" * 32 +
                '","result":{"ok":true,"ok":false,"error":"invalid_control"}}')
            message = await socket.receive(timeout=1)
            self.assertEqual(message.type, WSMsgType.CLOSE)
            self.assertEqual(message.data, 1008)

    async def test_nonfinite_json_number_is_rejected_at_http_boundary(self):
        headers = {"Origin": "https://control.invalid", "Content-Type": "application/json"}
        for number in ("NaN", "Infinity", "-Infinity", "1e999", "-1e999"):
            with self.subTest(number=number):
                body = '{"access_code":"' + "B" * 40 + '","extra":' + number + '}'
                async with self.client.post(self.server.make_url("/r02/api/login"),
                                            headers=headers, data=body) as response:
                    self.assertEqual(response.status, 400)
                    self.assertEqual(await response.text(), "invalid_json")
                self.assertFalse(self.broker.sessions)

    async def test_http_control_requires_utf8(self):
        headers = {"Origin": "https://control.invalid", "Content-Type": "application/json"}
        body = '{"access_code":"' + "B" * 40 + '"}'
        for encoding in ("utf-16-le", "utf-16-be", "utf-32-le", "utf-32-be"):
            with self.subTest(encoding=encoding):
                async with self.client.post(self.server.make_url("/r02/api/login"),
                                            headers=headers, data=body.encode(encoding)) as response:
                    self.assertEqual(response.status, 400)
                    self.assertEqual(await response.text(), "invalid_json")
                self.assertFalse(self.broker.sessions)
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, data=body.encode("utf-8")) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(self.broker.sessions), 1)
