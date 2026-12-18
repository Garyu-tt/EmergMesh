"""Authenticated bounded WebSocket inference service for EmergMesh R02.

ASR/MT and TTS use separate resident executors. Cancellation fences results but
never pretends to preempt a CUDA kernel. Saturation is reported, not buffered
without limit. This service does not measure client playback latency.
"""
from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass, field, replace
import hmac
import json
import math
import os
from pathlib import Path
import ssl
import threading
import time
import uuid

from aiohttp import web, WSMsgType

from .audio import MAX_FRAME_SECONDS, MAX_PCM_BYTES, PCMFrame, StreamingSegmenter
from .backends import Pipeline
from .protocol import (AudioPacket, DIRECTIONS, MAX_PACKET, decode_control,
                       decode_packet, encode_packet, validate_config)
from .transport_codec import WireCodec
from .tts_errors import TTSFrontendRejected
from .segment_control import build_segment_control
from .voice_profiles import (VoiceBinding, VoiceProfileStore, VoiceProfileError,
                             ConsentRequired, ProfileNotReady, ProfileInvalidated)


class PlayoutPacer:
    """Bound wire audio to 100 ms of local-server playout lead.

    Retain one instance across segments of a direction/epoch. An undersupplied
    stream rebases to now; it never accumulates credit for a later catch-up
    burst. This is transport pacing, not observation of the client's device.
    """
    lead_s = .100

    def __init__(self):
        self.queued_until = None

    async def reserve(self, duration_s, current):
        if (type(duration_s) not in (int, float) or not math.isfinite(duration_s)
                or not 0 < duration_s <= self.lead_s):
            raise ValueError('wire audio chunk exceeds bounded playout lead')
        loop = asyncio.get_running_loop()
        while current():
            now = loop.time()
            if self.queued_until is None or self.queued_until < now:
                self.queued_until = now
            delay = self.queued_until + duration_s - now - self.lead_s
            if delay <= 1e-9:
                self.queued_until += duration_s
                return True
            await asyncio.sleep(min(delay, .010))
        return False


@dataclass
class InputJob:
    epoch: int
    cancelled: threading.Event
    source_lang: str
    target_lang: str
    queued_at: float
    frame: PCMFrame | None
    asr_context: object = None
    final: bool = False
    voice_binding: object = None


class InputQueue(asyncio.Queue):
    """The same two pending jobs, with an atomic non-waiting dequeue batch.

    Only the owning event loop calls this method.  Peeking is encapsulated in
    this Queue subclass so an incompatible head is never removed or carried
    outside the queue, where it could accidentally add another buffer slot.
    ``get_nowait`` retains asyncio's normal unfinished-task accounting.
    """
    @staticmethod
    def _merge(first, following, maximum_seconds):
        if (not isinstance(following, InputJob) or first.final or first.frame is None
                or first.asr_context is None or first.cancelled.is_set()
                or first.frame.duration_s > maximum_seconds + 1e-12
                or following.cancelled.is_set() or first.epoch != following.epoch
                or first.cancelled is not following.cancelled
                or first.asr_context is not following.asr_context
                or first.source_lang != following.source_lang
                or first.target_lang != following.target_lang
                or first.voice_binding != following.voice_binding):
            return None
        queued_at = min(first.queued_at, following.queued_at)
        if following.frame is None:
            # A final marker can follow this exact batch; it cannot move past
            # a different epoch, binding, context or a preceding final marker.
            return replace(first, final=True, queued_at=queued_at) if following.final else None
        a, b = first.frame, following.frame
        if ((a.sample_rate, a.channels) != (b.sample_rate, b.channels)
                or a.source_sample_rate != a.sample_rate or b.source_sample_rate != b.sample_rate
                or a.source_frame_count != a.frames or b.source_frame_count != b.frames
                or b.source_start_frame != a.source_start_frame + a.frames
                or b.sequence <= a.sequence
                or abs(b.capture_monotonic - (a.capture_monotonic + a.duration_s)) > 1 / a.sample_rate
                or (a.frames + b.frames) / a.sample_rate > maximum_seconds + 1e-12):
            return None
        onset = a.onset_monotonic if a.onset_monotonic is not None else b.onset_monotonic
        frame = PCMFrame(a.pcm + b.pcm, a.sample_rate, a.channels, b.sequence,
                         a.capture_monotonic, a.source_start_frame, onset)
        return replace(first, frame=frame, final=following.final, queued_at=queued_at)

    def coalesce_available(self, first, maximum_seconds):
        """Take only compatible already-pending heads; never await new audio."""
        count = 1
        while count < 2 and self._queue:
            merged = self._merge(first, self._queue[0], maximum_seconds)
            if merged is None:
                break
            self.get_nowait()
            first, count = merged, count + 1
            if first.final:
                break
        return first, count


