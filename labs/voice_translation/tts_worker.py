"""Isolated resident TTS service; CUDA_VISIBLE_DEVICES selects one physical GPU.

Use a separate pinned environment from ASR. A fixed approved voice is configured
locally; incoming audio never becomes a reference voice through this endpoint.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hmac
import json
import os
from pathlib import Path
import ssl
import threading

from aiohttp import web

from .audio import PCMFrame
from .backends import TTS_TYPES
from .worker import ModelSlot


class TTSService:
    def __init__(self, voices, token):
        if not isinstance(token, str) or not 32 <= len(token) <= 4096:
            raise ValueError('TTS token required')
        self.voices, self.token = voices, token
        self.active = 0
        self.slot = ModelSlot()

    def authorize(self, request):
        if not hmac.compare_digest(request.headers.get('Authorization', '').encode(),
                                   ('Bearer '+self.token).encode()):
            raise web.HTTPUnauthorized()
        if request.headers.get('Origin'):
            raise web.HTTPForbidden()

    async def capabilities(self, request):
        self.authorize(request)
        return web.json_response({'schema': 'emergmesh.voice.tts.v2',
            'languages': {language: {'backend': type(voice).__name__, 'streaming': voice.streaming,
                                     'prosody_controls': voice.prosody_controls,
                                     'model_revision': getattr(voice, 'model_revision', None)}
                          for language, voice in self.voices.items()},
            'identity_transfer_from_input': False, 'full_prosody_transfer_validated': False})

    async def synthesize(self, request):
        self.authorize(request)
        try:
            data = await request.json()
        except (ValueError, UnicodeDecodeError):
            raise web.HTTPBadRequest(text='invalid JSON')
        if (not isinstance(data, dict) or set(data) != {'text', 'language', 'prosody'} or
                not isinstance(data['text'], str) or not 1 <= len(data['text']) <= 4000 or
                not isinstance(data['language'], str) or data['language'] not in self.voices or
                not isinstance(data['prosody'], dict)):
            raise web.HTTPBadRequest(text='invalid TTS request')
        if data['prosody'].get('speaker_embedding') is not None or data['prosody'].get('voice_reference') is not None:
            raise web.HTTPBadRequest(text='input voice identity is not accepted')
        if self.active >= 2:
            raise web.HTTPServiceUnavailable(text='TTS capacity reached')
        self.active += 1
        queue = asyncio.Queue(4)
        stop = threading.Event()
        loop = asyncio.get_running_loop()
        response = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store'})
        task = None
        def push(value):
            if stop.is_set():
                return False
            future = asyncio.run_coroutine_threadsafe(queue.put(value), loop)
            try:
                future.result(timeout=3)
                return True
            except Exception:
                future.cancel()
                stop.set()
                return False
        def produce():
            try:
                if stop.is_set():
                    return
                duration = 0.
                for part in self.voices[data['language']].synthesize(data['text'], data['language'], data['prosody']):
                    if stop.is_set():
                        return
                    frame = PCMFrame(part.pcm, part.sample_rate, part.channels, 0, 0.)
                    duration += frame.duration_s
                    if duration > 30:
                        raise ValueError('TTS duration limit')
                    step = (frame.sample_rate//50)*frame.channels*2
                    for pos in range(0, len(frame.pcm), step):
                        event = {'type': 'audio', 'sample_rate': frame.sample_rate,
                                 'channels': frame.channels,
                                 'pcm': base64.b64encode(frame.pcm[pos:pos+step]).decode('ascii')}
                        if not push(event):
                            return
                push({'type': 'done'})
            except Exception as error:
                push({'type': 'error', 'error_type': type(error).__name__})
        try:
            await response.prepare(request)
            task = asyncio.create_task(self.slot.call(produce, admit=lambda: not stop.is_set()))
            while not stop.is_set():
                try:
                    event = await asyncio.wait_for(queue.get(), .25)
                except asyncio.TimeoutError:
                    if task.done() and queue.empty():
                        break
                    continue
                await response.write(json.dumps(event, allow_nan=False).encode()+b'\n')
                if event['type'] in ('done', 'error'):
                    break
            await response.write_eof()
        except (ConnectionError, asyncio.CancelledError):
            stop.set()
            raise
        finally:
            stop.set()
            if task:
                await asyncio.shield(task)
            self.active -= 1
        return response


def create_app(voices, token):
    service = TTSService(voices, token)
    app = web.Application(client_max_size=32768)
    app.router.add_get('/v2/capabilities', service.capabilities)
    app.router.add_post('/v2/synthesize', service.synthesize)
    return app


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--config', required=True)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=8767)
    p.add_argument('--cert')
    p.add_argument('--key')
    a = p.parse_args()
    context = None
    if a.cert and a.key:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(a.cert, a.key)
    if a.host not in ('127.0.0.1', '::1', 'localhost') and context is None:
        p.error('non-loopback TTS requires TLS')
    config = json.loads(Path(a.config).read_text(encoding='utf-8'))
    if config.get('schema') != 'emergmesh.voice.tts.v2':
        p.error('unsupported TTS config schema')
    cache, voices = {}, {}
    for language, entry in config['voices'].items():
        kind = entry['backend']
        if kind not in TTS_TYPES or kind == 'remote':
            p.error('TTS service requires a local backend')
        key = json.dumps(entry, sort_keys=True)
        if key not in cache:
            cache[key] = TTS_TYPES[kind](entry)
        voice = cache[key]
        if language not in voice.languages:
            p.error('TTS language unsupported')
        voices[language] = voice
    web.run_app(create_app(voices, os.environ.get('EMERGMESH_TTS_TOKEN', '')),
                host=a.host, port=a.port, ssl_context=context, access_log=None)


if __name__ == '__main__':
    main()
