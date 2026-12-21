"""Real loopback HTTP/WebSocket control; no capture/player/model is started."""
import asyncio
import json
import secrets
import unittest

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer

from labs.voice_translation.control_agent import ControlAgent, validate_control_url
from labs.voice_translation.control_broker import COOKIE, install_control_routes, public_view, validate_origin
from labs.voice_translation.endpoint import Endpoint, EndpointConfig
from labs.voice_translation.endpoint_control import ControlError, EndpointController, EndpointControlLifecycle
from labs.voice_translation.relay import create_app
from labs.voice_translation.tests.test_endpoint import FakeDevices
from labs.voice_translation.tests.test_endpoint_control import CAPS


AGENT_TOKEN, OPERATOR_TOKEN = "A" * 40, "B" * 40
ORIGIN = "https://control.invalid"


def endpoint():
    config = EndpointConfig.from_dict({"url": "ws://127.0.0.1:8766/v2/stream",
        "token_env": "PRIVATE_AUDIO_FIXTURE", "routes": [
            {"direction": "incoming", "source_id": "source-a", "sink_id": "sink-a", "source_lang": "ru",
             "target_lang": "en", "mode": "Muted", "identity_required": True},
            {"direction": "outgoing", "source_id": "source-b", "sink_id": "sink-b", "source_lang": "en",
             "target_lang": "ru", "mode": "Original"}]})
    result = Endpoint(config, backend=FakeDevices())
    result.network_ready(capabilities=CAPS)
    return result


class BrokerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.endpoint = endpoint()
        self.app = web.Application()
        self.broker = install_control_routes(self.app, origin=ORIGIN, agent_token=AGENT_TOKEN, operator_token=OPERATOR_TOKEN)
        self.server = TestServer(self.app)
        await self.server.start_server()
        self.client = ClientSession()
        self.agent = None
        self.agent_task = None
        self.headers = {}

    async def asyncTearDown(self):
        if self.agent is not None:
            self.agent.stop()
        if self.agent_task is not None:
            await asyncio.wait_for(self.agent_task, timeout=7)
        await self.client.close()
        await self.server.close()
        self.endpoint.stop()
        self.endpoint.join()

    async def login(self):
        async with self.client.post(self.server.make_url('/r02/api/login'), headers={"Origin": ORIGIN},
                json={"access_code": OPERATOR_TOKEN}) as response:
            self.assertEqual(response.status, 200)
            cookie = response.cookies[COOKIE]
            self.assertTrue(cookie['secure'])
            self.assertTrue(cookie['httponly'])
            self.assertEqual(cookie['samesite'], 'Strict')
            self.assertEqual(cookie['path'], '/')
            self.assertFalse(cookie['domain'])
            value = await response.json()
            self.headers = {"Cookie": COOKIE + '=' + cookie.value, "Origin": ORIGIN,
                            "X-EmergMesh-CSRF": value['csrf']}

    async def start_agent(self):
        self.agent = ControlAgent(self.endpoint, str(self.server.make_url('/r02/agent')).replace('http:', 'ws:'), AGENT_TOKEN)
        self.agent_task = asyncio.create_task(self.agent.run())
        for _ in range(100):
            if self.broker.agent is not None and self.broker.agent.state is not None:
                return
            await asyncio.sleep(.01)
        self.fail('outbound native agent did not publish its view')

    async def state(self):
        async with self.client.get(self.server.make_url('/r02/api/state'), headers=self.headers) as response:
            self.assertEqual(response.status, 200)
            return await response.json()

    async def command(self, direction='incoming', operation='set_mode', **fields):
        state = (await self.state())['state']
        return {"version": 1, "controller_id": state['controller_id'], "command_id": secrets.token_hex(16),
            "view_id": state['view_id'], "expected_epoch": state['routes'][direction]['epoch'],
            "direction": direction, "operation": operation, **fields}

    async def post(self, command, headers=None):
        async with self.client.post(self.server.make_url('/r02/api/command'),
                headers=self.headers if headers is None else headers, json=command) as response:
            return response.status, await response.text()

    async def test_login_is_separate_and_does_not_open_or_resume_audio(self):
        async with self.client.get(self.server.make_url('/r02/api/state')) as response:
            self.assertEqual(response.status, 401)
        for origin, value, expected in (("https://evil.invalid", OPERATOR_TOKEN, 403),
                (ORIGIN, AGENT_TOKEN, 401), (ORIGIN, "\ud800", 401)):
            async with self.client.post(self.server.make_url('/r02/api/login'), headers={"Origin": origin},
                    json={"access_code": value}) as response:
                self.assertEqual(response.status, expected)
        await self.login()
        state = await self.state()
        self.assertFalse(state['agent_connected'])
        self.assertIsNone(state['state'])
        self.assertFalse(self.endpoint.started)
        self.assertEqual(self.endpoint.threads, [])
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')
        async with self.client.get(self.server.make_url('/r02/')) as response:
            text = await response.text()
            self.assertNotIn(AGENT_TOKEN, text)
            self.assertNotIn(OPERATOR_TOKEN, text)
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
            self.assertIn("frame-ancestors 'none'", response.headers['Content-Security-Policy'])

    async def test_ambiguous_http_json_is_refused(self):
        async with self.client.post(self.server.make_url('/r02/api/login'),
                headers={"Origin": ORIGIN, "Content-Type": "application/json"},
                data='{"access_code":"invalid","access_code":"' + OPERATOR_TOKEN + '"}') as response:
            self.assertEqual(response.status, 400)
        self.assertFalse(self.broker.sessions)

    async def test_overflowing_json_number_is_refused_before_dispatch(self):
        await self.login()
        headers = {**self.headers, "Content-Type": "application/json"}
        for number in ('1e400', '-1e400', '1.25'):
            with self.subTest(number=number):
                async with self.client.post(self.server.make_url('/r02/api/command'),
                        headers=headers, data='{"number":' + number + '}') as response:
                    self.assertEqual(response.status, 503 if number == '1.25' else 400)
        self.assertIsNone(self.broker.agent)

    async def test_chunked_http_body_byte_boundary_and_recovery(self):
        await self.login()
        headers = {**self.headers, "Content-Type": "application/json"}
        # The wire budget is bytes, not Unicode characters. Use an independent
        # literal limit so an accidental change to MAX_BODY fails this test.
        prefix = '{"note":"'.encode()
        suffix = '"}'.encode()
        unit = 'я'.encode()
        body = prefix + unit * ((4096 - len(prefix) - len(suffix)) // 2) + suffix
        body += b' ' * (4096 - len(body))
        self.assertEqual(len(body), 4096)

        async def chunks(data):
            for offset in range(0, len(data), 257):
                yield data[offset:offset + 257]

        for data, expected in ((body, 503), (body + b' ', 413), (body, 503)):
            with self.subTest(size=len(data), expected=expected):
                async with self.client.post(self.server.make_url('/r02/api/command'),
                        headers=headers, data=chunks(data)) as response:
                    self.assertEqual(response.status, expected)
        self.assertIsNone(self.broker.agent)
        self.assertFalse(self.endpoint.started)
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')

    async def test_ambiguous_native_json_is_refused(self):
        controller = EndpointController(self.endpoint)
        async with self.client.ws_connect(self.server.make_url('/r02/agent'),
                headers={'Authorization': 'Bearer ' + AGENT_TOKEN}) as socket:
            state = json.dumps(controller.view())
            ambiguous = state.replace('"version": 1', '"version": 2, "version": 1', 1)
            self.assertNotEqual(state, ambiguous)
            await socket.send_str('{"type":"state","state":' + ambiguous + '}')
            response = await socket.receive(timeout=1)
            self.assertEqual(response.type.name, 'CLOSE')
            self.assertEqual(response.data, 1008)
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')

    async def test_real_native_mode_grant_and_withdrawal_preserve_other_route(self):
        await self.login()
        await self.start_agent()
        other_epoch = self.endpoint.routes['outgoing'].session.epoch
        status, text = await self.post(await self.command(mode='Original'))
        self.assertEqual(status, 200)
        value = json.loads(text)
        self.assertTrue(value['applied_locally'])
        self.assertFalse(value['remote_completion_confirmed'])
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Original')
        status, text = await self.post(await self.command(operation='grant_voice', speaker_id='participant-a', single_speaker_confirmed=True))
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(text)['ok'])
        self.assertEqual(self.endpoint.routes['incoming'].voice_status['state'], 'enrolling')
        status, text = await self.post(await self.command(operation='revoke_voice', speaker_id='participant-a'))
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(text)['ok'])
        self.assertTrue(self.endpoint.routes['incoming'].permission_revoked)
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')
        self.assertEqual(self.endpoint.routes['outgoing'].session.epoch, other_epoch)
        self.assertEqual(self.endpoint.routes['outgoing'].session.mode, 'Original')
        self.assertFalse(self.endpoint.started)
        self.assertEqual(self.endpoint.threads, [])

    async def test_csrf_origin_and_permission_injection_do_not_change_route(self):
        await self.login()
        await self.start_agent()
        command = await self.command(mode='Original')
        for headers in ({"Cookie": self.headers['Cookie'], "Origin": ORIGIN},
                {**self.headers, "Origin": "https://evil.invalid"}):
            status, _ = await self.post(command, headers=headers)
            self.assertEqual(status, 403)
        command = await self.command(operation='grant_voice', speaker_id='participant-a', single_speaker_confirmed=True)
        command['permission_file'] = '/PRIVATE/SHOULD/NOT/OPEN'
        status, text = await self.post(command)
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(text)['ok'])
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')
        self.assertIsNone(self.endpoint.routes['incoming'].voice_binding)

    async def test_control_reconnect_fences_old_instance_without_changing_audio(self):
        await self.login()
        await self.start_agent()
        old_command = await self.command(mode='Original')
        old_id = old_command['controller_id']
        await self.broker.agent.socket.close(code=1012)
        for _ in range(250):
            active = self.broker.agent
            if active is not None and active.state is not None and active.state['controller_id'] != old_id:
                break
            await asyncio.sleep(.01)
        else:
            self.fail('fresh control instance not established')
        self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')
        status, _ = await self.post(old_command)
        self.assertEqual(status, 409)
        status, text = await self.post(await self.command(mode='Original'))
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(text)['ok'])

    async def test_expired_broker_snapshot_allows_only_explicit_stop(self):
        await self.login()
        await self.start_agent()
        command = await self.command(mode='Original')
        self.broker.agent.state_time -= 5
        status, _ = await self.post(command)
        self.assertEqual(status, 409)
        status, text = await self.post({**command, 'mode': 'Muted', 'command_id': secrets.token_hex(16)})
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(text)['ok'])

    async def test_agent_channel_rejects_browser_credentials_and_duplicate_owner(self):
        for headers, expected in (({'Authorization': 'Bearer ' + OPERATOR_TOKEN}, 401),
                ({'Authorization': 'Bearer ' + AGENT_TOKEN, 'Origin': ORIGIN}, 403),
                ({'Authorization': 'Bearer ' + AGENT_TOKEN, 'Cookie': 'x=y'}, 403)):
            async with self.client.get(self.server.make_url('/r02/agent'), headers=headers) as response:
                self.assertEqual(response.status, expected)
        await self.start_agent()
        async with self.client.get(self.server.make_url('/r02/agent'), headers={'Authorization': 'Bearer ' + AGENT_TOKEN}) as response:
            self.assertEqual(response.status, 409)

    async def test_lost_native_ack_is_unknown_and_never_automatically_replayed(self):
        await self.login()
        controller = EndpointController(self.endpoint)
        async with self.client.ws_connect(self.server.make_url('/r02/agent'), headers={'Authorization': 'Bearer ' + AGENT_TOKEN}) as socket:
            await socket.send_json({'type': 'state', 'state': controller.view()})
            for _ in range(100):
                if self.broker.agent.state is not None:
                    break
                await asyncio.sleep(.005)
            task = asyncio.create_task(self.post(await self.command(mode='Original')))
            message = await socket.receive_json(timeout=1)
            self.assertEqual(message['type'], 'command')
            status, text = await asyncio.wait_for(task, timeout=3)
            self.assertEqual(status, 504)
            self.assertIn('outcome_unknown', text)
            self.assertEqual(self.broker.agent.pending, {})
            with self.assertRaises(TimeoutError):
                await socket.receive_json(timeout=.05)
            self.assertEqual(self.endpoint.routes['incoming'].session.mode, 'Muted')

    async def test_native_disconnect_cancels_pending_without_claiming_rejection(self):
        await self.login()
        controller = EndpointController(self.endpoint)
        socket = await self.client.ws_connect(self.server.make_url('/r02/agent'), headers={'Authorization': 'Bearer ' + AGENT_TOKEN})
        await socket.send_json({'type': 'state', 'state': controller.view()})
        for _ in range(100):
            if self.broker.agent.state is not None:
                break
            await asyncio.sleep(.005)
        task = asyncio.create_task(self.post(await self.command(mode='Original')))
        await socket.receive_json(timeout=1)
        await socket.close()
        status, text = await asyncio.wait_for(task, timeout=1)
        self.assertEqual(status, 503)
        self.assertIn('outcome_unknown', text)
        self.assertIsNone(self.broker.agent)

    async def test_logout_invalidates_cookie_without_changing_audio(self):
        await self.login()
        async with self.client.post(self.server.make_url('/r02/api/logout'), headers=self.headers, json={}) as response:
            self.assertEqual(response.status, 200)
        async with self.client.get(self.server.make_url('/r02/api/state'), headers=self.headers) as response:
            self.assertEqual(response.status, 401)
        self.assertEqual(self.endpoint.routes['outgoing'].session.mode, 'Original')


