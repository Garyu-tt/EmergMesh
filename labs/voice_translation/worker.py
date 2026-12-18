"""Authenticated bounded WebSocket inference service for EmergMesh R02.

ASR/MT and TTS use separate resident executors. Cancellation fences results but
never pretends to preempt a CUDA kernel. Saturation is reported, not buffered
without limit. This service does not measure client playback latency.
"""
from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass, field
import hmac
import json
import os
from pathlib import Path
import ssl
import threading
import time
import uuid

from aiohttp import web, WSMsgType

from .audio import PCMFrame, StreamingSegmenter
from .backends import Pipeline
from .protocol import (AudioPacket, DIRECTIONS, MAX_PACKET, decode_control,
                       decode_packet, encode_packet, validate_config)
from .transport_codec import WireCodec


@dataclass
class Direction:
    epoch: int = -1
    enabled: bool = False
    source_lang: str = 'auto'
    target_lang: str = 'en'
    segmenter: StreamingSegmenter = field(default_factory=StreamingSegmenter)
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(2))
    cancelled: threading.Event = field(default_factory=threading.Event)
    output_sequence: int = 0

    def invalidate(self):
        self.cancelled.set()
        self.cancelled = threading.Event()
        self.segmenter.reset()
        self.output_sequence = 0
        while not self.queue.empty():
            self.queue.get_nowait()
            self.queue.task_done()


class ModelSlot:
    """Keep the slot held until its real thread has finished after cancellation."""
    def __init__(self):
        self.lock = asyncio.Lock()

    async def call(self, fn, *args, admit=None):
        async with self.lock:
            if admit is not None and not admit():
                return None
            task = asyncio.create_task(asyncio.to_thread(fn, *args))
            was_cancelled = False
            while not task.done():
                try:
                    await asyncio.shield(task)
                except asyncio.CancelledError:
                    # Repeated cancellation must not release a live GPU slot.
                    was_cancelled = True
                except BaseException:
                    if was_cancelled:
                        raise asyncio.CancelledError() from None
                    raise
            if was_cancelled:
                # Retrieve any model exception before propagating cancellation.
                if not task.cancelled():
                    task.exception()
                raise asyncio.CancelledError()
            return task.result()


