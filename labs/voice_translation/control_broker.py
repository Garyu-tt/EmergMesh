"""Optional VM control plane for the existing native Endpoint instance.

Audio and model credentials never enter this protocol. Browser sessions and the
single outbound native agent use different credentials. A broker acknowledgement
means only that the native controller accepted a command, not that audio played.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
import hmac
import json
import math
from pathlib import Path
import re
import secrets
import time
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web


COOKIE = "__Host-emergmesh_control"
MAX_MESSAGE = 16384
MAX_BODY = 4096
MAX_PENDING = 8
MAX_SESSIONS = 4
SESSION_SECONDS = 8 * 3600
STATE_MAX_AGE = 2.0
COMMAND_TIMEOUT = 2.0
PREFIX = "/r02"
HEX_ID = re.compile(r"[0-9a-f]{32}")
SPEAKER_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")


def _header_matches(supplied: str, expected: str) -> bool:
    # aiohttp may expose malformed header octets as surrogate-escaped text.
    # All control credentials are ASCII; reject before constant-time comparison.
    return supplied.isascii() and hmac.compare_digest(supplied, expected)


def _credential(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,256}", value):
        raise ValueError("a separate 32-256 character control credential is required")
    return value


def validate_origin(value):
    parsed = urlsplit(value)
    local = parsed.hostname in ("127.0.0.1", "::1", "localhost")
    if (parsed.scheme not in ("https", "http") or not parsed.hostname
            or (parsed.scheme != "https" and not local) or parsed.username is not None
            or parsed.password is not None or parsed.path or parsed.query or parsed.fragment):
        raise ValueError("an exact HTTPS control origin is required (HTTP only on loopback)")
    # Accessing port also rejects malformed port strings before binding a server.
    _ = parsed.port
    return value


def _unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate control JSON key")
        result[key] = value
    return result


def _reject_json_constant(value):
    raise ValueError("nonfinite control JSON number")


def _finite_json_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("nonfinite control JSON number")
    return number


def _control_json_loads(data):
    return json.loads(data, object_pairs_hook=_unique_json_object,
                      parse_constant=_reject_json_constant, parse_float=_finite_json_float)


def _identifier(value):
    return isinstance(value, str) and HEX_ID.fullmatch(value) is not None


def public_view(value):
    """Strictly project the native controller schema; never forward raw state."""
    keys = {"version", "controller_id", "view_id", "view_valid_for_ms", "routes",
            "audio_device_or_network_ownership_changed", "actual_end_to_end_latency_ms",
            "voice_similarity_validated"}
    if (type(value) is not dict or set(value) != keys or type(value["version"]) is not int
            or value["version"] != 1 or not _identifier(value["controller_id"])
            or not _identifier(value["view_id"]) or type(value["view_valid_for_ms"]) is not int
            or not 100 <= value["view_valid_for_ms"] <= 5000 or type(value["routes"]) is not dict
            or not value["routes"] or set(value["routes"]) - {"incoming", "outgoing"}
            or value["audio_device_or_network_ownership_changed"] is not False
            or value["actual_end_to_end_latency_ms"] is not None
            or value["voice_similarity_validated"] is not False):
        raise ValueError("invalid public controller view")
    row_keys = {"mode", "epoch", "connected", "closed", "source_language", "target_language",
                "identity_required", "voice_state", "speaker_id", "permitted_speakers",
                "withdrawal_status", "can_enroll", "enrollment_buffered_seconds",
                "enrollment_voiced_seconds"}
    rows = {}
    for name, row in value["routes"].items():
        if type(row) is not dict or set(row) != row_keys:
            raise ValueError("invalid public route")
        if (row["mode"] not in ("Original", "Translated", "Muted")
                or type(row["epoch"]) is not int or not 0 <= row["epoch"] < 2**63
                or any(type(row[k]) is not bool for k in ("connected", "closed", "identity_required", "can_enroll"))
                or row["source_language"] not in ("auto", "ru", "uk", "en")
                or row["target_language"] not in ("ru", "uk", "en")
                or row["voice_state"] not in ("baseline", "awaiting_consent", "enrolling", "ready", "revoked",
                    "expired", "recycle_required", "backend_unavailable", "denied", "unknown")
                or row["withdrawal_status"] not in ("pending_server_ack", "server_confirmed_or_reported", "not_requested")):
            raise ValueError("invalid public route values")
        participants = row["permitted_speakers"]
        if (type(participants) is not list or len(participants) > 64
                or any(not isinstance(x, str) or not SPEAKER_ID.fullmatch(x) for x in participants)
                or (row["speaker_id"] is not None and (not isinstance(row["speaker_id"], str)
                    or not SPEAKER_ID.fullmatch(row["speaker_id"])))):
            raise ValueError("invalid public participants")
        for key in ("enrollment_buffered_seconds", "enrollment_voiced_seconds"):
            number = row[key]
            if number is not None and (type(number) not in (float, int)
                    or not 0 <= number <= 15):
                raise ValueError("invalid enrollment duration")
        rows[name] = {**row, "permitted_speakers": list(participants)}
    return {**value, "routes": rows}


@dataclass
class BrowserSession:
    csrf: str
    expires: float


class AgentConnection:
    def __init__(self, socket):
        self.socket = socket
        self.state = None
        self.state_time = None
        self.pending = {}


class ControlBroker:
    def __init__(self, *, origin, agent_token, operator_token, clock=time.monotonic):
        self.origin = validate_origin(origin)
        self.agent_token = _credential(agent_token)
        self.operator_token = _credential(operator_token)
        if hmac.compare_digest(self.agent_token, self.operator_token):
            raise ValueError("browser and native credentials must differ")
        self.clock = clock
        self.sessions = OrderedDict()
        self.agent = None
        self.stopping = False
        self.login_budget = 10.0
        self.login_budget_time = clock()

    def _origin(self, request):
        if request.headers.get("Origin") != self.origin:
            raise web.HTTPForbidden(text="same_origin_required")

    def _session(self, request, *, change=False):
        now = self.clock()
        for key, session in tuple(self.sessions.items()):
            if now >= session.expires:
                self.sessions.pop(key, None)
        key = request.cookies.get(COOKIE, "")
        session = self.sessions.get(key)
        if session is None:
            raise web.HTTPUnauthorized(text="operator_login_required")
        if change:
            self._origin(request)
            supplied = request.headers.get("X-EmergMesh-CSRF", "")
            if not _header_matches(supplied, session.csrf):
                raise web.HTTPForbidden(text="csrf_required")
        return session

    @staticmethod
    async def _json(request):
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType(text="json_required")
        data = bytearray()
        async for part in request.content.iter_chunked(1024):
            data.extend(part)
            if len(data) > MAX_BODY:
                raise web.HTTPRequestEntityTooLarge(max_size=MAX_BODY, actual_size=len(data))
        try:
            # Network JSON is UTF-8; json.loads(bytes) also accepts UTF-16/32.
            value = _control_json_loads(data.decode("utf-8"))
            if type(value) is not dict:
                raise ValueError()
            return value
        except (ValueError, UnicodeError, RecursionError):
            raise web.HTTPBadRequest(text="invalid_json") from None

    async def page(self, request):
        return web.Response(text=Path(__file__).with_name("control_page.html").read_text(encoding="utf-8"),
                            content_type="text/html")

    async def script(self, request):
        return web.Response(text=Path(__file__).with_name("control_page.js").read_text(encoding="utf-8"),
                            content_type="application/javascript")

    async def stylesheet(self, request):
        return web.Response(text=Path(__file__).with_name("control_page.css").read_text(encoding="utf-8"),
                            content_type="text/css")

    async def login(self, request):
        self._origin(request)
        now = self.clock()
        self.login_budget = min(10., self.login_budget + max(0., now - self.login_budget_time) / 12.)
        self.login_budget_time = now
        if self.login_budget < 1:
            raise web.HTTPTooManyRequests(text="login_rate_limited")
        self.login_budget -= 1
        value = await self._json(request)
        supplied = value.get("access_code")
        if (set(value) != {"access_code"} or not isinstance(supplied, str)
                or not re.fullmatch(r"[A-Za-z0-9_-]{32,256}", supplied)
                or not hmac.compare_digest(supplied.encode(), self.operator_token.encode())):
            raise web.HTTPUnauthorized(text="login_failed")
        # A successful login never resumes or activates an audio route.
        key, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        self.sessions[key] = BrowserSession(csrf, now + SESSION_SECONDS)
        while len(self.sessions) > MAX_SESSIONS:
            self.sessions.popitem(last=False)
        response = web.json_response({"authenticated": True, "csrf": csrf})
        response.set_cookie(COOKIE, key, max_age=SESSION_SECONDS, secure=True,
                            httponly=True, samesite="Strict", path="/")
        return response

    async def session(self, request):
        session = self._session(request)
        return web.json_response({"authenticated": True, "csrf": session.csrf})

    async def logout(self, request):
        self._session(request, change=True)
        self.sessions.pop(request.cookies.get(COOKIE), None)
        response = web.json_response({"authenticated": False})
        response.del_cookie(COOKIE, path="/", secure=True, httponly=True, samesite="Strict")
        return response

    async def state(self, request):
        self._session(request)
        connection = self.agent
        active = connection is not None and connection.state is not None and not connection.socket.closed
        age = max(0., self.clock() - connection.state_time) if active else None
        return web.json_response({"agent_connected": bool(active),
            "fresh": bool(active and age <= STATE_MAX_AGE), "state_age_ms": round(age * 1000) if active else None,
            "state": connection.state if active else None})

    async def command(self, request):
        self._session(request, change=True)
        command = await self._json(request)
        # Body reads yield to logout, expiry and session eviction. Revalidate
        # before admitting a command to the native connection.
        self._session(request, change=True)
        connection = self.agent
        if connection is None or connection.state is None or connection.socket.closed or self.stopping:
            raise web.HTTPServiceUnavailable(text="native_endpoint_unavailable")
        if not _identifier(command.get("command_id")) or command.get("controller_id") != connection.state["controller_id"]:
            raise web.HTTPConflict(text="endpoint_instance_changed")
        is_stop = command.get("operation") == "revoke_voice" or (
            command.get("operation") == "set_mode" and command.get("mode") == "Muted")
        if not is_stop and self.clock() - connection.state_time > STATE_MAX_AGE:
            raise web.HTTPConflict(text="fresh_endpoint_view_required")
        command_id = command["command_id"]
        if command_id in connection.pending or len(connection.pending) >= MAX_PENDING:
            raise web.HTTPConflict(text="control_capacity_reached")
        future = asyncio.get_running_loop().create_future()
        connection.pending[command_id] = future
        try:
            async with asyncio.timeout(COMMAND_TIMEOUT):
                await connection.socket.send_json({"type": "command", "command": command})
                result = await future
            return web.json_response(result)
        except TimeoutError:
            # The command may have reached the native instance. Never retry it
            # automatically, claim rejection, or claim that playback stopped.
            raise web.HTTPGatewayTimeout(text="control_outcome_unknown_refresh_state") from None
        except ConnectionError:
            raise web.HTTPServiceUnavailable(text="control_disconnected_outcome_unknown") from None
        finally:
            connection.pending.pop(command_id, None)
            if not future.done():
                future.cancel()

    async def native(self, request):
        supplied = request.headers.get("Authorization", "")
        if not _header_matches(supplied, "Bearer " + self.agent_token):
            raise web.HTTPUnauthorized()
        if request.headers.get("Origin") or request.headers.get("Cookie"):
            raise web.HTTPForbidden(text="native_channel_only")
        if self.stopping or self.agent is not None:
            raise web.HTTPConflict(text="native_endpoint_already_connected_or_stopping")
        socket = web.WebSocketResponse(max_msg_size=MAX_MESSAGE, heartbeat=5, timeout=1, compress=False)
        connection = AgentConnection(socket)
        self.agent = connection  # Reserve synchronously before prepare awaits.
        try:
            await socket.prepare(request)
            async for message in socket:
                if message.type != WSMsgType.TEXT:
                    break
                try:
                    value = _control_json_loads(message.data)
                    if type(value) is not dict:
                        raise ValueError()
                    if value.get("type") == "state" and set(value) == {"type", "state"}:
                        state = public_view(value["state"])
                        if connection.state is not None and state["controller_id"] != connection.state["controller_id"]:
                            raise ValueError()
                        connection.state, connection.state_time = state, self.clock()
                    elif value.get("type") == "result" and set(value) == {"type", "command_id", "result"}:
                        result, command_id = value["result"], value["command_id"]
                        if not _identifier(command_id) or type(result) is not dict:
                            raise ValueError()
                        if set(result) == {"ok", "error"} and result["ok"] is False:
                            if result["error"] not in ("invalid_control", "native_control_failed"):
                                raise ValueError()
                            answer = result
                        elif set(result) == {"ok", "applied_locally", "remote_completion_confirmed", "state"} \
                                and result["ok"] is True and result["applied_locally"] is True \
                                and result["remote_completion_confirmed"] is False:
                            state = public_view(result["state"])
                            if connection.state is None or state["controller_id"] != connection.state["controller_id"]:
                                raise ValueError()
                            connection.state, connection.state_time = state, self.clock()
                            answer = {**result, "state": state}
                        else:
                            raise ValueError()
                        future = connection.pending.get(command_id)
                        if future is not None and not future.done():
                            future.set_result({"command_id": command_id, **answer})
                    else:
                        raise ValueError()
                except (ValueError, TypeError, KeyError, RecursionError):
                    await socket.close(code=1008, message=b"invalid control protocol")
                    break
        finally:
            for future in tuple(connection.pending.values()):
                if not future.done():
                    future.set_exception(ConnectionError())
            connection.pending.clear()
            if self.agent is connection:
                self.agent = None
            if socket.prepared and not socket.closed:
                await socket.close()
        return socket

    async def shutdown(self, _app=None):
        self.stopping = True
        self.sessions.clear()
        if self.agent is not None:
            await self.agent.socket.close(code=1012, message=b"control service restarting")


def _control_headers(request, response):
    if request.path.startswith(PREFIX + "/"):
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
            "form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    return response


@web.middleware
async def control_headers(request, handler):
    try:
        response = await handler(request)
    except web.HTTPException as error:
        _control_headers(request, error)
        raise
    return _control_headers(request, response)


def install_control_routes(app, **kwargs):
    broker = ControlBroker(**kwargs)
    app.middlewares.append(control_headers)
    app.router.add_get(PREFIX + "/", broker.page)
    app.router.add_get(PREFIX + "/control.js", broker.script)
    app.router.add_get(PREFIX + "/control.css", broker.stylesheet)
    app.router.add_post(PREFIX + "/api/login", broker.login)
    app.router.add_get(PREFIX + "/api/session", broker.session)
    app.router.add_post(PREFIX + "/api/logout", broker.logout)
    app.router.add_get(PREFIX + "/api/state", broker.state)
    app.router.add_post(PREFIX + "/api/command", broker.command)
    app.router.add_get(PREFIX + "/agent", broker.native)
    app.on_shutdown.append(broker.shutdown)
    return broker
