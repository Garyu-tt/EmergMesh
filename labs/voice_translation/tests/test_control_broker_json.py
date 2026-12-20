"""Exercise raw control JSON over actual loopback HTTP and WebSocket."""
import asyncio
import unittest

from aiohttp import ClientSession, WSMsgType, web
from aiohttp.test_utils import TestServer

from labs.voice_translation.control_broker import (
    COOKIE, MAX_BODY, MAX_SESSIONS, SESSION_SECONDS, install_control_routes,
)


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

    async def _raw_status(self, method, path, headers):
        reader, writer = await asyncio.open_connection(self.server.host, self.server.port)
        try:
            writer.write(method + b" " + path + b" HTTP/1.1\r\nHost: localhost\r\n"
                         + b"Connection: close\r\nContent-Length: 0\r\n"
                         + headers + b"\r\n\r\n")
            await writer.drain()
            line = await asyncio.wait_for(reader.readline(), timeout=2)
            return int(line.split()[1])
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_invalid_native_authorization_octets_are_unauthorized(self):
        status = await self._raw_status(b"GET", b"/r02/agent",
                                        b"Authorization: Bearer " + b"A" * 39 + b"\xff")
        self.assertEqual(status, 401)
        self.assertIsNone(self.broker.agent)

    async def test_invalid_csrf_octets_do_not_logout_operator(self):
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers={"Origin": "https://control.invalid"},
                                    json={"access_code": "B" * 40}) as response:
            self.assertEqual(response.status, 200)
            cookie = response.cookies["__Host-emergmesh_control"].value
            csrf = (await response.json())["csrf"]
        headers = b"Origin: https://control.invalid\r\nCookie: __Host-emergmesh_control=" + cookie.encode()
        status = await self._raw_status(b"POST", b"/r02/api/logout",
                                        headers + b"\r\nX-EmergMesh-CSRF: " + b"\xff")
        self.assertEqual(status, 403)
        self.assertIn(cookie, self.broker.sessions)
        status = await self._raw_status(b"POST", b"/r02/api/logout",
                                        headers + b"\r\nX-EmergMesh-CSRF: " + csrf.encode())
        self.assertEqual(status, 200)
        self.assertNotIn(cookie, self.broker.sessions)

    async def test_http_control_body_limit_is_inclusive(self):
        headers = {"Origin": "https://control.invalid",
                   "Content-Type": "application/json"}
        payload = ('{"access_code":"' + "B" * 40 + '"}').encode("ascii")
        exact = payload.ljust(MAX_BODY, b" ")
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, data=exact + b" ") as response:
            self.assertEqual(response.status, 413)
        self.assertFalse(self.broker.sessions)
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, data=exact) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(self.broker.sessions), 1)

    async def test_chunked_http_control_body_limit_is_inclusive(self):
        headers = {"Origin": "https://control.invalid",
                   "Content-Type": "application/json"}
        payload = ('{"access_code":"' + "B" * 40 + '"}').encode("ascii")
        exact = payload.ljust(MAX_BODY, b" ")

        async def chunks(data):
            for offset in range(0, len(data), 137):
                yield data[offset:offset + 137]

        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, data=chunks(exact + b" ")) as response:
            self.assertEqual(response.status, 413)
        self.assertFalse(self.broker.sessions)
        async with self.client.post(self.server.make_url("/r02/api/login"),
                                    headers=headers, data=chunks(exact)) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(self.broker.sessions), 1)

    async def test_session_capacity_and_exact_expiry(self):
        now = [self.broker.clock()]
        self.broker.clock = lambda: now[0]
        headers = {"Origin": "https://control.invalid"}
        cookies = []
        for _ in range(MAX_SESSIONS + 1):
            async with self.client.post(self.server.make_url("/r02/api/login"),
                                        headers=headers, json={"access_code": "B" * 40}) as response:
                self.assertEqual(response.status, 200)
                cookies.append(response.cookies[COOKIE].value)
        self.assertEqual(list(self.broker.sessions), cookies[1:])
        url = self.server.make_url("/r02/api/session")
        async def status(cookie):
            async with self.client.get(url, headers={"Cookie": COOKIE + "=" + cookie}) as response:
                return response.status
        self.assertEqual(await status(cookies[0]), 401)
        now[0] += SESSION_SECONDS - 1
        self.assertEqual(await status(cookies[-1]), 200)
        now[0] += 1
        self.assertEqual(await status(cookies[-1]), 401)
        self.assertFalse(self.broker.sessions)
        self.assertIsNone(self.broker.agent)

    async def test_login_budget_refills_at_exact_interval(self):
        now = [self.broker.login_budget_time]
        self.broker.clock = lambda: now[0]
        url = self.server.make_url("/r02/api/login")

        async def login(code, origin="https://control.invalid"):
            async with self.client.post(url, headers={"Origin": origin},
                                        json={"access_code": code}) as response:
                return response.status

        self.assertEqual(await login("B" * 40, "https://other.invalid"), 403)
        for _ in range(10):
            self.assertEqual(await login("invalid"), 401)
        self.assertEqual(await login("B" * 40), 429)
        self.assertFalse(self.broker.sessions)
        now[0] += 6
        self.assertEqual(await login("B" * 40), 429)
        self.assertFalse(self.broker.sessions)
        now[0] += 6
        self.assertEqual(await login("B" * 40), 200)
        self.assertEqual(await login("B" * 40), 429)
        self.assertEqual(len(self.broker.sessions), 1)
        self.assertIsNone(self.broker.agent)

    async def test_failed_native_upgrade_releases_connection_slot(self):
        url = self.server.make_url("/r02/agent")
        headers = {"Authorization": "Bearer " + "A" * 40}
        # A normal HTTP GET cannot upgrade to a WebSocket. The reservation
        # must be released even when prepare() fails before the receive loop.
        async with self.client.get(url, headers=headers) as response:
            self.assertEqual(response.status, 400)
        self.assertIsNone(self.broker.agent)
        async with self.client.ws_connect(url, headers=headers) as socket:
            connection = self.broker.agent
            self.assertIsNotNone(connection)
            self.assertFalse(connection.pending)
            self.assertIsNone(connection.state)
            async with self.client.get(url, headers=headers) as response:
                self.assertEqual(response.status, 409)
            self.assertIs(self.broker.agent, connection)
            self.assertFalse(socket.closed)
        # A closed connection must not leave the slot occupied.
        for _ in range(100):
            if self.broker.agent is None:
                break
            await asyncio.sleep(.01)
        self.assertIsNone(self.broker.agent)
        async with self.client.ws_connect(url, headers=headers):
            self.assertIsNotNone(self.broker.agent)
            self.assertIsNot(self.broker.agent, connection)
            self.assertFalse(self.broker.agent.pending)

    async def test_invalid_native_result_identifier_releases_slot(self):
        url = self.server.make_url("/r02/agent")
        headers = {"Authorization": "Bearer " + "A" * 40}
        for identifier in ("g" * 32, "a" * 31, "a" * 33):
            with self.subTest(identifier=identifier):
                async with self.client.ws_connect(url, headers=headers) as socket:
                    await socket.send_json({"type": "result", "command_id": identifier,
                                            "result": {"ok": False, "error": "invalid_control"}})
                    message = await socket.receive(timeout=1)
                    self.assertEqual(message.type, WSMsgType.CLOSE)
                    self.assertEqual(message.data, 1008)
                for _ in range(100):
                    if self.broker.agent is None:
                        break
                    await asyncio.sleep(.01)
                self.assertIsNone(self.broker.agent)
        async with self.client.ws_connect(url, headers=headers):
            self.assertIsNotNone(self.broker.agent)
            self.assertFalse(self.broker.agent.pending)
            self.assertIsNone(self.broker.agent.state)

    async def test_native_result_requires_boolean_and_exact_fields(self):
        url = self.server.make_url("/r02/agent")
        headers = {"Authorization": "Bearer " + "A" * 40}
        for result in (
            {"ok": 0, "error": "invalid_control"},
            {"ok": "false", "error": "invalid_control"},
            {"ok": False, "error": "invalid_control", "extra": None},
            {"ok": False, "error": "unknown_error"},
        ):
            with self.subTest(result=result):
                async with self.client.ws_connect(url, headers=headers) as socket:
                    await socket.send_json({"type": "result", "command_id": "a" * 32,
                                            "result": result})
                    message = await socket.receive(timeout=1)
                    self.assertEqual(message.type, WSMsgType.CLOSE)
                    self.assertEqual(message.data, 1008)
                for _ in range(100):
                    if self.broker.agent is None:
                        break
                    await asyncio.sleep(.01)
                self.assertIsNone(self.broker.agent)
        async with self.client.ws_connect(url, headers=headers, autoping=False) as socket:
            await socket.send_json({"type": "result", "command_id": "a" * 32,
                                    "result": {"ok": False, "error": "invalid_control"}})
            await socket.ping(b"barrier")
            message = await socket.receive(timeout=1)
            self.assertEqual(message.type, WSMsgType.PONG)
            self.assertEqual(message.data, b"barrier")
            self.assertFalse(self.broker.agent.pending)
            self.assertIsNone(self.broker.agent.state)

    async def test_native_rejects_browser_context_without_reserving_slot(self):
        url = self.server.make_url("/r02/agent")
        headers = {"Authorization": "Bearer " + "A" * 40}
        for browser_header in ({"Origin": "https://control.invalid"},
                               {"Cookie": COOKIE + "=fixture"}):
            with self.subTest(browser_header=browser_header):
                async with self.client.get(url, headers={**headers, **browser_header}) as response:
                    self.assertEqual(response.status, 403)
                self.assertIsNone(self.broker.agent)
        async with self.client.ws_connect(url, headers=headers) as socket:
            active = self.broker.agent
            self.assertIsNotNone(active)
            async with self.client.get(url, headers={**headers, "Origin": "https://control.invalid"}) as response:
                self.assertEqual(response.status, 403)
            self.assertIs(self.broker.agent, active)
            self.assertFalse(socket.closed)

    async def test_native_controller_identity_cannot_change_in_place(self):
        url = self.server.make_url("/r02/agent")
        headers = {"Authorization": "Bearer " + "A" * 40}
        state = {
            "version": 1, "controller_id": "a" * 32, "view_id": "b" * 32,
            "view_valid_for_ms": 1000,
            "audio_device_or_network_ownership_changed": False,
            "actual_end_to_end_latency_ms": None, "voice_similarity_validated": False,
            "routes": {"incoming": {
                "mode": "Muted", "epoch": 0, "connected": False, "closed": False,
                "source_language": "ru", "target_language": "en",
                "identity_required": False, "voice_state": "baseline",
                "speaker_id": None, "permitted_speakers": [],
                "withdrawal_status": "not_requested", "can_enroll": False,
                "enrollment_buffered_seconds": None, "enrollment_voiced_seconds": None,
            }},
        }
        replacement = {**state, "controller_id": "c" * 32}
        async with self.client.ws_connect(url, headers=headers, autoping=False) as socket:
            await socket.send_json({"type": "state", "state": state})
            await socket.ping(b"state")
            self.assertEqual((await socket.receive(timeout=1)).type, WSMsgType.PONG)
            active = self.broker.agent
            self.assertEqual(active.state, state)
            await socket.send_json({"type": "state", "state": replacement})
            message = await socket.receive(timeout=1)
            self.assertEqual(message.type, WSMsgType.CLOSE)
            self.assertEqual(message.data, 1008)
            self.assertEqual(active.state, state)
        for _ in range(100):
            if self.broker.agent is None:
                break
            await asyncio.sleep(.01)
        self.assertIsNone(self.broker.agent)
        async with self.client.ws_connect(url, headers=headers, autoping=False) as socket:
            await socket.send_json({"type": "state", "state": replacement})
            await socket.ping(b"state")
            self.assertEqual((await socket.receive(timeout=1)).type, WSMsgType.PONG)
            self.assertIsNot(self.broker.agent, active)
            self.assertEqual(self.broker.agent.state, replacement)
            self.assertFalse(self.broker.agent.pending)

    async def test_native_view_numeric_and_participant_bounds(self):
        url = self.server.make_url("/r02/agent")
        headers = {"Authorization": "Bearer " + "A" * 40}
        state = {
            "version": 1, "controller_id": "a" * 32, "view_id": "b" * 32,
            "view_valid_for_ms": 100, "audio_device_or_network_ownership_changed": False,
            "actual_end_to_end_latency_ms": None, "voice_similarity_validated": False,
            "routes": {"incoming": {
                "mode": "Muted", "epoch": 0, "connected": False, "closed": False,
                "source_language": "ru", "target_language": "en",
                "identity_required": False, "voice_state": "baseline",
                "speaker_id": None, "permitted_speakers": [],
                "withdrawal_status": "not_requested", "can_enroll": False,
                "enrollment_buffered_seconds": 0, "enrollment_voiced_seconds": 15,
            }},
        }
        for field, value in (("view_valid_for_ms", 99), ("view_valid_for_ms", 5001),
                             ("version", True), ("epoch", True), ("epoch", -1),
                             ("epoch", 2**63), ("enrollment_voiced_seconds", True),
                             ("enrollment_voiced_seconds", 15.01),
                             ("speaker_id", ""),
                             ("speaker_id", "a" * 129),
                             ("speaker_id", "-invalid"),
                             ("permitted_speakers", "speaker"),
                             ("permitted_speakers", ["a"] * 65),
                             ("permitted_speakers", [1]),
                             ("permitted_speakers", ["valid", "bad space"]),
                             ("mode", "translated"), ("connected", 1),
                             ("closed", 0), ("identity_required", None),
                             ("can_enroll", "false"), ("source_language", "xx"),
                             ("target_language", "auto"), ("voice_state", "unverified"),
                             ("withdrawal_status", "confirmed"),
                             ("enrollment_buffered_seconds", -0.01),
                             ("enrollment_buffered_seconds", 15.01),
                             ("audio_device_or_network_ownership_changed", True),
                             ("actual_end_to_end_latency_ms", 0),
                             ("voice_similarity_validated", True),
                             ("routes", {}), ("routes", {"sideways": state["routes"]["incoming"]})):
            with self.subTest(field=field, value=value):
                invalid = {**state, "routes": {"incoming": dict(state["routes"]["incoming"])}}
                if field in invalid:
                    invalid[field] = value
                else:
                    invalid["routes"]["incoming"][field] = value
                async with self.client.ws_connect(url, headers=headers, autoping=False) as socket:
                    await socket.send_json({"type": "state", "state": state})
                    await socket.ping(b"valid")
                    self.assertEqual((await socket.receive(timeout=1)).type, WSMsgType.PONG)
                    active = self.broker.agent
                    self.assertEqual(active.state, state)
                    await socket.send_json({"type": "state", "state": invalid})
                    message = await socket.receive(timeout=1)
                    self.assertEqual((message.type, message.data), (WSMsgType.CLOSE, 1008))
                    self.assertEqual(active.state, state)
                for _ in range(100):
                    if self.broker.agent is None:
                        break
                    await asyncio.sleep(.01)
                self.assertIsNone(self.broker.agent)
        upper = {**state, "view_valid_for_ms": 5000,
                 "routes": {"incoming": {**state["routes"]["incoming"], "epoch": 2**63 - 1,
                                         "speaker_id": "a" * 128,
                                         "permitted_speakers": [f"speaker-{i}" for i in range(64)]}}}
        upper["routes"]["outgoing"] = {**upper["routes"]["incoming"], "mode": "Translated",
                                       "source_language": "auto", "target_language": "uk",
                                       "enrollment_buffered_seconds": 15,
                                       "enrollment_voiced_seconds": None}
        async with self.client.ws_connect(url, headers=headers, autoping=False) as socket:
            await socket.send_json({"type": "state", "state": upper})
            await socket.ping(b"upper")
            self.assertEqual((await socket.receive(timeout=1)).type, WSMsgType.PONG)
            self.assertEqual(self.broker.agent.state, upper)

    async def test_session_revoked_while_command_body_is_in_flight(self):
        from unittest.mock import patch
        now = [100.0]
        self.broker.clock = lambda: now[0]
        self.broker.login_budget_time = now[0]
        state = {
            "version": 1, "controller_id": "a" * 32, "view_id": "b" * 32,
            "view_valid_for_ms": 1000, "audio_device_or_network_ownership_changed": False,
            "actual_end_to_end_latency_ms": None, "voice_similarity_validated": False,
            "routes": {"incoming": {
                "mode": "Muted", "epoch": 0, "connected": False, "closed": False,
                "source_language": "ru", "target_language": "en",
                "identity_required": False, "voice_state": "baseline",
                "speaker_id": None, "permitted_speakers": [],
                "withdrawal_status": "not_requested", "can_enroll": False,
                "enrollment_buffered_seconds": None, "enrollment_voiced_seconds": None,
            }},
        }
        socket = await self.enterAsyncContext(self.client.ws_connect(
            self.server.make_url("/r02/agent"),
            headers={"Authorization": "Bearer " + "A" * 40}, autoping=False))
        for reason in ("logout", "expiry", "eviction", "valid"):
            with self.subTest(reason=reason):
                async with self.client.post(self.server.make_url("/r02/api/login"),
                        headers={"Origin": "https://control.invalid"},
                        json={"access_code": "B" * 40}) as response:
                    self.assertEqual(response.status, 200)
                    headers = {"Origin": "https://control.invalid",
                               "Cookie": COOKIE + "=" + response.cookies[COOKIE].value,
                               "X-EmergMesh-CSRF": (await response.json())["csrf"],
                               "Content-Type": "application/json"}
                await socket.send_json({"type": "state", "state": state})
                await socket.ping(b"ready")
                self.assertEqual((await socket.receive(timeout=1)).type, WSMsgType.PONG)
                entered, release = asyncio.Event(), asyncio.Event()
                original = self.broker._json

                async def observed(request):
                    entered.set()
                    return await original(request)

                async def chunks():
                    yield b"{"
                    await release.wait()
                    yield (b'"controller_id":"' + b"a" * 32 + b'","command_id":"' +
                           b"c" * 32 + b'","operation":"set_mode","mode":"Muted"}')

                async def submit():
                    async with self.client.post(self.server.make_url("/r02/api/command"),
                            headers=headers, data=chunks()) as response:
                        return response.status, await response.text()

                with patch.object(self.broker, "_json", side_effect=observed):
                    task = asyncio.create_task(submit())
                    try:
                        await asyncio.wait_for(entered.wait(), timeout=2)
                        if reason == "logout":
                            async with self.client.post(self.server.make_url("/r02/api/logout"),
                                    headers=headers) as response:
                                self.assertEqual(response.status, 200)
                        elif reason == "expiry":
                            now[0] += SESSION_SECONDS
                        elif reason == "eviction":
                            # Fill the bounded session table with real logins;
                            # the oldest session must be evicted during the read.
                            for _ in range(MAX_SESSIONS):
                                async with self.client.post(self.server.make_url("/r02/api/login"),
                                        headers={"Origin": "https://control.invalid"},
                                        json={"access_code": "B" * 40}) as response:
                                    self.assertEqual(response.status, 200)
                            self.assertEqual(len(self.broker.sessions), MAX_SESSIONS)
                            self.assertNotIn(headers["Cookie"].split("=", 1)[1],
                                             self.broker.sessions)
                        release.set()
                        if reason == "valid":
                            # The same delayed body with live credentials must
                            # reach the agent, not be rejected unconditionally.
                            message = await socket.receive(timeout=2)
                            self.assertEqual(message.type, WSMsgType.TEXT)
                            self.assertEqual(message.json(), {
                                "type": "command", "command": {
                                    "controller_id": "a" * 32,
                                    "command_id": "c" * 32,
                                    "operation": "set_mode", "mode": "Muted",
                                },
                            })
                            self.assertEqual(set(self.broker.agent.pending), {"c" * 32})
                            await socket.send_json({
                                "type": "result", "command_id": "c" * 32,
                                "result": {"ok": False, "error": "invalid_control"},
                            })
                            status, body = await asyncio.wait_for(task, timeout=4)
                            self.assertEqual(status, 200)
                            import json
                            self.assertEqual(json.loads(body), {
                                "command_id": "c" * 32, "ok": False,
                                "error": "invalid_control",
                            })
                        else:
                            self.assertEqual(await asyncio.wait_for(task, timeout=4),
                                             (401, "operator_login_required"))
                    finally:
                        release.set()
                        if not task.done():
                            task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                self.assertFalse(self.broker.agent.pending)
                await socket.ping(b"no command")
                self.assertEqual((await socket.receive(timeout=1)).type, WSMsgType.PONG)
