"""Measured startup-only warmup with public text and a non-human test signal.

No human audio, permission grant or profile is read or manufactured here. This
function is not a synthesis fallback and sends no audio to a caller. The HTTP
worker starts only after it succeeds. Native calls have cooperative phase
deadlines; the process supervisor owns the outer startup wall-time limit.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
import wave

import numpy as np

from .audio import encode_pcm
from .holos_runtime import MAX_OUTPUT_SECONDS, MAX_PHONEMES, SAMPLE_RATE


CORPUS = Path(__file__).with_name('corpus') / 'tts_fixed' / 'manifest.json'
LICENSE_SHA256 = '1ca3ca97e5e52c069fcbafd82787c205ef0c8a9335eaf265bdf3690268b69a74'
SOURCE_TEXT_SHA256 = '8c1b80ddc8b9b34814255f55bc95b4067e132a2355905b21b025ce6e07ab8eec'


def public_warmup_text():
    with CORPUS.open('rb') as stream:
        raw = stream.read(32769)
    if len(raw) > 32768:
        raise ValueError('oversized public warmup text corpus')
    corpus = json.loads(raw)
    entries = [item for item in corpus.get('texts', []) if item.get('id') == 'uk_neutral']
    if len(entries) != 1:
        raise ValueError('public Ukrainian warmup source is missing or ambiguous')
    entry = entries[0]
    text = entry.get('text')
    if (not isinstance(text, str) or entry.get('language') != 'uk'
            or entry.get('sha256') != SOURCE_TEXT_SHA256
            or hashlib.sha256(text.encode()).hexdigest() != SOURCE_TEXT_SHA256
            or entry.get('license') != {'id': 'CC0-1.0', 'file': 'LICENSE.txt', 'sha256': LICENSE_SHA256}):
        raise ValueError('public warmup text/provenance changed')
    license_path = CORPUS.with_name('LICENSE.txt')
    with license_path.open('rb') as stream:
        license_bytes = stream.read(32769)
    if len(license_bytes) > 32768 or hashlib.sha256(license_bytes).hexdigest() != LICENSE_SHA256:
        raise ValueError('public warmup text license changed')
    phrase = text.split('.', 1)[0] + '.'
    if phrase != 'Вітаю.':
        raise ValueError('unexpected public warmup phrase')
    return phrase


def write_nonhuman_reference(path):
    """Six seconds of deterministic tones/noise; contains no recorded speech."""
    rate, seconds = 48000, 6
    timeline = np.arange(rate * seconds, dtype=np.float64) / rate
    random = np.random.default_rng(20261218)
    signal = (.04 * np.sin(2 * np.pi * 173 * timeline)
              + .025 * np.sin(2 * np.pi * 431 * timeline)
              + .002 * random.standard_normal(timeline.shape))
    signal *= .8 + .2 * np.sin(2 * np.pi * 1.7 * timeline)
    pcm = encode_pcm(np.stack((signal, .8 * signal), axis=1))
    descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, 'wb') as stream, wave.open(stream, 'wb') as wav:
        wav.setnchannels(2)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(pcm)
    return {'reference_kind': 'deterministic_nonhuman_tones_and_noise',
            'reference_pcm_sha256': hashlib.sha256(pcm).hexdigest(),
            'reference_rate': rate, 'reference_channels': 2, 'reference_seconds': seconds,
            'reference_seed': 20261218, 'recorded_human_voice': False}


def warmup(runtime, frontend, *, max_seconds=60., clock=time.monotonic):
    if type(max_seconds) not in (int, float) or not 1 <= max_seconds <= 120:
        raise ValueError('warmup phase deadline must be 1..120 seconds')
    started = clock()
    def check_deadline():
        if clock() - started > max_seconds:
            raise TimeoutError('Holos startup warmup exceeded its cooperative deadline')
    evidence = {'scope': 'startup_only_nonhuman_warmup', 'status': 'started',
                'human_profiles_read': 0, 'consent_grants_created': 0,
                'audio_forwarded': False, 'output_retained': False,
                'reference_embedding_retained': False, 'identity_quality_validated': False,
                'source_prosody_transfer_validated': False, 'deadline_seconds': max_seconds,
                'deadline_kind': 'between_native_phases_not_native_preemption',
                'chunks': 0, 'sample_count': 0, 'clipped_samples': 0}
    text = public_warmup_text()
    evidence.update(text_sha256=hashlib.sha256(text.encode()).hexdigest(),
                    source_text_sha256=SOURCE_TEXT_SHA256, text_license='CC0-1.0')
    voice = iterator = native = values = None
    try:
        with tempfile.TemporaryDirectory(prefix='emergmesh-holos-nonhuman-warmup-') as name:
            reference = Path(name) / 'nonhuman.wav'
            evidence.update(write_nonhuman_reference(reference))
            check_deadline()
            part_started = clock()
            result = frontend.convert(text, 'uk')
            evidence['frontend_ms'] = (clock() - part_started) * 1000
            if (not 1 <= len(result.phonemes) <= MAX_PHONEMES
                    or set(result.phonemes) - runtime.vocabulary):
                raise ValueError('warmup phonemes do not match the reviewed model vocabulary')
            check_deadline()
            with runtime.inference_context():
                runtime.begin()
                part_started = clock()
                voice, _ = runtime.reference_vector(reference, check_deadline)
                check_deadline()
                if not runtime.valid_vector(voice):
                    raise ValueError('invalid synthetic warmup vector')
                runtime.synchronize()
                evidence['reference_encoding_ms'] = (clock() - part_started) * 1000
                iterator = iter(runtime.stream(result.phonemes, voice))
                while True:
                    check_deadline()
                    try:
                        native = next(iterator)
                    except StopIteration:
                        break
                    check_deadline()
                    values = native.detach().float().cpu().numpy()
                    if (values.ndim != 2 or values.shape[0] != 1
                            or not 0 < values.size <= runtime.max_chunk_samples
                            or not np.isfinite(values).all()):
                        raise ValueError('invalid native startup warmup chunk')
                    evidence.setdefault('first_native_chunk_from_warmup_start_ms', (clock() - started) * 1000)
                    evidence['chunks'] += 1
                    evidence['sample_count'] += int(values.size)
                    evidence['clipped_samples'] += int(np.count_nonzero(np.abs(values) > 1.))
                    if evidence['sample_count'] > SAMPLE_RATE * MAX_OUTPUT_SECONDS:
                        raise ValueError('startup warmup output exceeds its duration budget')
                    native = values = None  # Discard; never buffer as a live voice.
                if evidence['sample_count'] == 0:
                    raise ValueError('startup warmup generated no audio')
    finally:
        try:
            if iterator is not None and hasattr(iterator, 'close'):
                iterator.close()
        finally:
            try:
                runtime.synchronize()
            finally:
                voice = iterator = native = values = None
    check_deadline()
    evidence.update(status='ok', total_ms=(clock() - started) * 1000,
                    discarded_output_seconds=evidence['sample_count'] / SAMPLE_RATE)
    return evidence