@dataclass
class PreparedJob:
    input: InputJob
    frame: PCMFrame
    value: dict


@dataclass
class Direction:
    epoch: int = -1
    enabled: bool = False
    source_lang: str = 'auto'
    target_lang: str = 'en'
    segmenter: StreamingSegmenter = field(default_factory=StreamingSegmenter)
    queue: asyncio.Queue = field(default_factory=lambda: InputQueue(2))
    prepared_queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(2))
    asr_context: object = None
    cancelled: threading.Event = field(default_factory=threading.Event)
    output_sequence: int = 0
    pacer: PlayoutPacer = field(default_factory=PlayoutPacer)
    voice_store: object = None
    voice_binding: object = None
    voice_grant_id: str | None = None
    voice_grant: object = None
    voice_state: str = 'awaiting_consent'
    voice_boundary: int = 0
    voice_format: tuple | None = None
    voice_pending: list = field(default_factory=list)

    def invalidate(self):
        self.cancelled.set()
        self.cancelled = threading.Event()
        self.segmenter.reset()
        self.output_sequence = 0
        self.pacer = PlayoutPacer()
        # A running inference owns its captured context until its real thread
        # finishes. Replace the reference; never reset that object in-place.
        self.asr_context = None
        self.voice_binding, self.voice_grant_id = None, None
        self.voice_grant = None
        self.voice_state = 'awaiting_consent'
        self.voice_format = None
        self.voice_pending.clear()
        for queue in (self.queue, self.prepared_queue):
            while not queue.empty():
                queue.get_nowait()
                queue.task_done()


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
    def __init__(self, pipeline, token, *, max_sessions=2, queue_deadline=2.5,
                 prepared_deadline=8., segment_ms=600):
        if not isinstance(token, str) or not 32 <= len(token) <= 4096:
            raise ValueError('a 32+ character token is required')
        if type(max_sessions) is not int or not 1 <= max_sessions <= 8:
            raise ValueError('invalid session budget')
        if (type(segment_ms) is not int or not 400 <= segment_ms <= 1600 or segment_ms % 20):
            raise ValueError('segment_ms must be 400..1600 in 20 ms increments')
        if any(type(x) not in (int, float) or not math.isfinite(x) or not 0 < x <= 30
               for x in (queue_deadline, prepared_deadline)):
            raise ValueError('queue age budgets must be finite and within (0, 30] seconds')
        self.pipeline, self.token = pipeline, token
        self.max_sessions, self.queue_deadline = max_sessions, queue_deadline
        self.prepared_deadline, self.segment_ms = prepared_deadline, segment_ms
        # The default 600 ms hop permits at most two pending hops (1.2 s).
        # Neither the queue's two slots nor any age/history budget is raised.
        self.coalesced_seconds = min(1.2, 2 * segment_ms / 1000)
        self.limits = {'segment_target_ms': 400, 'segment_max_ms': segment_ms,
                       'asr_queue_age_budget_s': queue_deadline,
                       'prepared_queue_age_budget_s': prepared_deadline,
                       'native_tts_buffer_limit_s': MAX_FRAME_SECONDS,
                       'native_tts_buffer_limit_bytes': MAX_PCM_BYTES}
        self.sessions = 0
        self.asr_slot, self.tts_slot = ModelSlot(), ModelSlot()
        self.voice_policy = getattr(pipeline, 'voice_policy', None)
        self.identity_required = bool(self.voice_policy and self.voice_policy.identity_required)
        self._connections = {}
        self._closing = False

    def voice_capabilities(self):
        if hasattr(self.pipeline, 'voice_capabilities'):
            return self.pipeline.voice_capabilities()
        policy = self.voice_policy
        languages = self.pipeline.profile_languages() if policy and hasattr(self.pipeline, 'profile_languages') else []
        return {'version': 1, 'enabled': bool(policy and languages), 'languages': languages,
                'identity_required': self.identity_required, 'attribution': 'operator_configured_single_speaker',
                'speakers': policy.public_speakers() if policy else [],
                'enrollment_target_seconds': policy.target_seconds if policy else 6.,
                'min_voiced_seconds': policy.min_voiced_seconds if policy else 3.,
                'identity_quality_validated': False}

    def pipeline_capabilities(self):
        caps = dict(self.pipeline.capabilities())
        caps['voice_identity'] = self.voice_capabilities()
        return caps

    async def shutdown(self, _app=None):
        """Close WS promptly; native ModelSlots remain held until completion."""
        self._closing = True
        connections = tuple(self._connections.items())
        for ws, (states, store) in connections:
            for state in states.values():
                state.enabled = False
                state.invalidate()
            if store is not None:
                store.close()
        async def close(ws):
            try:
                await asyncio.wait_for(ws.close(code=1012, message=b'service restarting'), 2.)
            except (TimeoutError, ConnectionError):
                pass
        await asyncio.gather(*(close(ws) for ws, _ in connections), return_exceptions=True)

    async def voice_status(self, ws, name, epoch, state, *, speaker_id=None, status=None, reason=None):
        if not ws.closed:
            event = {'type': 'voice_status', 'direction': name, 'epoch': epoch, 'state': state,
                     'speaker_id': speaker_id, 'buffered_seconds': status.buffered_seconds if status else 0.,
                     'voiced_seconds': status.voiced_seconds if status else 0.}
            if reason:
                event['reason'] = reason
            await ws.send_json(event)

    async def _voice_watch(self, ws, states, store):
        while not ws.closed and not self._closing:
            store.sweep()
            for name, state in states.items():
                binding = state.voice_binding
                if binding is None:
                    continue
                try:
                    store.status(binding)
                    grant = state.voice_grant
                    permission_state = await asyncio.to_thread(self.voice_policy.check, grant)
                    if binding != state.voice_binding:
                        continue
                    if permission_state != 'authorized':
                        # Drop this scoped profile on any authority failure,
                        # but do not claim a human withdrawal on an I/O fault.
                        if permission_state == 'revoked':
                            store.revoke(binding)
                        else:
                            store.discard(binding)
                        state.invalidate()
                        state.voice_state = 'revoked' if permission_state == 'revoked' else 'expired'
                        await self.voice_status(ws, name, state.epoch, state.voice_state, speaker_id=binding.speaker_id,
                            reason='operator_permission_withdrawn' if permission_state == 'revoked'
                                   else 'permission_authority_unavailable')
                except VoiceProfileError:
                    state.invalidate()
                    state.voice_state = 'expired'
                    await self.voice_status(ws, name, state.epoch, 'expired', speaker_id=binding.speaker_id)
            await asyncio.sleep(.1)

    async def _enroll(self, ws, name, state, frame):
        binding, store = state.voice_binding, state.voice_store
        if binding is None:
            return False
        status = store.status(binding)  # permission gate before retaining raw PCM
        if (frame.sample_rate, frame.channels) != state.voice_format:
            raise ValueError('capture format differs from the voice grant')
        if frame.source_start_frame + frame.frames <= state.voice_boundary:
            return False
        if status.ready:
            return True
        pending = state.voice_pending
        if pending and (pending[-1].source_start_frame + pending[-1].frames != frame.source_start_frame
                        or (pending[-1].sample_rate, pending[-1].channels) != (frame.sample_rate, frame.channels)):
            pending.clear()
        pending.append(frame)
        if sum(f.duration_s for f in pending) < .4:
            return True
        parts = tuple(pending)
        pending.clear()
        first = parts[0]
        analysis = PCMFrame(b''.join(f.pcm for f in parts), first.sample_rate, first.channels,
                            first.sequence, first.capture_monotonic, first.source_start_frame)
        spans = await asyncio.to_thread(self.pipeline.enrollment_speech, analysis)
        if binding != state.voice_binding or ws.closed:
            return False
        offset = 0.
        for part in parts:
            stop = offset + part.duration_s
            overlap = sum(max(0., min(stop, b)-max(offset, a)) for a, b in spans)
            status = store.append(binding, part, speech=overlap >= part.duration_s*.5,
                                  isolated_speaker=True)  # operator-configured route, not diarization
            offset = stop
        state.voice_state = 'ready' if status.ready else 'enrolling'
        await self.voice_status(ws, name, state.epoch, state.voice_state,
                                speaker_id=binding.speaker_id, status=status)
        return True

    async def _voice_control(self, ws, states, store, session_id, value):
        common = {'type', 'version', 'direction', 'epoch', 'speaker_id'}
        expected = common | ({'grant_id', 'source_start_frame', 'sample_rate', 'channels'}
                             if value.get('type') == 'voice_grant' else set())
        if (set(value) != expected or value['version'] != 1 or type(value['version']) is not int
                or value['direction'] not in states or type(value['epoch']) is not int
                or not 0 <= value['epoch'] < 2**32 or self.voice_policy is None):
            raise ValueError('invalid or unconfigured voice control')
        name, epoch, speaker = value['direction'], value['epoch'], value['speaker_id']
        binding = VoiceBinding(session_id, speaker, name, epoch)
        if value['type'] == 'voice_revoke':
            # Fence local output immediately, before disk or remote RPC waits.
            self.voice_policy.deny(speaker, name)
            notices = []
            for peer, (peer_states, peer_store) in tuple(self._connections.items()):
                current = peer_states[name]
                old = current.voice_binding
                if old is not None and old.speaker_id == speaker:
                    peer_store.revoke(old)
                    current.invalidate()
                    current.voice_state = 'revoked'
                    notices.append((peer, current.epoch))
            # Persist even when epoch/session advanced since the UI action.
            # The requested-epoch ACK is sent only after this durable write.
            await asyncio.to_thread(self.voice_policy.revoke, speaker, name)
            for peer, current_epoch in notices:
                await self.voice_status(peer, name, current_epoch, 'revoked', speaker_id=speaker)
            if hasattr(self.pipeline, 'revoke_voice'):
                await asyncio.to_thread(self.pipeline.revoke_voice, binding)
            await self.voice_status(ws, name, epoch, 'revoked', speaker_id=speaker)
            return
        state = states[name]
        caps = self.voice_capabilities()
        if epoch != state.epoch or not state.enabled:
            raise ValueError('voice grant must follow its active new configure epoch')
        if not caps['enabled'] or state.target_lang not in caps['languages']:
            await self.voice_status(ws, name, epoch, 'backend_unavailable', speaker_id=speaker)
            return
        if state.voice_binding is not None and (state.voice_binding != binding or state.voice_grant_id != value['grant_id']):
            raise ValueError('a different voice grant requires a new configure epoch')
        try:
            grant = self.voice_policy.make_grant(binding, value['grant_id'], value['source_start_frame'],
                                                 value['sample_rate'], value['channels'])
            status = store.grant(grant)
        except ConsentRequired:
            await self.voice_status(ws, name, epoch, 'awaiting_consent', speaker_id=speaker,
                                    reason='permission_not_authorized')
            return
        state.voice_binding, state.voice_grant_id = binding, value['grant_id']
        state.voice_grant = grant
        state.voice_boundary = grant.not_before_source_frame
        state.voice_format = (grant.sample_rate, grant.channels)
        state.voice_state = 'ready' if status.ready else 'enrolling'
        await self.voice_status(ws, name, epoch, state.voice_state, speaker_id=speaker, status=status)

    def authorized(self, request):
        value = request.headers.get('Authorization', '')
        return hmac.compare_digest(value.encode(), ('Bearer '+self.token).encode())

    async def health(self, request):
        recycle = bool(hasattr(self.pipeline, 'voice_recycle_required') and self.pipeline.voice_recycle_required())
        return web.json_response({'service': 'EmergMesh voice R02', 'ready': not self._closing and not recycle,
                                  'active_sessions': self.sessions,
                                  'voice_backend_recycle_required': recycle,
                                  'real_audio_acceptance': False})

    async def capabilities(self, request):
        if not self.authorized(request):
            raise web.HTTPUnauthorized()
        return web.json_response(self.pipeline_capabilities())

    async def websocket(self, request):
        if not self.authorized(request):
            raise web.HTTPUnauthorized()
        if request.headers.get('Origin'):
            # Native endpoint / private relay, not an ambient browser credential.
            raise web.HTTPForbidden(text='browser origins are not accepted')
        if self._closing or self.sessions >= self.max_sessions:
            raise web.HTTPServiceUnavailable(text='inference capacity reached')
        codec = request.query.get('codec', 'pcm_s16le')
        if set(request.query) - {'codec'} or codec not in ('pcm_s16le', 'opus'):
            raise web.HTTPBadRequest(text='unsupported codec')
        wire = WireCodec(codec)
        self.sessions += 1
        ws = web.WebSocketResponse(max_msg_size=MAX_PACKET, heartbeat=15,
                                   receive_timeout=60, timeout=1, compress=False)
        states = {d: Direction(segmenter=StreamingSegmenter(target_ms=400, max_ms=self.segment_ms))
                  for d in DIRECTIONS}
        consumers = []
        session_id = uuid.uuid4().hex
        store = None
        try:
            if self.voice_policy is not None:
                store = VoiceProfileStore(session_id, verify_consent=self.voice_policy.verify,
                    reference_root=self.voice_policy.reference_root,
                    target_seconds=self.voice_policy.target_seconds,
                    min_voiced_seconds=self.voice_policy.min_voiced_seconds)
                for state in states.values():
                    state.voice_store = store
            await ws.prepare(request)
            self._connections[ws] = (states, store)
            if self._closing:
                await ws.close(code=1012, message=b'service restarting')
                return ws
            await ws.send_json({'type': 'ready', 'version': 2, 'session_id': session_id,
                                'codec': codec, 'capabilities': self.pipeline_capabilities(),
                                'pipeline_limits': self.limits})
            consumers = [asyncio.create_task(consume(ws, name, state, wire))
                         for name, state in states.items()
                         for consume in (self.consume, self.consume_prepared)]
            if store is not None:
                consumers.append(asyncio.create_task(self._voice_watch(ws, states, store)))
            async for message in ws:
                if message.type == WSMsgType.TEXT:
                    value = decode_control(message.data)
                    if value.get('type') == 'configure':
                        value = validate_config(value)
                        state = states[value['direction']]
                        if value['epoch'] <= state.epoch:
                            raise ValueError('configuration epoch did not advance')
                        caps = self.pipeline_capabilities()
                        if value['enabled']:
                            if value['target_lang'] not in caps['tts']:
                                raise ValueError('target backend unavailable')
                            pair = value['source_lang']+':'+value['target_lang']
                            if value['source_lang'] not in ('auto', value['target_lang']) and pair not in caps['translation_pairs']:
                                raise ValueError('translation pair unavailable')
                        state.invalidate()
                        state.epoch = value['epoch']
                        if store is not None:
                            store.reset(value['direction'], state.epoch)
                        wire.reset(value['direction'], state.epoch)
                        state.enabled = value['enabled']
                        state.source_lang, state.target_lang = value['source_lang'], value['target_lang']
                        if state.enabled and hasattr(self.pipeline, 'new_asr_context'):
                            state.asr_context = self.pipeline.new_asr_context(value['direction'], state.epoch)
                        await ws.send_json({'type': 'configured', 'direction': value['direction'],
                                            'epoch': state.epoch, 'enabled': state.enabled})
                        if self.identity_required:
                            label = ('awaiting_consent' if state.target_lang in self.voice_capabilities()['languages']
                                     else 'backend_unavailable')
                            await self.voice_status(ws, value['direction'], state.epoch, label)
                    elif value.get('type') in ('voice_grant', 'voice_revoke'):
                        await self._voice_control(ws, states, store, session_id, value)
                    elif value.get('type') == 'flush' and set(value) == {'type', 'direction', 'epoch'}:
                        if value['direction'] not in states:
                            raise ValueError('invalid flush direction')
                        state = states[value['direction']]
                        if type(value['epoch']) is not int or value['epoch'] != state.epoch:
                            raise ValueError('stale flush')
                        if state.enabled:
                            frames = state.segmenter.flush()
                            for index, frame in enumerate(frames):
                                await self.enqueue(ws, value['direction'], state, frame,
                                                   final=index == len(frames)-1)
                            # A forced segment boundary may have already
                            # emptied the segmenter while ASR still has an
                            # uncommitted hypothesis. It must see final too.
                            if not frames and state.asr_context is not None:
                                await self.enqueue(ws, value['direction'], state, None, final=True)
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
                    captured = packet.frame
                    if self.identity_required:
                        if state.voice_binding is None:
                            continue
                        if captured.source_start_frame + captured.frames <= state.voice_boundary:
                            continue
                        if captured.source_start_frame < state.voice_boundary:
                            skip = state.voice_boundary - captured.source_start_frame
                            captured = PCMFrame(captured.pcm[skip*captured.channels*2:], captured.sample_rate,
                                captured.channels, captured.sequence, captured.capture_monotonic+skip/captured.sample_rate,
                                state.voice_boundary)
                        try:
                            if not await self._enroll(ws, packet.direction, state, captured):
                                continue
                        except VoiceProfileError:
                            old = state.voice_binding
                            state.invalidate()
                            await self.voice_status(ws, packet.direction, state.epoch, 'expired',
                                                    speaker_id=old.speaker_id if old else None)
                            continue
                    for frame in state.segmenter.feed(captured):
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
            if store is not None:
                store.close()
            self._connections.pop(ws, None)
            for task in consumers:
                task.cancel()
            try:
                if consumers:
                    await asyncio.gather(*consumers, return_exceptions=True)
            finally:
                wire.close()
                self.sessions -= 1
        return ws

    async def enqueue(self, ws, name, state, frame, *, final=False):
        item = InputJob(state.epoch, state.cancelled, state.source_lang, state.target_lang,
                        time.monotonic(), frame, state.asr_context, final, state.voice_binding)
        try:
            state.queue.put_nowait(item)
        except asyncio.QueueFull:
            await self.drop(ws, name, item.epoch, frame, 'input_queue_full')

    async def consume(self, ws, name, state, wire=None):
        """One ordered ASR/MT lane per direction, independent of TTS pacing.

        The shared ModelSlot arbitrates the real model across all lanes. Its
        admission callback rechecks cancellation and age *after* obtaining
        that slot, so an expired waiter cannot spend inference capacity.
        """
        while True:
            job = await state.queue.get()
            input_jobs = 1
            epoch, cancelled, frame = job.epoch, job.cancelled, job.frame
            try:
                if cancelled.is_set() or epoch != state.epoch or ws.closed:
                    continue
                if time.monotonic()-job.queued_at > self.queue_deadline:
                    await self.drop(ws, name, epoch, frame, 'expired_before_inference')
                    continue
                if isinstance(state.queue, InputQueue):
                    job, input_jobs = state.queue.coalesce_available(job, self.coalesced_seconds)
                    epoch, cancelled, frame = job.epoch, job.cancelled, job.frame
                calls = [(frame, False)] if frame is not None else []
                if job.asr_context is not None and job.final:
                    # Attach the drain to the same input job: a separate
                    # sentinel could overflow queue(2) and lose the tail. A
                    # gap may finalize a previous utterance first, hence the
                    # bounded second final call. An empty result ends drain.
                    calls += [(None, True), (None, True)]
                for call_frame, final in calls:
                    admitted = False

                    def admit():
                        nonlocal admitted
                        admitted = (not cancelled.is_set() and epoch == state.epoch and not ws.closed and
                                    time.monotonic()-job.queued_at <= self.queue_deadline)
                        return admitted

                    args = (call_frame, job.source_lang, job.target_lang)
                    if job.asr_context is not None:
                        args += (job.asr_context, final)
                    prepared = await self.asr_slot.call(self.pipeline.prepare, *args, admit=admit)
                    if cancelled.is_set() or state.epoch != epoch or ws.closed:
                        break
                    if not admitted:
                        await self.drop(ws, name, epoch, frame, 'expired_before_inference')
                        break
                    if not prepared:
                        if final:
                            break
                        continue  # Incremental ASR has no stable new words yet.
                    prepared = dict(prepared)
                    if isinstance(prepared.get('asr_stream'), dict):
                        prepared['asr_stream'] = dict(prepared['asr_stream'], input_batch_jobs=input_jobs)
                    # The committed source span can begin in an earlier raw
                    # window. Never label it as the newest received chunk.
                    source_frame = prepared.pop('_source_frame', call_frame)
                    if not isinstance(source_frame, PCMFrame):
                        raise ValueError('prepared result has no committed source PCM')
                    try:
                        state.prepared_queue.put_nowait(PreparedJob(job, source_frame, prepared))
                    except asyncio.QueueFull:
                        await self.drop(ws, name, epoch, source_frame, 'prepared_queue_full')
            except asyncio.CancelledError:
                raise
            except Exception as error:
                if not ws.closed and epoch == state.epoch:
                    await ws.send_json({'type': 'error', 'direction': name, 'epoch': epoch,
                                        'code': 'inference_failed', 'error_type': type(error).__name__})
            finally:
                for _ in range(input_jobs):
                    state.queue.task_done()

    async def consume_prepared(self, ws, name, state, wire=None):
        """Render prepared results in per-direction order using bounded memory."""
        while True:
            prepared = await state.prepared_queue.get()
            job, frame = prepared.input, prepared.frame
            epoch, cancelled = job.epoch, job.cancelled
            try:
                if cancelled.is_set() or epoch != state.epoch or ws.closed:
                    continue
                if time.monotonic()-job.queued_at > self.prepared_deadline:
                    await self.drop(ws, name, epoch, frame, 'expired_before_synthesis')
                    continue
                if self.identity_required:
                    try:
                        if job.voice_binding is None or job.voice_binding != state.voice_binding:
                            raise ProfileInvalidated('voice binding changed')
                        if not state.voice_store.status(job.voice_binding).ready:
                            raise ProfileNotReady('enrollment incomplete')
                    except VoiceProfileError:
                        await self.drop(ws, name, epoch, frame, 'voice_profile_not_ready')
                        continue
                await ws.send_json(build_segment_control(name, epoch, frame, prepared.value))
                await self.render(ws, name, state, epoch, cancelled, frame,
                                  prepared.value, job.queued_at, wire, voice_binding=job.voice_binding)
            except asyncio.CancelledError:
                raise
            except TTSFrontendRejected as error:
                if not ws.closed and epoch == state.epoch and not cancelled.is_set():
                    await self.drop(ws, name, epoch, frame, 'tts_frontend_rejected',
                                    error_type=error.error_type)
            except Exception as error:
                if not ws.closed and epoch == state.epoch and not cancelled.is_set():
                    await ws.send_json({'type': 'error', 'direction': name, 'epoch': epoch,
                                        'code': 'inference_failed', 'error_type': type(error).__name__})
            finally:
                state.prepared_queue.task_done()

    async def drop(self, ws, name, epoch, frame, code, *, error_type=None):
        if not ws.closed:
            event = {'type': 'dropped', 'direction': name, 'epoch': epoch,
                     'code': code, 'source_start_frame': None if frame is None else frame.source_start_frame}
            if error_type is not None:
                event['error_type'] = error_type
            await ws.send_json(event)

    async def render(self, ws, name, state, epoch, cancelled, source, prepared, queued_at, wire=None,
                     *, voice_binding=None):
        wire = wire or WireCodec()
        # Native model chunks are bounded by the utterance budget, not by
        # network playout. A minimum 20 ms aggregation (except the final tail)
        # bounds object count as well as payload bytes for tiny model yields.
        # Thus a full allowed utterance plus terminal events always fits and
        # a CUDA slot never has to wait for the other direction's speaker.
        queue = asyncio.Queue(MAX_FRAME_SECONDS * 50 + 2)
        loop = asyncio.get_running_loop()
        start = time.perf_counter()
        stop = threading.Event()
        profiles = []
        pacer = state.pacer
        model_timing = {}
        def stopped():
            if cancelled.is_set() or stop.is_set() or epoch != state.epoch or ws.closed:
                return True
            if self.identity_required:
                if voice_binding is None or voice_binding != state.voice_binding:
                    return True
                for profile in tuple(profiles):
                    try:
                        profile.assert_active(voice_binding)
                    except VoiceProfileError:
                        return True
            return False
        def push(value):
            if stopped():
                return False
            future = asyncio.run_coroutine_threadsafe(queue.put(value), loop)
            try:
                deadline = time.monotonic() + 3
                while not stopped():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        stop.set()
                        break
                    try:
                        future.result(timeout=min(.050, remaining))
                        return True
                    except TimeoutError:
                        continue
                future.cancel()
                return False
            except Exception:
                future.cancel()
                stop.set()
                return False
        def produce():
            iterator = None
            native_audio_seen = False
            try:
                if stopped():
                    return
                model_timing['start'] = time.perf_counter()
                if self.identity_required:
                    profile = state.voice_store.acquire(voice_binding)
                    profiles.append(profile)
                    iterator = iter(self.pipeline.synthesize(prepared, voice_profile=profile,
                                                             voice_binding=voice_binding))
                else:
                    iterator = iter(self.pipeline.synthesize(prepared))
                native_format = None
                total_frames = total_bytes = 0
                pending = bytearray()
                for part in iterator:
                    native_audio_seen = True
                    if stopped():
                        break
                    # Preserve a native chunk; only the async consumer applies
                    # transport chunking/pacing. Validate before enqueueing.
                    block = PCMFrame(part.pcm, part.sample_rate, part.channels, 0,
                                     source.capture_monotonic, source.source_start_frame,
                                     source.speech_onset_monotonic)
                    if native_format is None:
                        native_format = (part.sample_rate, part.channels)
                    elif native_format != (part.sample_rate, part.channels):
                        raise ValueError('native TTS format changed within a segment')
                    total_frames += block.frames
                    total_bytes += len(part.pcm)
                    if total_frames > part.sample_rate * MAX_FRAME_SECONDS or total_bytes > MAX_PCM_BYTES:
                        raise ValueError('synthesized output exceeds duration/byte limit')
                    minimum_bytes = (part.sample_rate // 50) * part.channels * 2
                    if not pending and len(part.pcm) >= minimum_bytes:
                        if not push(('audio', part.pcm, part.sample_rate, part.channels)):
                            return
                    else:
                        pending.extend(part.pcm)
                        if len(pending) >= minimum_bytes:
                            if not push(('audio', bytes(pending), part.sample_rate, part.channels)):
                                return
                            pending.clear()
                if pending and not stopped():
                    if not push(('audio', bytes(pending), *native_format)):
                        return
                model_timing['output_seconds'] = total_frames / native_format[0] if native_format else 0.
                model_timing['end'] = time.perf_counter()
                push(('done',))
            except Exception as error:
                if isinstance(error, TTSFrontendRejected) and not native_audio_seen:
                    push(('frontend_rejected', error.error_type))
                else:
                    push(('error', type(error).__name__))
            finally:
                try:
                    if iterator is not None and hasattr(iterator, 'close'):
                        iterator.close()
                except TTSFrontendRejected:
                    # The soft path is only the producer's pre-audio terminal
                    # marker. A refusal raised by cleanup is a cleanup failure.
                    raise RuntimeError('TTS iterator cleanup failed') from None
                model_timing.setdefault('end', time.perf_counter())
        def admit_tts():
            if stopped():
                return False
            if time.monotonic()-queued_at > self.prepared_deadline:
                model_timing['expired_before_start'] = True
                return False
            return True
        producer = asyncio.create_task(self.tts_slot.call(produce, admit=admit_tts))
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
                if event[0] == 'frontend_rejected':
                    raise TTSFrontendRejected(event[1])
                _, pcm, rate, channels = event
                if first is None:
                    first = time.perf_counter()
                step = (rate // 50) * channels * 2
                for position in range(0, len(pcm), step):
                    if stopped():
                        break
                    frame = PCMFrame(pcm[position:position+step], rate, channels, state.output_sequence,
                                     source.capture_monotonic, source.source_start_frame,
                                     source.speech_onset_monotonic)
                    state.output_sequence += 1
                    seconds += frame.duration_s
                    # The only comparison here is epoch, never clocks from two hosts.
                    for packet in wire.encode(AudioPacket(name, epoch, frame, True, source.frames)):
                        if not await pacer.reserve(wire.duration(packet), lambda: not stopped()):
                            break
                        if not stopped():
                            await ws.send_bytes(packet)
            if model_timing.get('expired_before_start') and not stopped():
                await self.drop(ws, name, epoch, source, 'expired_before_synthesis')
                return
            if not stopped() and epoch == state.epoch:
                for packet in wire.flush(name, epoch):
                    if not await pacer.reserve(wire.duration(packet), lambda: not stopped()):
                        break
                    if not stopped():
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
                                    'tts_generation_elapsed_ms': model_elapsed*1000,
                                    'tts_generation_rtf': model_elapsed/model_timing['output_seconds']
                                        if model_timing.get('output_seconds') else None,
                                    'tts_elapsed_scope': 'generation_plus_paced_wire_delivery',
                                    'server_playout_lead_ms': pacer.lead_s * 1000,
                                    'tts_slot_includes_output_backpressure': False,
                                    'native_tts_buffer_limit_s': MAX_FRAME_SECONDS,
                                    'native_tts_buffer_limit_bytes': MAX_PCM_BYTES,
                                    'server_since_enqueue_ms': (time.monotonic()-queued_at)*1000,
                                    'onset_to_playback_ms': None,
                                    'playback_evidence': 'not_observed_by_server'})
        finally:
            # Signal the generator, then wait for the real model resource to drain.
            # Do not spin up replacement CUDA jobs behind a cancelled waiter.
            stop.set()
            cancelled_during_drain = False
            try:
                while not producer.done():
                    try:
                        await asyncio.shield(producer)
                    except asyncio.CancelledError:
                        cancelled_during_drain = True
                # Observe producer exceptions without abandoning native work.
                if not producer.cancelled():
                    producer.result()
            finally:
                for profile in tuple(profiles):
                    profile.close()
            recycle = (hasattr(self.pipeline, 'voice_recycle_required')
                       and self.pipeline.voice_recycle_required(prepared.get('target_lang')))
            if recycle and epoch == state.epoch and not ws.closed:
                current = state.voice_binding
                state.invalidate()
                state.voice_state = 'recycle_required'
                await self.voice_status(ws, name, epoch, 'recycle_required',
                    speaker_id=current.speaker_id if current else None,
                    reason='native_voice_backend_requires_process_recycle')
            if cancelled_during_drain:
                raise asyncio.CancelledError()


