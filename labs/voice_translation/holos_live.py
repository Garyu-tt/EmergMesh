"""Consent-required Ukrainian Holos adapter in an isolated TTS worker process.

No fixed prompt, preset, cross-speaker embedding cache or implicit download.
The production backend registry is changed only for this process's lifetime.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import ssl
import sys
import threading
import time

import numpy as np

from .audio import encode_pcm
from .backends import AudioPart, TTS_TYPES
from .holos_frontend import FrontendError, UkrainianTextFrontend
from .holos_runtime import (HolosResident, MAX_OUTPUT_SECONDS, MAX_PHONEMES, SAMPLE_RATE)
from .deploy import bootstrap_holos_frontend as deployment
from .voice_profiles import synthesis_reference, guard_profile_output


class HolosFrontendRejected(ValueError):
    pass


class HolosNumericTextUnsupported(HolosFrontendRejected):
    pass


class HolosMixedOrUnsupportedSymbols(HolosFrontendRejected):
    pass


class HolosAbbreviationUnsupported(HolosFrontendRejected):
    pass


class HolosPhonemeVocabularyUnsupported(HolosFrontendRejected):
    pass


FRONTEND_ERRORS = {
    'numeric_verbalization_unsupported': HolosNumericTextUnsupported,
    'unsupported_input_symbols': HolosMixedOrUnsupportedSymbols,
    'abbreviation_verbalization_unsupported': HolosAbbreviationUnsupported,
    'unsupported_model_symbols': HolosPhonemeVocabularyUnsupported,
}


def validate_config(config):
    allowed = {'backend', 'model_path', 'device', 'threads', 'seed', 'chunk_frames',
               'frontend_profile', 'require_runtime_profile'}
    if (not isinstance(config, dict) or set(config) - allowed or config.get('backend') != 'holos_live'
            or config.get('require_runtime_profile', True) is not True):
        raise ValueError('Holos live requires profiles and forbids fixed voice configuration')
    if not isinstance(config.get('model_path'), str):
        raise ValueError('Holos model_path must be an existing absolute local directory')
    device = config.get('device', 'cuda:0')
    if not isinstance(device, str) or device != 'cpu' and not re.fullmatch(r'cuda:[01]', device):
        raise ValueError('Holos device must be cpu, cuda:0 or cuda:1')
    for field, default, low, high in [('threads', 2, 1, 4), ('chunk_frames', 20, 4, 40),
                                    ('seed', 20261218, 0, 2**31 - 1)]:
        value = config.get(field, default)
        if type(value) is not int or not low <= value <= high:
            raise ValueError('invalid Holos live ' + field)
    profile = config.get('frontend_profile', 'official_default')
    if profile not in ('official_default', 'cpu_fast_candidate'):
        raise ValueError('unsupported Holos Ukrainian frontend profile')
    selected = os.environ.get('EMERGMESH_HOLOS_FRONTEND_PROFILE')
    if selected is not None and profile != selected:
        raise ValueError('Holos config and launched frontend profile differ')
    return profile


class HolosLiveTTS:
    languages = frozenset(('uk',))
    profile_languages = languages
    streaming = 'native_audio_chunks'
    runtime_voice_profiles = True
    require_runtime_profile = True
    prosody_controls = ()  # No claim of source pitch/emotion/rhythm transfer.
    model_revision = deployment.base.REVISION

    def __init__(self, config):
        started = time.monotonic_ns()
        profile = validate_config(config)
        lock, _ = deployment.load_lock()
        deployment.verify_local_assets(deployment.ROOT, lock, profile)
        self.runtime = HolosResident(config)
        self.frontend = UkrainianTextFrontend(profile=profile, vocabulary=self.runtime.vocabulary)
        self.lock = threading.Lock()
        self._profile_poisoned = False
        self.last_diagnostics = {}
        # These contain fixed resource/CPU-inventory data only, never a speaker.
        self.runtime_evidence = dict(self.runtime.evidence)
        self.frontend_evidence = dict(self.frontend.runtime_evidence)
        model_load_ms = (time.monotonic_ns() - started) / 1e6
        from .holos_warmup import warmup
        # Mandatory startup-only synthetic work, before the HTTP listener exists.
        # Failure aborts construction; no capability or fallback voice is served.
        warmup_started = time.monotonic_ns()
        try:
            with self.lock:
                self.warmup_evidence = warmup(self.runtime, self.frontend)
        except Exception as error:
            print(json.dumps({'event': 'holos_live_startup_failed', 'stage': 'nonhuman_warmup',
                'model_load_with_integrity_ms': model_load_ms,
                'warmup_elapsed_ms': (time.monotonic_ns() - warmup_started) / 1e6,
                'error_type': type(error).__name__, 'human_profiles_read': 0,
                'end_to_end_latency_ms': None}, allow_nan=False), flush=True)
            raise
        self.startup_evidence = {'model_load_with_integrity_ms': model_load_ms,
            'warmup': dict(self.warmup_evidence), 'ready_after_ms': (time.monotonic_ns() - started) / 1e6,
            'live_voice_profile_created': False, 'end_to_end_latency_ms': None}
        print(json.dumps({'event': 'holos_live_startup_complete', **self.startup_evidence}, allow_nan=False), flush=True)

    def synthesize(self, text, language, prosody, *, voice_profile=None, voice_binding=None):
        if language != 'uk':
            raise HolosFrontendRejected('unsupported_language')
        with synthesis_reference(voice_profile, voice_binding, required=True) as reference:
            with self.lock:
                if self._profile_poisoned:
                    raise RuntimeError('Holos cleanup failed; worker process recycle required')
                check = lambda: guard_profile_output(voice_profile, voice_binding)
                check()
                self.last_diagnostics = {
                    'frontend_scope': 'offline_uk_lexical_text',
                    'frontend_included_in_synthesis_measurement': True,
                    'incremental_text_input': False, 'reference_encoding_included_each_call': True,
                    'reference_embedding_retained_after_call': False,
                    'identity_quality_validated': False, 'source_prosody_transfer_validated': False,
                    'prosody_hints_applied': [], 'speed': 1., 'precision': 'float32',
                    'clipped_samples': 0, 'peak_abs_float': 0., 'sample_count': 0,
                }
                try:
                    result = self.frontend.convert(text, language)
                except FrontendError as error:
                    self.last_diagnostics['frontend_failure'] = dict(error.diagnostics)
                    # The existing TTS wire reports error class, not exception
                    # text. Keep unsupported text failures explicit on that wire.
                    raise FRONTEND_ERRORS.get(error.code, HolosFrontendRejected)(error.code) from None
                self.last_diagnostics['frontend'] = dict(result.diagnostics)
                if (not 1 <= len(result.phonemes) <= MAX_PHONEMES
                        or set(result.phonemes) - self.runtime.vocabulary):
                    raise HolosPhonemeVocabularyUnsupported('unsupported_or_oversized_phoneme_sequence')
                check()
                voice = iterator = native = values = samples = None
                completed = False
                try:
                    with self.runtime.inference_context():
                        self.runtime.begin()
                        check()
                        started = time.monotonic_ns()
                        voice, reference_evidence = self.runtime.reference_vector(reference, check)
                        check()
                        if not self.runtime.valid_vector(voice):
                            raise ValueError('invalid live reference vector')
                        self.runtime.synchronize()
                        self.last_diagnostics.update(reference_evidence)
                        self.last_diagnostics['reference_encoding_ms'] = (time.monotonic_ns() - started) / 1e6
                        check()
                        iterator = iter(self.runtime.stream(result.phonemes, voice))
                        while True:
                            check()  # No next native fragment starts after revoke.
                            try:
                                native = next(iterator)
                            except StopIteration:
                                completed = True
                                check()
                                break
                            check()  # Discard work completed during a revoke.
                            values = native.detach().float().cpu().numpy()
                            if (values.ndim != 2 or values.shape[0] != 1
                                    or not 0 < values.size <= self.runtime.max_chunk_samples):
                                raise ValueError('native Holos chunk exceeds reviewed frame bounds')
                            samples = np.asarray(values[0], dtype=np.float32)
                            if not np.isfinite(samples).all():
                                raise ValueError('non-finite Holos native audio')
                            self.last_diagnostics['sample_count'] += samples.size
                            if self.last_diagnostics['sample_count'] > SAMPLE_RATE * MAX_OUTPUT_SECONDS:
                                raise ValueError('Holos output exceeds duration limit')
                            self.last_diagnostics['peak_abs_float'] = max(
                                self.last_diagnostics['peak_abs_float'], float(np.max(np.abs(samples))))
                            self.last_diagnostics['clipped_samples'] += int(np.count_nonzero(np.abs(samples) > 1.))
                            pcm = encode_pcm(samples)
                            check()
                            yield AudioPart(pcm, SAMPLE_RATE, 1)
                            native = values = samples = None
                finally:
                    # Hash-reviewed Holos uses synchronous yield-from windows,
                    # not a hidden producer thread or per-speaker dictionaries.
                    # Hold the lock through iterator close AND CUDA completion.
                    active_error = sys.exc_info()[0] is not None
                    cleanup_failed = False
                    try:
                        if iterator is not None and hasattr(iterator, 'close'):
                            iterator.close()
                    except BaseException:
                        cleanup_failed = self._profile_poisoned = True
                    try:
                        self.runtime.synchronize()
                    except BaseException:
                        cleanup_failed = self._profile_poisoned = True
                    finally:
                        iterator = voice = native = values = samples = None
                    self.last_diagnostics['native_complete'] = completed
                    self.last_diagnostics['cleanup_requires_recycle'] = self._profile_poisoned
                    if cleanup_failed and not active_error:
                        raise RuntimeError('Holos cleanup failed; worker process recycle required') from None
                check()  # Normal return/done must also belong to a live lease.


@contextmanager
def registered_worker():
    previous = TTS_TYPES.get('holos_live')
    TTS_TYPES['holos_live'] = HolosLiveTTS
    try:
        yield
    finally:
        if previous is None:
            TTS_TYPES.pop('holos_live', None)
        else:
            TTS_TYPES['holos_live'] = previous


def load_worker_config(path):
    with Path(path).open('rb') as stream:
        raw = stream.read(128 * 1024 + 1)
    if len(raw) > 128 * 1024:
        raise ValueError('oversized Holos service configuration')
    config = json.loads(raw)
    if (not isinstance(config, dict) or set(config) != {'schema', 'voices', 'voice_identity'}
            or config.get('schema') != 'emergmesh.voice.tts.v2'
            or not isinstance(config.get('voices'), dict) or set(config['voices']) != {'uk'}):
        raise ValueError('the isolated Holos worker serves exactly the Ukrainian profile route')
    validate_config(config['voices']['uk'])
    return config


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=18867)
    parser.add_argument('--cert')
    parser.add_argument('--key')
    args = parser.parse_args(argv)
    token = os.environ.get('EMERGMESH_TTS_TOKEN', '')
    if not 32 <= len(token) <= 4096:
        parser.error('EMERGMESH_TTS_TOKEN must contain 32+ characters')
    if not 1 <= args.port <= 65535 or bool(args.cert) != bool(args.key):
        parser.error('valid port and both TLS certificate/key required')
    context = None
    if args.cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.cert, args.key)
    if args.host not in ('127.0.0.1', '::1', 'localhost') and context is None:
        parser.error('non-loopback Holos TTS requires TLS')
    config = load_worker_config(args.config)
    from .voice_permissions import OperatorVoicePermissions
    policy = OperatorVoicePermissions.from_config(config['voice_identity'])
    if policy is None or policy.identity_required is not True:
        parser.error('a trusted permission store with identity_required=true is mandatory')
    if not 2 <= policy.target_seconds <= 12:
        parser.error('Holos live requires a profile enrollment target of 2..12 seconds')
    from aiohttp import web
    from .tts_worker import create_app
    with registered_worker():
        voice = TTS_TYPES['holos_live'](config['voices']['uk'])
        web.run_app(create_app({'uk': voice}, token, voice_policy=policy),
                    host=args.host, port=args.port, ssl_context=context, access_log=None)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
