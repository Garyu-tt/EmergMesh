"""Outbound control connection attached to one existing native Endpoint.

This client creates no second audio runtime. Closing/reconnecting its control
socket never grants a voice, resumes a route, or changes the local mute button.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import ssl
import threading
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, ClientWSTimeout, WSMsgType

from .control_broker import MAX_MESSAGE, PREFIX, _credential, _identifier, _unique_json_object
from .endpoint_control import ControlError, EndpointController


def validate_control_url(value):
    parsed = urlsplit(value)
    local = parsed.hostname in ("127.0.0.1", "::1", "localhost")
    if (parsed.scheme not in ("ws", "wss") or not parsed.hostname
            or (parsed.scheme != "wss" and not local) or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment or parsed.path != PREFIX + "/agent"):
        raise ValueError("verified WSS control URL required (WS only on loopback)")
    _ = parsed.port
    return value


class ControlAgent:
    def __init__(self, endpoint, url, token, *, ca_file=None):
        self.endpoint = endpoint
        self.url = validate_control_url(url)
        self.token = _credential(token)
        self.ssl = ssl.create_default_context(cafile=ca_file)
        self._thread = None
        self._loop = None
        self._stop = None
        self._stopping = threading.Event()
        self._state_lock = threading.Lock()
        self.state = "not_started"

    def _status(self, value):
        with self._state_lock:
            self.state = value

    def start(self):
        if self._thread is not None or self._stopping.is_set():
            raise RuntimeError("control client has already been used")
        self._thread = threading.Thread(target=lambda: asyncio.run(self.run()), name="EmergMeshControl", daemon=True)
        self._thread.start()

    def stop(self):
        self._stopping.set()
        if self._loop is not None and self._stop is not None:
            try:
                self._loop.call_soon_threadsafe(self._stop.set)
            except RuntimeError:
                pass  # The owned loop has already completed.

    def join(self, timeout=3):
        if self._thread is not None:
            self._thread.join(timeout)
        return self._thread is None or not self._thread.is_alive()

    async def _connection(self, socket):
        # A new controller instance on every control connection fences delayed
        # commands from the previous broker view, without changing audio state.
        controller = EndpointController(self.endpoint)
        # Serialize capture/apply AND send. Ordering only the socket writes is
        # insufficient: an older view captured in a worker thread could resume
        # after a command ACK and falsely replace Original with an old Muted view.
        operation_lock = asyncio.Lock()
        async def send(value):
            async with asyncio.timeout(1):
                await socket.send_json(value)
        async def publish():
            while not self._stop.is_set():
                async with operation_lock:
                    state = await asyncio.to_thread(controller.view)
                    await send({"type": "state", "state": state})
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=.5)
                except TimeoutError:
                    continue
        async def commands():
            async for message in socket:
                if message.type != WSMsgType.TEXT:
                    break
                try:
                    value = json.loads(message.data, object_pairs_hook=_unique_json_object)
                    if type(value) is not dict or set(value) != {"type", "command"} or value["type"] != "command":
                        raise ValueError()
                    command = value["command"]
                    if type(command) is not dict:
                        raise ValueError()
                    command_id = command.get("command_id")
                    if not _identifier(command_id):
                        raise ValueError()
                except (ValueError, TypeError, RecursionError):
                    await socket.close(code=1008, message=b"invalid control protocol")
                    return
                async with operation_lock:
                    try:
                        result = await asyncio.to_thread(controller.apply, command)
                        response = {"ok": True, "applied_locally": True,
                                    "remote_completion_confirmed": False, "state": result["state"]}
                    except ControlError:
                        response = {"ok": False, "error": "invalid_control"}
                    except Exception:
                        response = {"ok": False, "error": "native_control_failed"}
                    await send({"type": "result", "command_id": command_id, "result": response})
        tasks = [asyncio.create_task(publish()), asyncio.create_task(commands()),
                 asyncio.create_task(self._stop.wait())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            # Deactivation takes the same controller lock as apply(). An
            # already executing operation has an unknown remote outcome, but a
            # queued old operation cannot execute after this fence completes.
            controller.deactivate()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await socket.close()

    async def run(self):
        self._loop, self._stop = asyncio.get_running_loop(), asyncio.Event()
        try:
            async with ClientSession(timeout=ClientTimeout(total=None, sock_connect=5)) as client:
                while not self._stopping.is_set() and not self._stop.is_set():
                    try:
                        self._status("connecting")
                        async with asyncio.timeout(6):
                            socket = await client.ws_connect(self.url,
                                headers={"Authorization": "Bearer " + self.token}, ssl=self.ssl,
                                heartbeat=5, compress=0, max_msg_size=MAX_MESSAGE,
                                timeout=ClientWSTimeout(ws_close=1))
                        async with socket:
                            self._status("connected")
                            await self._connection(socket)
                    except Exception:
                        self._status("disconnected")
                    if not self._stop.is_set() and not self._stopping.is_set():
                        try:
                            await asyncio.wait_for(self._stop.wait(), timeout=1)
                        except TimeoutError:
                            pass
        finally:
            self._status("stopped")
            self._stop = self._loop = None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="existing private audio route configuration")
    parser.add_argument("--control-url", required=True)
    parser.add_argument("--control-token-env", default="EMERGMESH_CONTROL_AGENT_TOKEN")
    parser.add_argument("--control-ca-file", type=Path)
    args = parser.parse_args(argv)
    from .endpoint import run_gui
    initial = json.loads(args.config.read_text(encoding="utf-8"))
    token = _credential(os.environ.get(args.control_token_env, ""))
    url = validate_control_url(args.control_url)
    ca = str(args.control_ca_file) if args.control_ca_file else None
    # The existing local Start and Esc controls remain available. No automatic
    # device opening or enrollment is introduced by this entry point.
    run_gui(initial, control_factory=lambda endpoint: ControlAgent(endpoint, url, token, ca_file=ca))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
