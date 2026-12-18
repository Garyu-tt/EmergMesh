"""Isolated resident TTS service; CUDA_VISIBLE_DEVICES selects one physical GPU.

Use a separate pinned environment from ASR. Baseline fixed voices and the
explicitly permission-gated internal profile endpoint have separate routes.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
from collections import OrderedDict
from dataclasses import dataclass
import hmac
import json
import math
import os
from pathlib import Path
import re
import ssl
import threading
import time

from aiohttp import web

from .audio import PCMFrame, SAMPLE_RATES
from .backends import TTS_TYPES
from .voice_profiles import (ConsentRequired, VoiceBinding, VoiceProfileError,
                             VoiceProfileStore, guard_profile_output)
from .worker import ModelSlot


@dataclass
class _VoiceJob:
    request_id: str
    binding: VoiceBinding
    grant: object
    store: VoiceProfileStore
    lease: object
    stop: threading.Event


class TTSService:
    def __init__(self, voices, token, voice_policy=None):
        if not isinstance(token, str) or not 32 <= len(token) <= 4096:
            raise ValueError('TTS token required')
        self.voices, self.token = voices, token
        self.active = 0
        self.slot = ModelSlot()
        self.voice_policy = voice_policy
        self.voice_jobs = {}
        self.tombstones = OrderedDict()

    def authorize(self, request):
        if not hmac.compare_digest(request.headers.get('Authorization', '').encode(),
                                   ('Bearer '+self.token).encode()):
            raise web.HTTPUnauthorized()
        if request.headers.get('Origin'):
            raise web.HTTPForbidden()

    async def capabilities(self, request):
        self.authorize(request)
        profile_languages = sorted(language for language, voice in self.voices.items()
            if getattr(voice, 'runtime_voice_profiles', False) is True
            and getattr(voice, 'require_runtime_profile', False) is True)
        enabled = self.voice_policy is not None and bool(profile_languages)
        return web.json_response({'schema': 'emergmesh.voice.tts.v2',
            'languages': {language: {'backend': type(voice).__name__, 'streaming': voice.streaming,
                                     'prosody_controls': voice.prosody_controls,
                                     'model_revision': getattr(voice, 'model_revision', None),
                                     'runtime_voice_profiles': enabled and language in profile_languages,
                                     'requires_runtime_profile': getattr(voice, 'require_runtime_profile', False),
                                     'recycle_required': getattr(voice, '_profile_poisoned', False)}
                          for language, voice in self.voices.items()},
            'voice_identity': {'version': 1, 'enabled': enabled,
                'languages': profile_languages if enabled else [],
                'identity_required': self.voice_policy.identity_required if enabled else False,
                'attribution': 'operator_configured_single_speaker',
                'speakers': self.voice_policy.public_speakers() if enabled else [],
                'enrollment_target_seconds': self.voice_policy.target_seconds if enabled else 6.,
                'min_voiced_seconds': self.voice_policy.min_voiced_seconds if enabled else 3.,
                'identity_quality_validated': False},
            'identity_transfer_from_input': enabled, 'full_prosody_transfer_validated': False})

    @staticmethod
    async def read_json(request, limit):
        if request.content_length is not None and request.content_length > limit:
            raise web.HTTPRequestEntityTooLarge(max_size=limit, actual_size=request.content_length)
        try:
            raw = await request.read()
            if len(raw) > limit:
                raise web.HTTPRequestEntityTooLarge(max_size=limit, actual_size=len(raw))
            return json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise web.HTTPBadRequest(text='invalid JSON')

    @staticmethod
    def request_id(value):
        if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{32}', value):
            raise web.HTTPBadRequest(text='invalid voice request identifier')
        return value

    def sweep_tombstones(self):
        now = time.monotonic()
        for key, deadline in tuple(self.tombstones.items()):
            if deadline <= now and key not in self.voice_jobs:
                del self.tombstones[key]

    def remember(self, request_id):
        self.sweep_tombstones()
        if request_id not in self.tombstones and len(self.tombstones) >= 256:
            raise web.HTTPServiceUnavailable(text='voice cancellation capacity reached')
        self.tombstones[request_id] = time.monotonic() + 60.

    @staticmethod
    def invalidate(job):
        job.stop.set()
        job.store.close()  # logical leases, private reference files and owned PCM

    @staticmethod
    async def finish_owned_task(task, *, ignore_result=False):
        # A second handler cancellation must not skip cleanup or release its
        # capacity while a child still owns a native model call.
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if ignore_result:
            try:
                task.result()
            except (asyncio.CancelledError, Exception):
                pass
        else:
            task.result()

    async def cancel_voice(self, request):
        self.authorize(request)
        data = await self.read_json(request, 1024)
        if not isinstance(data, dict) or set(data) != {'request_id'}:
            raise web.HTTPBadRequest(text='invalid voice cancellation')
        request_id = self.request_id(data['request_id'])
        job = self.voice_jobs.get(request_id)
        if job is not None:
            self.invalidate(job)
        self.remember(request_id)  # also fences cancel-before-registration races
        return web.json_response({'ok': True, 'logical_request_invalidated': job is not None,
                                  'native_call_cancelled': False})

    async def revoke_voice(self, request):
        self.authorize(request)
        if self.voice_policy is None:
            raise web.HTTPForbidden(text='voice permission policy unavailable')
        data = await self.read_json(request, 2048)
        if not isinstance(data, dict) or set(data) != {'session_id', 'speaker_id', 'direction', 'epoch'}:
            raise web.HTTPBadRequest(text='invalid voice revocation')
        try:
            binding = VoiceBinding(**data)
        except (TypeError, ValueError):
            raise web.HTTPBadRequest(text='invalid voice binding')
        try:
            self.voice_policy.revoke(binding.speaker_id, binding.direction)
        except ConsentRequired:
            raise web.HTTPForbidden(text='speaker is not authorized for this route')
        count = 0
        for job in tuple(self.voice_jobs.values()):
            if (job.binding.speaker_id == binding.speaker_id
                    and job.binding.direction == binding.direction):
                self.invalidate(job)
                count += 1
        return web.json_response({'ok': True, 'logical_requests_invalidated': count,
                                  'native_call_cancelled': False})

    def prepare_voice(self, data, stop):
        policy = self.voice_policy
        voice = self.voices[data['language']]
        if (policy is None or getattr(voice, 'runtime_voice_profiles', False) is not True
                or getattr(voice, 'require_runtime_profile', False) is not True):
            raise web.HTTPForbidden(text='consent-gated voice route unavailable')
        request_id = self.request_id(data['request_id'])
        self.sweep_tombstones()
        if request_id in self.tombstones or request_id in self.voice_jobs:
            raise web.HTTPConflict(text='voice request is inactive or duplicated')
        self.remember(request_id)
        snapshot = data['voice_profile']
        fields = {'binding', 'grant_id', 'not_before_source_frame', 'source_start_frame',
                  'sample_rate', 'channels', 'voiced_frames', 'ttl_seconds', 'pcm_b64'}
        if (not isinstance(snapshot, dict) or set(snapshot) != fields
                or not isinstance(snapshot['binding'], dict)
                or set(snapshot['binding']) != {'session_id', 'speaker_id', 'direction', 'epoch'}):
            raise web.HTTPBadRequest(text='invalid worker voice snapshot')
        store = None
        try:
            binding = VoiceBinding(**snapshot['binding'])
            rate, channels, ttl = snapshot['sample_rate'], snapshot['channels'], snapshot['ttl_seconds']
            if (type(rate) is not int or rate not in SAMPLE_RATES
                    or type(channels) is not int or channels not in (1, 2)
                    or type(ttl) not in (int, float) or not math.isfinite(ttl) or not 1 <= ttl <= 30):
                raise ValueError('invalid snapshot format or lifetime')
            grant = policy.make_grant(binding, snapshot['grant_id'],
                snapshot['not_before_source_frame'], rate, channels, lifetime_seconds=ttl)
            if policy.verify(grant) is not True:
                raise ConsentRequired('permission unavailable')
            # Private authority is checked before decoding any reference PCM.
            encoded = snapshot['pcm_b64']
            if not isinstance(encoded, str) or not 1 <= len(encoded) <= 15*48000*2*2*4//3:
                raise ValueError('voice reference exceeds the transfer budget')
            pcm = base64.b64decode(encoded, validate=True)
            snapshot['pcm_b64'] = None
            store = VoiceProfileStore(binding.session_id, verify_consent=policy.verify,
                reference_root=policy.reference_root, target_seconds=policy.target_seconds,
                min_voiced_seconds=policy.min_voiced_seconds, max_seconds=15., lease_seconds=30.)
            store.reset(binding.direction, binding.epoch)
            store.import_worker_snapshot(grant, pcm, voiced_frames=snapshot['voiced_frames'],
                                          source_start_frame=snapshot['source_start_frame'])
            lease = store.acquire(binding)
            return _VoiceJob(request_id, binding, grant, store, lease, stop)
        except VoiceProfileError:
            if store is not None:
                store.close()
            raise web.HTTPForbidden(text='voice permission or snapshot scope rejected')
        except (TypeError, ValueError, KeyError):
            if store is not None:
                store.close()
            raise web.HTTPBadRequest(text='invalid worker voice snapshot')

    async def synthesize(self, request):
        self.authorize(request)
        data = await self.read_json(request, 32768)
        return await self.stream(request, data, profile=False)

    async def synthesize_voice(self, request):
        self.authorize(request)
        data = await self.read_json(request, 4*1024**2)
        return await self.stream(request, data, profile=True)

    async def stream(self, request, data, *, profile):
        keys = {'text', 'language', 'prosody'} | ({'voice_profile', 'request_id'} if profile else set())
        if (not isinstance(data, dict) or set(data) != keys or
                not isinstance(data['text'], str) or not 1 <= len(data['text']) <= 4000 or
                not isinstance(data['language'], str) or data['language'] not in self.voices or
                not isinstance(data['prosody'], dict)):
            raise web.HTTPBadRequest(text='invalid TTS request')
        if data['prosody'].get('speaker_embedding') is not None or data['prosody'].get('voice_reference') is not None:
            raise web.HTTPBadRequest(text='input voice identity is not accepted')
        if self.active >= 2:
            raise web.HTTPServiceUnavailable(text='TTS capacity reached')
        queue = asyncio.Queue(4)
        stop = threading.Event()
        voice = self.voices[data['language']]
        job = self.prepare_voice(data, stop) if profile else None
        if job is None and getattr(voice, 'require_runtime_profile', False) is True:
            raise web.HTTPForbidden(text='approved runtime voice profile required')
        if job is not None:
            self.voice_jobs[job.request_id] = job
        self.active += 1
        loop = asyncio.get_running_loop()
        response = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store'})
        task, monitor = None, None

        def push(value):
            if stop.is_set():
                return False
            future = asyncio.run_coroutine_threadsafe(queue.put(value), loop)
            deadline = time.monotonic() + 3.
            try:
                while not stop.is_set():
                    try:
                        future.result(timeout=.05)
                        return not stop.is_set()
                    except TimeoutError:
                        if time.monotonic() >= deadline:
                            break
                future.cancel()
                return False
            except Exception:
                future.cancel()
                stop.set()
                return False

        def admitted():
            if stop.is_set():
                return False
            if job is not None:
                try:
                    job.lease.assert_active(job.binding)
                except VoiceProfileError:
                    stop.set()
                    return False
            return True

        def produce():
            iterator = None
            try:
                if not admitted():
                    return
                duration = 0.
                kwargs = {'voice_profile': job.lease, 'voice_binding': job.binding} if job is not None else {}
                iterator = iter(voice.synthesize(data['text'], data['language'], data['prosody'], **kwargs))
                for part in iterator:
                    if not admitted():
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
                push({'type': 'error', 'error_type': type(error).__name__,
                      'recycle_required': getattr(voice, '_profile_poisoned', False) is True})
            finally:
                if iterator is not None and hasattr(iterator, 'close'):
                    iterator.close()

        async def watch_request():
            while not stop.is_set():
                await asyncio.sleep(.05)
                if request.transport is None or request.transport.is_closing():
                    if job is not None:
                        self.invalidate(job)
                    else:
                        stop.set()
                    return
                if job is not None:
                    try:
                        if await asyncio.to_thread(self.voice_policy.verify, job.grant) is not True:
                            raise ConsentRequired('permission withdrawn')
                        job.lease.assert_active(job.binding)
                    except (VoiceProfileError, OSError, ValueError):
                        self.invalidate(job)
                        return

        try:
            await response.prepare(request)
            monitor = asyncio.create_task(watch_request())
            task = asyncio.create_task(self.slot.call(produce, admit=admitted))
            while not stop.is_set():
                try:
                    event = await asyncio.wait_for(queue.get(), .25)
                except asyncio.TimeoutError:
                    if task.done() and queue.empty():
                        break
                    continue
                if not admitted():
                    break
                if job is not None:
                    guard_profile_output(job.lease, job.binding)
                await response.write(json.dumps(event, allow_nan=False).encode()+b'\n')
                if event['type'] in ('done', 'error'):
                    break
            await response.write_eof()
        except (ConnectionError, asyncio.CancelledError):
            stop.set()
            raise
        finally:
            stop.set()
            if job is not None:
                self.invalidate(job)
            try:
                if monitor is not None:
                    monitor.cancel()
                    await self.finish_owned_task(monitor, ignore_result=True)
                if task is not None:
                    await self.finish_owned_task(task)
            finally:
                if job is not None:
                    job.lease.close()
                    self.voice_jobs.pop(job.request_id, None)
                    self.remember(job.request_id)
                self.active -= 1
        return response


def create_app(voices, token, voice_policy=None):
    service = TTSService(voices, token, voice_policy=voice_policy)
    app = web.Application(client_max_size=4*1024**2)
    app.router.add_get('/v2/capabilities', service.capabilities)
    app.router.add_post('/v2/synthesize', service.synthesize)
    app.router.add_post('/v2/voice/synthesize', service.synthesize_voice)
    app.router.add_post('/v2/voice/cancel', service.cancel_voice)
    app.router.add_post('/v2/voice/revoke', service.revoke_voice)
    return app


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--config', required=True)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--port', type=int, default=8767)
    p.add_argument('--cert')
    p.add_argument('--key')
    a = p.parse_args()
    token = os.environ.get('EMERGMESH_TTS_TOKEN', '')
    if not 32 <= len(token) <= 4096:
        p.error('EMERGMESH_TTS_TOKEN must contain 32+ characters')
    context = None
    if a.cert and a.key:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(a.cert, a.key)
    if a.host not in ('127.0.0.1', '::1', 'localhost') and context is None:
        p.error('non-loopback TTS requires TLS')
    config = json.loads(Path(a.config).read_text(encoding='utf-8'))
    if config.get('schema') != 'emergmesh.voice.tts.v2':
        p.error('unsupported TTS config schema')
    from .voice_permissions import OperatorVoicePermissions
    voice_policy = OperatorVoicePermissions.from_config(config.get('voice_identity'))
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
    web.run_app(create_app(voices, token, voice_policy=voice_policy),
                host=a.host, port=a.port, ssl_context=context, access_log=None)


if __name__ == '__main__':
    main()
