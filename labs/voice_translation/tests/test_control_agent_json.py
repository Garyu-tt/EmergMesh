"""The native agent must reject ambiguous commands before applying them."""
import asyncio
import json
import secrets
import unittest

from aiohttp import ClientSession, WSMsgType, web
from aiohttp.test_utils import TestServer

from labs.voice_translation.control_agent import ControlAgent
from labs.voice_translation.tests.test_control_broker import endpoint, AGENT_TOKEN


class AgentJsonTests(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, invalid):
        ep = endpoint()
        result = asyncio.get_running_loop().create_future()

        async def handler(request):
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            try:
                state = (await socket.receive_json(timeout=2))["state"]
                command = {"version": 1, "controller_id": state["controller_id"],
                           "view_id": state["view_id"], "command_id": secrets.token_hex(16),
                           "expected_epoch": state["routes"]["incoming"]["epoch"],
                           "direction": "incoming", "operation": "set_mode", "mode": "Original"}
                if invalid == "duplicate":
                    raw = json.dumps(command).replace('"mode": "Original"',
                                                     '"mode": "Muted", "mode": "Original"')
                    await socket.send_str('{"type":"command","command":' + raw + '}')
                elif invalid == "nonfinite":
                    command["expected_epoch"] = float("inf")
                    await socket.send_str(json.dumps({"type": "command", "command": command}))
                else:
                    command["command_id"] = "z" * 32
                    await socket.send_json({"type": "command", "command": command})
                msg = await socket.receive(timeout=2)
                result.set_result((msg.type, msg.data))
            except Exception as error:
                if not result.done():
                    result.set_exception(error)
            finally:
                await socket.close()
            return socket

        app = web.Application()
        app.router.add_get("/r02/agent", handler)
        server = TestServer(app)
        await server.start_server()
        url = str(server.make_url("/r02/agent")).replace("http:", "ws:")
        agent = ControlAgent(ep, url, AGENT_TOKEN)
        agent._stop = asyncio.Event()
        try:
            async with ClientSession() as client:
                async with client.ws_connect(url) as socket:
                    await asyncio.wait_for(agent._connection(socket), 4)
            kind, code = await asyncio.wait_for(result, 2)
            self.assertEqual((kind, code), (WSMsgType.CLOSE, 1008))
            self.assertEqual(ep.routes["incoming"].session.mode, "Muted")
        finally:
            await server.close()
            ep.stop()
            ep.join()

    async def test_duplicate_mode_never_applies(self):
        await self.exercise("duplicate")

    async def test_non_hex_command_id_closes_channel(self):
        await self.exercise("id")

    async def test_nonfinite_number_closes_channel(self):
        await self.exercise("nonfinite")
