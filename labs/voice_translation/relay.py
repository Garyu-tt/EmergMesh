"""Local VM relay: bounded authenticated PCM streams, independent of models.

The native endpoint retains an immediate local stop. This relay owns the live
upstream connection and never replays buffered audio after a server reconnect.
"""
from __future__ import annotations

import argparse
import asyncio
import hmac
import os
import ssl
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, ClientWSTimeout, WSMsgType, web

from .protocol import MAX_PACKET


def validate_upstream(url):
    value = urlsplit(url)
    local = value.hostname in ('127.0.0.1', '::1', 'localhost')
    if (value.scheme not in ('ws', 'wss') or not value.hostname or
            (value.scheme == 'ws' and not local) or value.username is not None or
            value.password is not None or value.query or value.fragment or value.path != '/v2/stream'):
        raise ValueError('expected wss origin /v2/stream or an authorized loopback tunnel')
    return url


class Relay:
    def __init__(self, upstream, token, upstream_token, *, ca_file=None, max_sessions=2):
        self.upstream = validate_upstream(upstream)
        if any(not isinstance(x, str) or not 32 <= len(x) <= 4096 for x in (token, upstream_token)):
            raise ValueError('separate local and upstream tokens are required')
        if hmac.compare_digest(token.encode(), upstream_token.encode()):
            raise ValueError('local and upstream tokens must differ')
        self.token, self.upstream_token = token, upstream_token
        self.ssl = ssl.create_default_context(cafile=ca_file)
        self.sessions, self.max_sessions = 0, max_sessions
        self.stopping = False
        self.websockets = set()

    async def shutdown(self, _app=None):
        # aiohttp waits for handlers after on_shutdown. Wake both forwarding
        # loops before that wait instead of leaving live audio sessions open
        # until the server's general graceful-shutdown timeout.
        self.stopping = True
        await asyncio.gather(*(socket.close(
            code=1012, message=b'relay restarting; start a fresh epoch')
            for socket in tuple(self.websockets)), return_exceptions=True)

    async def health(self, request):
        return web.json_response({'service': 'EmergMesh local audio relay',
                                  'active_sessions': self.sessions,
                                  'gpu_readiness': 'checked_when_session_connects',
                                  'real_audio_acceptance': False})

    async def connect(self, request):
        supplied = request.headers.get('Authorization', '')
        if not hmac.compare_digest(supplied.encode(), ('Bearer '+self.token).encode()):
            raise web.HTTPUnauthorized()
        if request.headers.get('Origin'):
            raise web.HTTPForbidden()
        codec = request.query.get('codec', 'pcm_s16le')
        if set(request.query) - {'codec'} or codec not in ('pcm_s16le', 'opus'):
            raise web.HTTPBadRequest(text='unsupported codec')
        if self.stopping:
            raise web.HTTPServiceUnavailable(text='relay is stopping')
        if self.sessions >= self.max_sessions:
            raise web.HTTPServiceUnavailable(text='session capacity reached')
        self.sessions += 1
        tasks = []
        upstream = None
        downstream = web.WebSocketResponse(max_msg_size=MAX_PACKET, heartbeat=15, timeout=1, compress=False)
        try:
            async with ClientSession(timeout=ClientTimeout(total=None, sock_connect=5)) as client:
                try:
                    upstream = await asyncio.wait_for(client.ws_connect(
                        self.upstream + '?codec=' + codec,
                        headers={'Authorization': 'Bearer '+self.upstream_token},
                        ssl=self.ssl, heartbeat=15, max_msg_size=MAX_PACKET, compress=0,
                        timeout=ClientWSTimeout(ws_close=1)), timeout=5)
                except Exception:
                    raise web.HTTPServiceUnavailable(text='GPU service unavailable') from None
                async with upstream:
                    # A connection attempt may have completed while shutdown
                    # was already closing the established sessions.
                    if self.stopping:
                        raise web.HTTPServiceUnavailable(text='relay is stopping')
                    self.websockets.add(upstream)
                    await downstream.prepare(request)
                    self.websockets.add(downstream)
                    if self.stopping:
                        await downstream.close(code=1012, message=b'relay is stopping')
                        return downstream
                    async def copy(source, destination):
                        async for message in source:
                            if message.type == WSMsgType.BINARY:
                                await destination.send_bytes(message.data)
                            elif message.type == WSMsgType.TEXT:
                                await destination.send_str(message.data)
                            else:
                                break
                    tasks = [asyncio.create_task(copy(downstream, upstream)),
                             asyncio.create_task(copy(upstream, downstream))]
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            if downstream.prepared and not downstream.closed:
                await downstream.close(code=1012, message=b'upstream session ended; start a fresh epoch')
            self.websockets.discard(downstream)
            if upstream is not None:
                self.websockets.discard(upstream)
            self.sessions -= 1
        return downstream


def create_app(upstream, token, upstream_token, *, control=None, **kwargs):
    relay = Relay(upstream, token, upstream_token, **kwargs)
    app = web.Application(client_max_size=MAX_PACKET)
    app.router.add_get('/healthz', relay.health)
    app.router.add_get('/v2/stream', relay.connect)
    app.on_shutdown.append(relay.shutdown)
    if control is not None:
        from .control_broker import install_control_routes
        if type(control) is not dict or set(control) != {"origin", "agent_token", "operator_token"}:
            raise ValueError('explicit browser and native control configuration required')
        for value in (control['agent_token'], control['operator_token']):
            if not isinstance(value, str) or any(hmac.compare_digest(value.encode(), other.encode())
                                               for other in (token, upstream_token)):
                raise ValueError('control credentials must differ from audio credentials')
        install_control_routes(app, **control)
    return app


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--upstream', required=True)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=8765)
    p.add_argument('--ca-file')
    p.add_argument('--cert')
    p.add_argument('--key')
    p.add_argument('--control-origin', help='enable the optional operator page at this exact HTTPS origin')
    a = p.parse_args()
    context = None
    if a.cert and a.key:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(a.cert, a.key)
    if a.host not in ('127.0.0.1', '::1', 'localhost') and context is None:
        p.error('non-loopback relay requires TLS or an authorized SSH tunnel')
    control = None
    if a.control_origin:
        control = dict(origin=a.control_origin,
                       agent_token=os.environ.get('EMERGMESH_CONTROL_AGENT_TOKEN', ''),
                       operator_token=os.environ.get('EMERGMESH_CONTROL_OPERATOR_TOKEN', ''))
    app = create_app(a.upstream, os.environ.get('EMERGMESH_VOICE_TOKEN', ''),
                     os.environ.get('EMERGMESH_GPU_TOKEN', ''), ca_file=a.ca_file, control=control)
    web.run_app(app, host=a.host, port=a.port, ssl_context=context, access_log=None)


if __name__ == '__main__':
    main()