class Worker:
    def __init__(self, pipeline, token, *, max_sessions=2, queue_deadline=2.5):
        if not isinstance(token, str) or not 32 <= len(token) <= 4096:
            raise ValueError('a 32+ character token is required')
        if type(max_sessions) is not int or not 1 <= max_sessions <= 8:
            raise ValueError('invalid session budget')
        self.pipeline, self.token = pipeline, token
        self.max_sessions, self.queue_deadline = max_sessions, queue_deadline
        self.sessions = 0
        self.asr_slot, self.tts_slot = ModelSlot(), ModelSlot()

    def authorized(self, request):
        value = request.headers.get('Authorization', '')
        return hmac.compare_digest(value.encode(), ('Bearer '+self.token).encode())

    async def health(self, request):
        return web.json_response({'service': 'EmergMesh voice R02', 'ready': True,
                                  'active_sessions': self.sessions,
                                  'real_audio_acceptance': False})

    async def capabilities(self, request):
        if not self.authorized(request):
            raise web.HTTPUnauthorized()
        return web.json_response(self.pipeline.capabilities())

    async def websocket(self, request):
        if not self.authorized(request):
            raise web.HTTPUnauthorized()
        if request.headers.get('Origin'):
            # Native endpoint / private relay, not an ambient browser credential.
            raise web.HTTPForbidden(text='browser origins are not accepted')
        if self.sessions >= self.max_sessions:
            raise web.HTTPServiceUnavailable(text='inference capacity reached')
        codec = request.query.get('codec', 'pcm_s16le')
        if set(request.query) - {'codec'} or codec not in ('pcm_s16le', 'opus'):
            raise web.HTTPBadRequest(text='unsupported codec')
        wire = WireCodec(codec)
        self.sessions += 1
        ws = web.WebSocketResponse(max_msg_size=MAX_PACKET, heartbeat=15,
                                   receive_timeout=60, timeout=1, compress=False)
        states = {d: Direction() for d in DIRECTIONS}
        consumers = []
        try:
            await ws.prepare(request)
            await ws.send_json({'type': 'ready', 'version': 2, 'session_id': uuid.uuid4().hex,
                                'codec': codec, 'capabilities': self.pipeline.capabilities()})
            consumers = [asyncio.create_task(self.consume(ws, name, state, wire))
                         for name, state in states.items()]
            async for message in ws:
                if message.type == WSMsgType.TEXT:
                    value = decode_control(message.data)
                    if value.get('type') == 'configure':
                        value = validate_config(value)
                        state = states[value['direction']]
                        if value['epoch'] <= state.epoch:
                            raise ValueError('configuration epoch did not advance')
                        caps = self.pipeline.capabilities()
                        if value['enabled']:
                            if value['target_lang'] not in caps['tts']:
                                raise ValueError('target backend unavailable')
                            pair = value['source_lang']+':'+value['target_lang']
                            if value['source_lang'] not in ('auto', value['target_lang']) and pair not in caps['translation_pairs']:
                                raise ValueError('translation pair unavailable')
                        state.invalidate()
                        state.epoch = value['epoch']
                        wire.reset(value['direction'], state.epoch)
                        state.enabled = value['enabled']
                        state.source_lang, state.target_lang = value['source_lang'], value['target_lang']
                        await ws.send_json({'type': 'configured', 'direction': value['direction'],
                                            'epoch': state.epoch, 'enabled': state.enabled})
                    elif value.get('type') == 'flush' and set(value) == {'type', 'direction', 'epoch'}:
                        if value['direction'] not in states:
                            raise ValueError('invalid flush direction')
                        state = states[value['direction']]
                        if type(value['epoch']) is not int or value['epoch'] != state.epoch:
                            raise ValueError('stale flush')
                        if state.enabled:
                            for frame in state.segmenter.flush():
                                await self.enqueue(ws, value['direction'], state, frame)
                    else:
                        raise ValueError('unsupported control')
                elif message.type == WSMsgType.BINARY:
                    direction, epoch, rendered = wire.identity(message.data)
                    if epoch != states[direction].epoch or not states[direction].enabled:
                        continue
                    packet = wire.decode(message.data)
                    state = states[packet.direction]
                    if packet.rendered:
                        raise ValueError('client sent rendered audio')
                    if packet.epoch != state.epoch or not state.enabled:
                        continue  # Late capture after a local mute is inert.
                    for frame in state.segmenter.feed(packet.frame):
                        await self.enqueue(ws, packet.direction, state, frame)
                elif message.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                    break
        except (ValueError, KeyError, TypeError) as error:
            if ws.prepared and not ws.closed:
                await ws.send_json({'type': 'error', 'code': 'invalid_protocol',
                                    'detail': str(error)[:160]})
                await ws.close(code=1008, message=b'invalid protocol')
        finally:
            for state in states.values():
                state.enabled = False
                state.invalidate()
            for task in consumers:
                task.cancel()
            if consumers:
                await asyncio.gather(*consumers, return_exceptions=True)
            wire.close()
            self.sessions -= 1
        return ws

    async def enqueue(self, ws, name, state, frame):
        item = (state.epoch, state.cancelled, state.source_lang, state.target_lang,
                time.monotonic(), frame)
        try:
            state.queue.put_nowait(item)
        except asyncio.QueueFull:
            await ws.send_json({'type': 'dropped', 'direction': name, 'epoch': state.epoch,
                                'code': 'input_queue_full', 'source_start_frame': frame.source_start_frame})

    async def consume(self, ws, name, state, wire=None):
        while True:
            epoch, cancelled, source, target, queued_at, frame = await state.queue.get()
            try:
                if cancelled.is_set() or time.monotonic()-queued_at > self.queue_deadline:
                    await self.drop(ws, name, epoch, frame, 'expired_before_inference')
                    continue
                prepared = await self.asr_slot.call(
                    self.pipeline.prepare, frame, source, target,
                    admit=lambda: (not cancelled.is_set() and epoch == state.epoch and
                                   time.monotonic()-queued_at <= self.queue_deadline))
                if cancelled.is_set() or state.epoch != epoch or not prepared:
                    continue
                await ws.send_json({'type': 'segment', 'direction': name, 'epoch': epoch,
                                    'source_start_frame': frame.source_start_frame,
                                    'source_frames': frame.frames, 'source_rate': frame.sample_rate,
                                    'source_channels': frame.channels,
                                    'capture_monotonic': frame.capture_monotonic,
                                    'speech_onset_monotonic': frame.onset_monotonic,
                                    **prepared})
                await self.render(ws, name, state, epoch, cancelled, frame, prepared, queued_at, wire)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                if not ws.closed and epoch == state.epoch:
                    await ws.send_json({'type': 'error', 'direction': name, 'epoch': epoch,
                                        'code': 'inference_failed', 'error_type': type(error).__name__})
            finally:
                state.queue.task_done()

    async def drop(self, ws, name, epoch, frame, code):
        if not ws.closed:
            await ws.send_json({'type': 'dropped', 'direction': name, 'epoch': epoch,
                                'code': code, 'source_start_frame': frame.source_start_frame})

    async def render(self, ws, name, state, epoch, cancelled, source, prepared, queued_at, wire=None):
        wire = wire or WireCodec()
        queue = asyncio.Queue(4)
        loop = asyncio.get_running_loop()
        start = time.perf_counter()
        stop = threading.Event()
        model_timing = {}
        def stopped():
            return cancelled.is_set() or stop.is_set()
        def push(value):
            if stopped():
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
                if stopped():
                    return
                model_timing['start'] = time.perf_counter()
                duration = 0.
                for part in self.pipeline.synthesize(prepared):
                    if stopped():
                        break
                    # Validate a complete native TTS chunk before splitting it.
                    block = PCMFrame(part.pcm, part.sample_rate, part.channels, 0,
                                     source.capture_monotonic, source.source_start_frame,
                                     source.speech_onset_monotonic)
                    duration += block.duration_s
                    if duration > 30:
                        raise ValueError('synthesized output exceeds duration limit')
                    step = max(1, part.sample_rate // 50) * part.channels * 2
                    for pos in range(0, len(part.pcm), step):
                        if not push(('audio', part.pcm[pos:pos+step], part.sample_rate, part.channels)):
                            return
                model_timing['end'] = time.perf_counter()
                push(('done',))
            except Exception as error:
                push(('error', type(error).__name__))
        producer = asyncio.create_task(self.tts_slot.call(produce, admit=lambda: not stopped()))
        first = None
        seconds = 0.
        try:
            while not stopped() and epoch == state.epoch and not ws.closed:
                try:
                    event = await asyncio.wait_for(queue.get(), .25)
                except asyncio.TimeoutError:
                    if producer.done() and queue.empty():
                        break
                    continue
                if event[0] == 'done':
                    break
                if event[0] == 'error':
                    raise RuntimeError(event[1])
                _, pcm, rate, channels = event
                if first is None:
                    first = time.perf_counter()
                frame = PCMFrame(pcm, rate, channels, state.output_sequence,
                                 source.capture_monotonic, source.source_start_frame,
                                 source.speech_onset_monotonic)
                state.output_sequence += 1
                seconds += frame.duration_s
                # The only comparison here is epoch, never clocks from two hosts.
                if not cancelled.is_set() and epoch == state.epoch:
                    for packet in wire.encode(AudioPacket(name, epoch, frame, True, source.frames)):
                        if cancelled.is_set() or epoch != state.epoch:
                            break
                        await ws.send_bytes(packet)
            if not stopped() and epoch == state.epoch:
                for packet in wire.flush(name, epoch):
                    if cancelled.is_set() or epoch != state.epoch:
                        break
                    await ws.send_bytes(packet)
                if cancelled.is_set() or epoch != state.epoch:
                    return
                elapsed = time.perf_counter()-start
                model_elapsed = (model_timing.get('end', time.perf_counter()) -
                                 model_timing.get('start', start))
                await ws.send_json({'type': 'segment_end', 'direction': name, 'epoch': epoch,
                                    'source_start_frame': source.source_start_frame,
                                    'tts_first_chunk_ms': None if first is None else (first-start)*1000,
                                    'tts_elapsed_ms': elapsed*1000,
                                    'tts_queue_ms': (model_timing.get('start', start)-start)*1000,
                                    'tts_rtf_including_output_backpressure': model_elapsed/seconds if seconds else None,
                                    'server_since_enqueue_ms': (time.monotonic()-queued_at)*1000,
                                    'onset_to_playback_ms': None,
                                    'playback_evidence': 'not_observed_by_server'})
        finally:
            # Signal the generator, then wait for the real model resource to drain.
            # Do not spin up replacement CUDA jobs behind a cancelled waiter.
            if not producer.done():
                stop.set()
            await asyncio.shield(producer)


def create_app(pipeline, token, **kwargs):
    worker = Worker(pipeline, token, **kwargs)
    app = web.Application(client_max_size=MAX_PACKET)
    app['worker'] = worker
    app.router.add_get('/healthz', worker.health)
    app.router.add_get('/v2/capabilities', worker.capabilities)
    app.router.add_get('/v2/stream', worker.websocket)
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--cert')
    parser.add_argument('--key')
    args = parser.parse_args()
    context = None
    if args.cert and args.key:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.cert, args.key)
    if args.host not in ('127.0.0.1', '::1', 'localhost') and context is None:
        parser.error('non-loopback listeners require TLS; or use an authorized SSH tunnel')
    config = json.loads(Path(args.config).read_text(encoding='utf-8'))
    pipeline = Pipeline(config)  # Resident model load once, before readiness.
    app = create_app(pipeline, os.environ.get('EMERGMESH_VOICE_TOKEN', ''))
    web.run_app(app, host=args.host, port=args.port, ssl_context=context, access_log=None)


if __name__ == '__main__':
    main()