def create_app(pipeline, token, **kwargs):
    worker = Worker(pipeline, token, **kwargs)
    app = web.Application(client_max_size=MAX_PACKET)
    app['worker'] = worker
    app.router.add_get('/healthz', worker.health)
    app.router.add_get('/v2/capabilities', worker.capabilities)
    app.router.add_get('/v2/stream', worker.websocket)
    app.on_shutdown.append(worker.shutdown)
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--cert')
    parser.add_argument('--key')
    parser.add_argument('--segment-ms', type=int, default=600,
                        help='maximum input window, 400..1600 ms in 20 ms increments (target 400)')
    parser.add_argument('--queue-deadline', type=float, default=2.5,
                        help='ASR input age budget in seconds, not a latency guarantee')
    parser.add_argument('--prepared-deadline', type=float, default=8.,
                        help='prepared-result age budget in seconds, not a latency guarantee')
    args = parser.parse_args()
    token = os.environ.get('EMERGMESH_VOICE_TOKEN', '')
    if not 32 <= len(token) <= 4096:
        parser.error('EMERGMESH_VOICE_TOKEN must contain 32+ characters')
    if not 400 <= args.segment_ms <= 1600 or args.segment_ms % 20:
        parser.error('--segment-ms must be 400..1600 in 20 ms increments')
    if any(not math.isfinite(x) or not 0 < x <= 30 for x in (args.queue_deadline, args.prepared_deadline)):
        parser.error('queue age budgets must be finite and within (0, 30] seconds')
    context = None
    if args.cert and args.key:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.cert, args.key)
    if args.host not in ('127.0.0.1', '::1', 'localhost') and context is None:
        parser.error('non-loopback listeners require TLS; or use an authorized SSH tunnel')
    config = json.loads(Path(args.config).read_text(encoding='utf-8'))
    pipeline = Pipeline(config)  # Resident model load once, before readiness.
    app = create_app(pipeline, token, segment_ms=args.segment_ms,
                     queue_deadline=args.queue_deadline, prepared_deadline=args.prepared_deadline)
    web.run_app(app, host=args.host, port=args.port, ssl_context=context, access_log=None)


if __name__ == '__main__':
    main()