class BrokerSourceTests(unittest.TestCase):
    def test_public_projection_returns_independent_route_snapshots(self):
        ep = endpoint()
        try:
            raw = EndpointController(ep).view()
            raw["routes"]["incoming"]["permitted_speakers"] = ["participant-a"]
            first = public_view(raw)
            second = public_view(raw)
            first["routes"]["incoming"]["permitted_speakers"].append("participant-b")
            first["routes"]["outgoing"]["mode"] = "Muted"
            self.assertEqual(second, raw)
            self.assertEqual(raw["routes"]["incoming"]["permitted_speakers"], ["participant-a"])
            self.assertEqual(raw["routes"]["outgoing"]["mode"], "Original")
        finally:
            ep.stop()
            ep.join()

    def test_strict_public_projection_rejects_private_or_unbounded_state(self):
        ep = endpoint()
        try:
            value = EndpointController(ep).view()
            self.assertEqual(public_view(value), value)
            for mutant in ({**value, 'token': 'PRIVATE'}, {**value, 'actual_end_to_end_latency_ms': 100},
                    {**value, 'voice_similarity_validated': True}):
                with self.assertRaises(ValueError):
                    public_view(mutant)
            value['routes']['incoming']['permitted_speakers'] = ['a'] * 65
            with self.assertRaises(ValueError):
                public_view(value)
        finally:
            ep.stop(); ep.join()

    def test_enrollment_duration_rejects_huge_integers_as_invalid_values(self):
        ep = endpoint()
        try:
            value = EndpointController(ep).view()
            row = value["routes"]["incoming"]
            for key in ("enrollment_buffered_seconds", "enrollment_voiced_seconds"):
                for number in (10**400, -10**400, float("nan"), float("inf"), -1, 16, True, "1"):
                    with self.subTest(key=key, number=number):
                        row[key] = number
                        with self.assertRaises(ValueError):
                            public_view(value)
                for number in (None, 0, 0.5, 15):
                    row[key] = number
                    self.assertEqual(public_view(value)["routes"]["incoming"][key], number)
        finally:
            ep.stop(); ep.join()

    def test_control_tokens_must_differ_from_each_other_and_audio_tokens(self):
        for native, browser in ((AGENT_TOKEN, AGENT_TOKEN), ('C' * 40, 'D' * 40)):
            with self.assertRaises(ValueError):
                create_app('ws://127.0.0.1:8766/v2/stream', 'C' * 40, 'D' * 40,
                    control={'origin': ORIGIN, 'agent_token': native, 'operator_token': browser})

    def test_urls_have_tls_exact_path_and_no_embedded_credential(self):
        for value in ('http://remote.invalid', 'https://a:b@remote.invalid', 'https://remote.invalid/', 'https://remote.invalid?q=x'):
            with self.assertRaises(ValueError):
                validate_origin(value)
        for value in ('ws://remote.invalid/r02/agent', 'wss://remote.invalid/r02/agent?token=x',
                      'wss://a:b@remote.invalid/r02/agent', 'wss://remote.invalid/v2/stream'):
            with self.assertRaises(ValueError):
                validate_control_url(value)

    def test_deactivated_native_controller_cannot_apply_queued_old_command(self):
        ep = endpoint()
        try:
            controller = EndpointController(ep)
            value = controller.view()
            controller.deactivate()
            with self.assertRaises(ControlError):
                controller.apply({'version': 1, 'controller_id': value['controller_id'],
                    'command_id': secrets.token_hex(16), 'direction': 'incoming', 'operation': 'set_mode', 'mode': 'Muted'})
            with self.assertRaises(ControlError):
                controller.view()
            self.assertEqual(ep.routes['outgoing'].session.mode, 'Original')
        finally:
            ep.stop(); ep.join()

    def test_control_start_failure_reaps_same_audio_instance_and_local_stop_precedes_network(self):
        calls = []
        class FakeEndpoint:
            def start(self): calls.append('audio_start')
            def stop(self): calls.append('audio_stop')
            def join(self): calls.append('audio_join')
        class BrokenControl:
            def start(self): calls.append('control_start'); raise RuntimeError('fixture failure')
            def stop(self): calls.append('control_stop')
            def join(self): calls.append('control_join')
        ep = FakeEndpoint()
        received = []
        def factory(value): received.append(value); return BrokenControl()
        owner = EndpointControlLifecycle(ep, factory)
        with self.assertRaises(RuntimeError): owner.start()
        self.assertEqual(received, [ep])
        self.assertEqual(calls, ['audio_start', 'control_start', 'audio_stop', 'control_stop', 'audio_join', 'control_join'])
        owner.stop()
        self.assertEqual(len(calls), 6)
        with self.assertRaises(RuntimeError): owner.start()


if __name__ == '__main__':
    unittest.main()
