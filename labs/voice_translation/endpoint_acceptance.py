"""Bounded real Windows virtual-loopback acceptance for the R02 endpoint.

Plays a hash-verified, licensed FLEURS excerpt into explicitly selected virtual
playback buses. Only those buses and the distinct translated-output loopbacks
are recorded. This module never selects a physical microphone, changes system
defaults/routing, starts a GUI, clones a voice or controls a remote service.

Each default invocation supervises its own child process for at most 60 s.
Loopback activity timestamps are observations of record() returns, with a
sample-position estimate. Neither is a DAC or calibrated mouth-to-ear clock.
"""
from __future__ import annotations

import argparse
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import queue
import re
import subprocess
import sys
import threading
import time
import warnings
import wave

import numpy as np
from scipy import signal

from .audio import PCMFrame, decode_pcm, encode_pcm
from .endpoint import Endpoint, EndpointConfig, MODES, PACKET_FRAMES, RATE, SoundcardBackend, validate_routes
from .wasapi_mmcss import WasapiThreadProbe


SCHEMA = 'emergmesh.endpoint-acceptance.v1'
MAX_PASS_SECONDS = 60
ACTIVITY_RMS = .0015
QUIET_PEAK = .004
PROBE_SECONDS = .8
VOICE_IDENTITY_ALLOWED = False


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def read_json(path, limit=1_048_576):
    raw = Path(path).read_bytes()
    if len(raw) > limit:
        raise ValueError('JSON input exceeds bound')
    value = json.loads(raw)
    if type(value) is not dict:
        raise ValueError('JSON object required')
    return value, raw


def corpus_member(root, relative):
    if not isinstance(relative, str) or not relative or '\\' in relative or ':' in relative:
        raise ValueError('invalid corpus member path')
    parts = PurePosixPath(relative)
    if parts.is_absolute() or '..' in parts.parts:
        raise ValueError('corpus member must remain within its manifest directory')
    path = root.joinpath(*parts.parts).resolve(strict=True)
    if not path.is_relative_to(root) or not path.is_file():
        raise ValueError('corpus member escaped its manifest directory')
    return path


@dataclass(frozen=True)
class SpeechClip:
    sample_id: str
    pcm48: bytes
    metadata: dict

    @property
    def frames(self):
        return len(self.pcm48) // 4

    @property
    def duration_s(self):
        return self.frames / RATE

    def samples(self):
        return decode_pcm(self.pcm48, RATE, 2)


def first_active_run(rows, since, until=math.inf, *, threshold=ACTIVITY_RMS, consecutive=3):
    """Energy activity only; neither calibrated VAD nor semantic-onset truth."""
    run = []
    for row in rows:
        if not since <= row['read_return_monotonic'] <= until:
            run = []
            continue
        if row['rms'] >= threshold:
            if run and row['sequence'] != run[-1]['sequence'] + 1:
                run = []
            run.append(row)
            if len(run) >= consecutive:
                return run[0]
        else:
            run = []
    return None


def load_fleurs_clip(manifest_path, sample_id, route, *, clip_seconds=6.0, peak_limit=.12):
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,120}', sample_id):
        raise ValueError('invalid sample ID')
    if not 2 <= clip_seconds <= 20 or not .01 <= peak_limit <= .2:
        raise ValueError('invalid fixed fixture duration or peak limit')
    manifest_path = Path(manifest_path).resolve(strict=True)
    root = manifest_path.parent
    manifest, manifest_raw = read_json(manifest_path)
    if manifest.get('schema') != 'emergmesh.voice-corpus.v1':
        raise ValueError('unsupported corpus manifest')
    matches = [row for row in manifest.get('samples', []) if row.get('id') == sample_id]
    if len(matches) != 1:
        raise ValueError('sample ID is missing or ambiguous')
    item = matches[0]
    consent, source = item.get('consent', {}), item.get('source', {})
    if (source.get('dataset') != 'google/fleurs' or consent.get('basis') != 'licensed_dataset'
            or consent.get('voice_identity_allowed') is not False
            or item.get('scenario_detail') != 'natural_read_speech_FLEURS_test'):
        raise ValueError('this runner requires licensed FLEURS read speech without identity transfer')
    license_path = corpus_member(root, consent.get('file'))
    license_data, license_raw = read_json(license_path, 65536)
    if (sha256(license_raw) != consent.get('sha256') or license_data.get('license') != 'CC-BY-4.0'
            or license_data.get('voice_identity_allowed') is not False):
        raise ValueError('license evidence did not match the fixed corpus')
    language = item.get('language')
    if (language not in ('ru', 'uk', 'en') or route.source_lang not in ('auto', language)
            or item.get('direction') != language + '->' + route.target_lang):
        raise ValueError('sample language/direction differs from the selected route')
    path = corpus_member(root, item.get('path'))
    raw_file = path.read_bytes()
    if len(raw_file) > 8_000_000 or sha256(raw_file) != item.get('sha256'):
        raise ValueError('speech WAV hash/size differs from its manifest')
    with wave.open(str(path), 'rb') as wav:
        rate, channels, count = wav.getframerate(), wav.getnchannels(), wav.getnframes()
        if wav.getsampwidth() != 2 or wav.getcomptype() != 'NONE' or not 0 < count <= rate * 20:
            raise ValueError('fixture must be bounded PCM16 WAV')
        pcm = wav.readframes(min(count, round(clip_seconds * rate)))
    source_frame = PCMFrame(pcm, rate, channels, 0, 0.0)
    # Keep interpolation overshoot in float until the fixed fixture gain has
    # been applied. Encoding a resampled PCMFrame here would clip first and
    # add a second quantization before the final playback fixture is encoded.
    samples = source_frame.samples()
    source_full_scale_samples = int(np.count_nonzero((samples <= -1) | (samples >= 32767 / 32768)))
    if rate != RATE:
        divisor = math.gcd(rate, RATE)
        samples = signal.resample_poly(samples, RATE // divisor, rate // divisor, axis=0)
    if samples.ndim == 1:
        samples = np.column_stack((samples, samples))
    peak = float(np.max(np.abs(samples)))
    if peak < .005:
        raise ValueError('selected excerpt has insufficient signal for this read-speech test')
    gain = min(1.0, peak_limit / peak)
    encoded = encode_pcm(samples * gain)
    return SpeechClip(sample_id, encoded, {
        'sample_id': sample_id, 'manifest_sha256': sha256(manifest_raw), 'file_sha256': sha256(raw_file),
        'dataset': 'google/fleurs', 'revision': source.get('revision'), 'language': language,
        'requested_direction': item['direction'], 'license': 'CC-BY-4.0',
        'license_sha256': sha256(license_raw), 'attribution': license_data.get('attribution'),
        'voice_identity_used': False, 'original_sample_rate': rate, 'original_channels': channels,
        'source_excerpt_start_frame': 0, 'source_excerpt_frames': source_frame.frames,
        'prepared_sample_rate': RATE, 'prepared_channels': 2, 'prepared_pcm_sha256': sha256(encoded),
        'fixture_gain': gain, 'prepared_peak_limit': peak_limit,
        'source_full_scale_sample_count': source_full_scale_samples,
        'resampled_float_peak_before_fixed_gain': peak, 'prepared_pcm16_encode_count': 1,
        'conversion': 'whole-excerpt float polyphase resample, fixed attenuation, one PCM16 encode; no AGC',
        'original_bandwidth_not_restored_by_upsampling': rate < RATE,
        'speech_kind': 'natural_read_speech; not a conversational/emotional/code-switch corpus',
    })


def validate_virtual_topology(config, inventory):
    validate_routes(config.routes, inventory)
    source_ids, sink_ids = [r.source_id for r in config.routes], [r.sink_id for r in config.routes]
    if len(set(source_ids + sink_ids)) != len(source_ids + sink_ids):
        raise ValueError('every fixture input and rendered output needs its own independent virtual bus')
    for identifier in source_ids + sink_ids:
        outputs = [d for d in inventory['outputs'] if d['id'] == identifier]
        loops = [d for d in inventory['inputs'] if d['id'] == identifier and d['is_loopback']]
        if len(outputs) != 1 or len(loops) != 1:
            raise ValueError('exact playback endpoint and its loopback are required')
        if (outputs[0]['channels'] < 2 or loops[0]['channels'] < 2
                or not any(word in outputs[0]['name'].lower() for word in ('voicemeeter', 'vb-audio', 'virtual'))):
            raise ValueError('physical or unrecognized non-virtual endpoint refused')
    return True


class EventLog:
    def __init__(self, path):
        self.file = Path(path).open('x', encoding='utf-8')
        self.lock = threading.Lock()
        self.rows = deque(maxlen=15000)

    def add(self, event, **fields):
        row = dict(event=event, at_monotonic=time.monotonic(), **fields)
        with self.lock:
            if len(self.rows) >= self.rows.maxlen:
                raise RuntimeError('acceptance event bound exceeded')
            self.rows.append(row)
            self.file.write(json.dumps(row, ensure_ascii=True) + '\n')
            self.file.flush()
        return row

    def close(self):
        self.file.close()


class WarningObserver:
    """One owned harness process: retain warnings with the emitting thread/context.

    A warning is evidence, never assumed harmless. This hook does not change
    audio buffers, timing, samples or the driver's discontinuity flags.
    """
    def __init__(self, log):
        self.log, self.local = log, threading.local()
        self.lock = threading.Lock()
        self.rows, self.total, self.discontinuities = [], 0, 0
        self.guard = None
        self.pending = queue.Queue(256)
        self.writer_stop = threading.Event()
        self.writer = None
        self.queue_drops, self.logged = 0, 0
        self.writer_error = None

    def _write(self):
        # SoundCard issues its warning before releasing the native capture
        # buffer. File/log locks must therefore never run in observe().
        while not self.writer_stop.is_set() or not self.pending.empty():
            try:
                row = self.pending.get(timeout=.05)
            except queue.Empty:
                continue
            try:
                self.log.add('audio_warning', **row,
                             warning_log_queue_delay_ns=max(0, time.perf_counter_ns() - row['warning_perf_counter_ns']))
                with self.lock:
                    self.logged += 1
            except Exception as error:
                with self.lock:
                    self.writer_error = type(error).__name__
                return
            finally:
                self.pending.task_done()

    @contextmanager
    def scope(self, label, operation, **details):
        previous = getattr(self.local, 'details', None)
        current = dict(owner_label=label, operation=operation, **details)
        self.local.details = current
        try:
            yield current
        finally:
            self.local.details = previous

    def start(self):
        if self.guard is not None:
            raise RuntimeError('warning observer already started')
        if self.writer is not None:
            raise RuntimeError('warning observer cannot be restarted')
        self.writer = threading.Thread(target=self._write, name='warning_evidence_writer', daemon=True)
        self.writer.start()
        self.guard = warnings.catch_warnings()
        self.guard.__enter__()
        warnings.simplefilter('always')
        self.previous_showwarning = warnings.showwarning
        warnings.showwarning = self.observe
        return self

    def observe(self, message, category, filename, lineno, file=None, line=None):
        row = dict(warning_monotonic=time.monotonic(), warning_perf_counter_ns=time.perf_counter_ns(),
                   category=category.__name__,
                   message=str(message)[:160], thread_name=threading.current_thread().name,
                   native_tid=threading.get_native_id(),
                   source_module=Path(filename).name, source_line=lineno,
                   **(getattr(self.local, 'details', None) or
                      {'owner_label': 'unattributed', 'operation': 'unknown'}))
        with self.lock:
            self.total += 1
            self.discontinuities += int('data discontinuity in recording' in row['message'])
            if len(self.rows) >= 256:
                return  # Count is retained and truncation is explicit in report.
            self.rows.append(row)
        try:
            self.pending.put_nowait(row)
        except queue.Full:
            # Retained report rows and mandatory warning counters remain intact.
            # An incomplete event journal is reported as an evidence failure.
            with self.lock:
                self.queue_drops += 1

    def snapshot(self):
        with self.lock:
            return [dict(row) for row in self.rows]

    def writer_status(self):
        with self.lock:
            return dict(writer_still_running=bool(self.writer and self.writer.is_alive()),
                        queued_events_dropped=self.queue_drops, events_written=self.logged,
                        retained_details=len(self.rows), pending_events=self.pending.qsize(),
                        writer_error_type=self.writer_error,
                        synchronous_file_io_in_warning_callback=False)

    def close(self):
        if self.guard is not None:
            warnings.showwarning = self.previous_showwarning
            self.guard.__exit__(None, None, None)
            self.guard = None
        self.writer_stop.set()
        if self.writer is not None:
            self.writer.join(timeout=1.)

    def __enter__(self):
        return self.start()

    def __exit__(self, *_):
        self.close()


@contextmanager
def observed_recorder(backend, identifier, label, observer):
    """Same native recorder/read call, with contextual warning provenance only."""
    if observer is None:
        with backend.recorder(identifier) as native:
            yield native
        return
    with observer.scope(label, 'recorder_open') as lifecycle:
        with backend.recorder(identifier) as native:
            lifecycle['operation'] = 'recorder_idle'
            class Recorder:
                sequence = 0
                def record(self, numframes):
                    sequence, self.sequence = self.sequence, self.sequence + 1
                    with observer.scope(label, 'record', read_sequence=sequence,
                                        requested_frames=numframes):
                        return native.record(numframes=numframes)
            try:
                yield Recorder()
            finally:
                lifecycle['operation'] = 'recorder_close'


class ObservedBackend:
    """Evidence around the real player; does not replace or simulate it."""
    def __init__(self, backend, log, routes, warning_observer=None):
        self.backend, self.log, self.warning_observer = backend, log, warning_observer
        self.direction_by_sink = {r.sink_id: r.direction for r in routes}
        self.direction_by_source = {r.source_id: r.direction for r in routes}

    def inventory(self):
        return self.backend.inventory()

    def recorder(self, source_id):
        label = self.direction_by_source[source_id] + '.endpoint_capture'
        return observed_recorder(self.backend, source_id, label, self.warning_observer)

    @contextmanager
    def player(self, sink_id, rate):
        log, direction = self.log, self.direction_by_sink[sink_id]
        with self.backend.player(sink_id, rate) as native:
            log.add('endpoint_player_open', direction=direction, sample_rate=rate)
            class Player:
                def play(self, samples):
                    log.add('endpoint_player_call', direction=direction, sample_rate=rate, frames=len(samples))
                    native.play(samples)
            try:
                yield Player()
            finally:
                log.add('endpoint_player_closing', direction=direction, sample_rate=rate)
        log.add('endpoint_player_closed', direction=direction, sample_rate=rate)


class EvidenceEndpoint(Endpoint):
    def __init__(self, *args, evidence, **kwargs):
        self.evidence = evidence
        super().__init__(*args, **kwargs)

    def report(self, event, **fields):
        super().report(event, **fields)
        self.evidence.add('endpoint_' + event, **fields)

    def receive_control(self, value):
        super().receive_control(value)
        if value.get('type') in ('configured', 'segment', 'segment_end', 'dropped', 'error'):
            allowed = ('type', 'direction', 'epoch', 'source_start_frame', 'source_frames', 'source_rate',
                       'capture_monotonic', 'speech_onset_monotonic', 'code', 'error_type',
                       'tts_first_chunk_ms', 'tts_elapsed_ms', 'server_since_enqueue_ms')
            fields = {key: value[key] for key in allowed if key in value}
            for key in ('source_text', 'translated_text'):
                if isinstance(value.get(key), str):
                    fields[key] = value[key][:1024]
            self.evidence.add('worker_control', **fields)

    def receive_audio(self, packet):
        accepted = super().receive_audio(packet)
        self.evidence.add('worker_audio', direction=packet.direction, epoch=packet.epoch,
                          source_start_frame=packet.frame.source_start_frame,
                          sample_rate=packet.frame.sample_rate, frames=packet.frame.frames, accepted=accepted)
        return accepted


class LoopbackTrace:
    """One exact loopback, continuously written as PCM48 with real read clocks."""
    def __init__(self, backend, identifier, label, directory, stop, deadline, log, warning_observer=None):
        self.backend, self.identifier, self.label = backend, identifier, label
        self.path = Path(directory) / (label + '.wav')
        self.clock_path = Path(directory) / (label + '.clocks.jsonl')
        self.stop, self.deadline, self.log = stop, deadline, log
        self.warning_observer = warning_observer
        self.rows, self.error = [], None
        self.lock = threading.Lock()
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self.run, name=label, daemon=True)

    def snapshot(self):
        with self.lock:
            return list(self.rows)

    def run(self):
        try:
            with wave.open(str(self.path), 'wb') as wav, self.clock_path.open('x', encoding='utf-8') as clocks:
                wav.setnchannels(2)
                wav.setsampwidth(2)
                wav.setframerate(RATE)
                with observed_recorder(self.backend, self.identifier, self.label, self.warning_observer) as recorder:
                    self.ready.set()
                    for sequence in range(MAX_PASS_SECONDS * 50):
                        if self.stop.is_set() or time.monotonic() >= self.deadline:
                            break
                        started = time.monotonic()
                        started_perf_ns = time.perf_counter_ns()
                        samples = np.asarray(recorder.record(numframes=PACKET_FRAMES))
                        returned_perf_ns = time.perf_counter_ns()
                        returned = time.monotonic()
                        if samples.shape != (PACKET_FRAMES, 2) or not np.isfinite(samples).all():
                            raise ValueError('unexpected loopback capture format')
                        pcm = encode_pcm(samples)
                        # writeframes patches the WAV length after each block;
                        # a supervisor timeout retains a readable partial file.
                        wav.writeframes(pcm)
                        row = {'sequence': sequence, 'source_start_frame': sequence * PACKET_FRAMES,
                               'frames': PACKET_FRAMES, 'read_started_monotonic': started,
                               'read_return_monotonic': returned,
                               'read_started_perf_counter_ns': started_perf_ns,
                               'read_return_perf_counter_ns': returned_perf_ns,
                               'rms': float(np.sqrt(np.mean(samples * samples))),
                               'peak': float(np.max(np.abs(samples))),
                               'clip_fraction': float(np.mean(np.abs(samples) >= .999))}
                        with self.lock:
                            self.rows.append(row)
                        clocks.write(json.dumps(row) + '\n')
                        clocks.flush()
        except Exception as error:
            self.error = type(error).__name__
            self.log.add('loopback_failed', label=self.label, error_type=self.error)
            self.stop.set()
        finally:
            self.ready.set()


class FixturePlayer:
    """Persistent selected virtual output; zero frames keep the loopback clock live."""
    def __init__(self, backend, identifier, label, stop, deadline, log):
        self.backend, self.identifier, self.label = backend, identifier, label
        self.stop, self.deadline, self.log = stop, deadline, log
        self.commands = queue.Queue(1)
        self.ready = threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self.run, name=label, daemon=True)

    def submit(self, pcm, phase):
        completed = threading.Event()
        self.commands.put_nowait((pcm, phase, completed))
        return completed

    def run(self):
        silence = np.zeros((PACKET_FRAMES, 2), dtype=np.float32)
        current, phase, completed, position = None, None, None, 0
        try:
            with self.backend.player(self.identifier, RATE) as player:
                self.ready.set()
                while not self.stop.is_set() and time.monotonic() < self.deadline:
                    if current is None:
                        try:
                            pcm, phase, completed = self.commands.get_nowait()
                            current, position = decode_pcm(pcm, RATE, 2), 0
                            self.log.add('fixture_submit_start', label=self.label, phase=phase, frames=len(current))
                        except queue.Empty:
                            pass
                    block = silence
                    if current is not None:
                        count = min(PACKET_FRAMES, len(current) - position)
                        block = np.zeros_like(silence)
                        block[:count] = current[position:position + count]
                        position += count
                    player.play(block)
                    if current is not None and position == len(current):
                        self.log.add('fixture_submit_complete', label=self.label, phase=phase)
                        current = None
                        completed.set()
                        self.commands.task_done()
        except Exception as error:
            self.error = type(error).__name__
            self.log.add('fixture_player_failed', label=self.label, error_type=self.error)
            self.stop.set()
        finally:
            self.ready.set()


def observed_onset(trace, since, until=math.inf, threshold=ACTIVITY_RMS):
    rows = trace.snapshot()
    row = first_active_run(rows, since, until, threshold=threshold)
    if row is None:
        return None
    with wave.open(str(trace.path), 'rb') as wav:
        wav.setpos(row['source_start_frame'])
        block = decode_pcm(wav.readframes(row['frames']), RATE, 2)
    active = np.flatnonzero(np.max(np.abs(block), axis=1) >= threshold)
    offset = int(active[0]) if len(active) else 0
    return {'wav_frame': row['source_start_frame'] + offset,
            'read_return_monotonic': row['read_return_monotonic'],
            'sample_monotonic_estimate': row['read_return_monotonic'] - row['frames'] / RATE + offset / RATE,
            'method': '3 consecutive 20ms RMS windows; first amplitude threshold sample in first window',
            'threshold_rms': threshold, 'calibrated_voice_activity': False}


def onset_metrics(source, output):
    if source is None or output is None:
        return {'observed_loopback_read_return_delta_ms': None, 'sample_adjusted_loopback_delta_ms': None,
                'input_onset': source, 'output_onset': output, 'onset_to_dac_ms': None,
                'device_buffer_clock_uncertainty_ms': None, 'observed_order_nonnegative': None}
    return {'observed_loopback_read_return_delta_ms':
                (output['read_return_monotonic'] - source['read_return_monotonic']) * 1000,
            'sample_adjusted_loopback_delta_ms':
                (output['sample_monotonic_estimate'] - source['sample_monotonic_estimate']) * 1000,
            'input_onset': source, 'output_onset': output, 'onset_to_dac_ms': None,
            'device_buffer_clock_uncertainty_ms': None,
            'observed_order_nonnegative': output['read_return_monotonic'] >= source['read_return_monotonic']}


def mute_check_failures(control, continuity):
    """An unexercised mute/duplex condition cannot count as a successful test."""
    if control is None:
        return ['requested_mute_condition_not_observed']
    failures = []
    active = control['output_active_at_request']
    if not all(active.get(name) for name in control['directions']):
        failures.append('mute_was_not_exercised_during_observed_output_activity')
    if not control['other_direction_epochs_unchanged']:
        failures.append('muting_one_direction_changed_the_other_epoch')
    for name, continued in continuity.items():
        if not active.get(name) or not continued:
            failures.append(name + ':duplex_continuity_not_exercised_or_not_observed')
    return failures


def read_wav_samples(path):
    """Decode one bounded recording artifact, which may span many wire frames.

    The pass can record up to 60 seconds. Its WAV is not a single inference
    frame: decode_pcm/PCMFrame keep their independent 30-second limit.
    """
    try:
        with wave.open(str(path), 'rb') as wav:
            frames = wav.getnframes()
            if (wav.getframerate() != RATE or wav.getnchannels() != 2
                    or wav.getsampwidth() != 2 or wav.getcomptype() != 'NONE'
                    or not 0 < frames <= RATE * MAX_PASS_SECONDS):
                raise ValueError('invalid recorded artifact format/bound')
            # One extra frame also exposes an incomplete trailing frame in
            # the declared data chunk. Reading remains bounded by 60s + 1 frame.
            pcm = wav.readframes(frames + 1)
    except (wave.Error, EOFError) as error:
        raise ValueError('invalid recorded artifact WAV header') from error
    if len(pcm) != frames * 2 * 2:
        raise ValueError('recorded artifact PCM length differs from its declared frames')
    # Explicit artifact checks above precede the only full-recording decode.
    # Preserve the same PCM16 scale and float32 shape as the frame decoder.
    return np.frombuffer(pcm, dtype='<i2').astype(np.float32).reshape(-1, 2) / 32768.0


def original_similarity(source, candidate):
    """Compare a two-second source excerpt with output, allowing a fixed delay/gain."""
    if len(source) < RATE // 5 or len(candidate) < min(len(source), RATE * 2):
        return None
    reference = np.asarray(source[:RATE * 2], dtype=np.float64)
    candidate = np.asarray(candidate, dtype=np.float64)
    reference = reference.mean(axis=1)
    candidate = candidate.mean(axis=1)
    reference -= reference.mean()
    energy = float(np.dot(reference, reference))
    if energy < 1e-10:
        return None
    correlations = signal.correlate(candidate, reference, mode='valid', method='fft')
    index = int(np.argmax(np.abs(correlations)))
    matched = candidate[index:index + len(reference)]
    denominator = float(np.linalg.norm(reference) * np.linalg.norm(matched))
    correlation = float(correlations[index] / denominator) if denominator else 0.0
    gain = float(np.dot(matched, reference) / energy)
    return {'normalized_correlation': correlation, 'alignment_frames': index,
            'fitted_gain': gain, 'waveforms_modified_for_comparison': False,
            'comparison_scope': 'source loopback versus output loopback; delay/gain fitting only in analysis'}


def complete_similarity(source, candidate):
    """All fixture frames, one fixed delay, both channels; never repair the audio."""
    reference = np.asarray(source, dtype=np.float64)
    candidate = np.asarray(candidate, dtype=np.float64)
    if (reference.ndim != 2 or candidate.ndim != 2 or reference.shape[1] != 2
            or candidate.shape[1] != 2 or len(reference) > RATE * 20
            or len(candidate) > RATE * MAX_PASS_SECONDS):
        raise ValueError('invalid complete waveform comparison format/bound')
    if len(reference) < RATE // 5 or len(candidate) < len(reference):
        return None
    a, b = reference[:, 0], candidate[:, 0]
    energy = float(np.dot(a, a))
    if energy < 1e-10:
        return None
    dots = signal.correlate(b, a, mode='valid', method='fft')
    cumulative = np.concatenate(([0.], np.cumsum(b * b)))
    window_energy = np.maximum(0, cumulative[len(a):] - cumulative[:-len(a)])
    denominator = np.sqrt(energy * window_energy)
    scores = np.divide(dots, denominator, out=np.zeros_like(dots), where=denominator > 1e-20)
    index = int(np.argmax(scores))
    matched = candidate[index:index + len(reference)]
    numerator = float(np.sum(reference * matched))
    both_energy = float(np.sum(reference * reference))
    both_denominator = math.sqrt(both_energy * float(np.sum(matched * matched)))
    return {'normalized_correlation': float(np.clip(numerator / both_denominator, -1, 1)) if both_denominator else 0.,
            'alignment_frames': index, 'fitted_gain': numerator / both_energy,
            'reference_frames': len(reference), 'reference_seconds': len(reference) / RATE,
            'channels_scored': 2, 'waveforms_modified_for_comparison': False,
            'time_warp_or_resample': False, 'comparison_scope': 'entire fixture; single integer alignment, no truncation'}


def complete_fixture_check(reference, source, output=None):
    """A separate criterion; the historical early-two-second metric is retained."""
    metrics = {'threshold_correlation': .9, 'input': complete_similarity(reference, source),
               'output': None, 'captured_input_to_output': None,
               'output_comparison_applicable': output is not None}
    checks = ['input']
    if output is not None:
        metrics['output'] = complete_similarity(reference, output)
        if metrics['input'] is not None:
            index = metrics['input']['alignment_frames']
            captured = source[index:index + len(reference)]
            metrics['captured_input_to_output'] = complete_similarity(captured, output)
        checks.extend(('output', 'captured_input_to_output'))
    metrics['failed_comparisons'] = [name for name in checks
                                    if metrics[name] is None or metrics[name]['normalized_correlation'] < .9]
    metrics['accepted'] = not metrics['failed_comparisons']
    return metrics


def phase_audio(trace, start, end):
    rows = [row for row in trace.snapshot() if start - .1 <= row['read_return_monotonic'] <= end + .25]
    if not rows:
        return np.empty((0, 2), dtype=np.float32)
    first, last = rows[0], rows[-1]
    return read_wav_samples(trace.path)[first['source_start_frame']:last['source_start_frame'] + last['frames']]


def prepare_plan(config_path, mode, timeout_s, clip_seconds):
    if mode not in MODES or type(timeout_s) not in (int, float) or not 10 <= timeout_s <= MAX_PASS_SECONDS:
        raise ValueError('invalid mode or bounded pass timeout')
    config_path = Path(config_path).resolve(strict=True)
    value, _ = read_json(config_path, 65536)
    if set(value) != {'connection_file', 'token_file', 'routes', 'corpus_manifest', 'samples'}:
        raise ValueError('invalid private acceptance configuration fields')
    connection, _ = read_json(Path(value['connection_file']), 65536)
    if 'routes' in connection:
        raise ValueError('acceptance routes must be explicit in the private harness configuration')
    routes = [dict(route, mode='Muted') for route in value['routes']]
    endpoint_config = EndpointConfig.from_dict(dict(connection, routes=routes))
    if set(value['samples']) != {r.direction for r in endpoint_config.routes}:
        raise ValueError('select exactly one fixed sample per configured direction')
    clips = {route.direction: load_fleurs_clip(value['corpus_manifest'], value['samples'][route.direction],
             route, clip_seconds=clip_seconds) for route in endpoint_config.routes}
    token_file = Path(value['token_file'])
    if not token_file.is_absolute() or not token_file.is_file():
        raise ValueError('an explicit existing private token file is required')
    return endpoint_config, clips, token_file


def write_wave(path, pcm):
    with wave.open(str(path), 'wb') as wav:
        wav.setnchannels(2)
        wav.setsampwidth(2)
        wav.setframerate(RATE)
        wav.writeframes(pcm)


def pass_timing_budget(timeout_s, clip_seconds, post_roll_s, recovery_wait_s, disconnect_wait_s=None):
    """Validate requested observation windows before opening any audio device.

    None preserves the historical equal disconnect/reconnect wait. A new
    explicit outage wait can reserve more of the same absolute deadline for
    loading models and observing a fresh connection, without changing retries.
    """
    if (not 10 <= timeout_s <= MAX_PASS_SECONDS or not 2 <= clip_seconds <= 20
            or not .3 <= post_roll_s <= 12 or not 0 <= recovery_wait_s <= 20):
        raise ValueError('test durations are outside bounded limits')
    if disconnect_wait_s is not None and (not recovery_wait_s or not .1 <= disconnect_wait_s <= 20):
        raise ValueError('explicit disconnect wait requires recovery and must be bounded')
    disconnect = recovery_wait_s if disconnect_wait_s is None else disconnect_wait_s
    required = 8 + clip_seconds + post_roll_s
    if recovery_wait_s:
        required += disconnect + recovery_wait_s + clip_seconds + post_roll_s
    if required > timeout_s - 3:
        raise ValueError('selected pass exceeds deadline including three-second cleanup reserve')
    return {'requested_disconnect_wait_s': disconnect_wait_s,
            'effective_disconnect_wait_s': disconnect, 'requested_recovery_wait_s': recovery_wait_s,
            'planned_pass_seconds': required, 'supervisor_timeout_s': timeout_s,
            'cleanup_reserve_s': 3}


def run_worker(args):
    # The supervisor creates this new output directory. No path/config/token
    # values are copied into public event/report fields.
    output = Path(args.output).resolve(strict=True)
    config, clips, token_file = prepare_plan(args.config, args.mode, args.timeout_s, args.clip_seconds)
    if args.mute_direction is not None and args.mute_direction not in clips:
        raise ValueError('selected mute direction is not configured')
    if args.original_direction is not None and (args.mode != 'Translated' or len(clips) != 2
                                                or args.original_direction not in clips):
        raise ValueError('an Original comparison route requires an explicit two-direction Translated pass')
    primary_modes = {name: 'Original' if name == args.original_direction else args.mode for name in clips}
    if args.recovery_wait_s and (args.mode != 'Translated' or args.mute_after_output_s is not None):
        raise ValueError('recovery observation requires an uninterrupted Translated pass')
    duration = max(clip.duration_s for clip in clips.values())
    timing = pass_timing_budget(args.timeout_s, duration, args.post_roll_s,
                               args.recovery_wait_s, args.disconnect_wait_s)
    if args.mode == 'Translated':
        token = token_file.read_text(encoding='utf-8').strip()
        if not 32 <= len(token) <= 4096 or any(not 33 <= ord(ch) <= 126 for ch in token):
            raise ValueError('private bearer is invalid')
        os.environ[config.token_env] = token
        del token
    audio_threads = WasapiThreadProbe(mmcss_audio=args.mmcss_audio)
    backend = SoundcardBackend(audio_thread_probe=audio_threads, native_buffer_ms=config.native_buffer_ms)
    inventory = backend.inventory()
    validate_virtual_topology(config, inventory)
    begin = time.monotonic()
    deadline = begin + args.timeout_s - 3
    stop = threading.Event()
    log = EventLog(output / 'events.jsonl')
    warning_observer = WarningObserver(log)
    endpoint = EvidenceEndpoint(config, backend=ObservedBackend(backend, log, config.routes, warning_observer), evidence=log)
    traces, players = {}, {}
    markers = {}
    report = {'schema': SCHEMA, 'status': 'running', 'mode': args.mode,
              'started_utc': datetime.now(timezone.utc).isoformat(), 'started_monotonic': begin,
              'sample_rate': RATE, 'channels': 2, 'actual_devices': 'Windows WASAPI virtual endpoints',
              'physical_microphone_opened': False, 'routing_or_defaults_changed': False,
              'voice_identity_used': False, 'dac_observed': False, 'onset_to_dac_ms': None,
              'speech_translation_semantics_verified': False,
              'output_truncated_for_control_test': args.mute_after_output_s is not None,
              'requested_modes': primary_modes,
              'mmcss_audio_requested': args.mmcss_audio,
              'native_buffer_ms_requested': config.native_buffer_ms,
              'recovery_observation_windows': timing,
              'actual_admission_max_start_age_s': config.max_start_age_s,
              'diagnostic_relaxed_admission_limit': config.max_start_age_s > 3.,
              'latency_goal_p95_s': 3.,
              'latency_goal_status': ('noncompliant_diagnostic_limit' if config.max_start_age_s > 3.
                                      else 'not_proven_by_this_pass'),
              'timing_scope': 'record() observations; uncalibrated capture-buffer offsets remain',
              'clock_metadata': {name: vars(time.get_clock_info(name))
                                 for name in ('monotonic', 'perf_counter')},
              'p50_ms': None, 'p95_ms': None, 'fixtures': {name: clip.metadata for name, clip in clips.items()}}
    (output / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    for route in config.routes:
        write_wave(output / (route.direction + '.fixture_pcm48.wav'), clips[route.direction].pcm48)
        for role, identifier in (('input', route.source_id), ('output', route.sink_id)):
            label = route.direction + '.' + role
            traces[label] = LoopbackTrace(backend, identifier, label, output, stop, deadline, log, warning_observer)
            players[label] = FixturePlayer(backend, identifier, label + '.clock_player', stop, deadline, log)

    def wait_for(predicate, seconds, reason):
        until = min(deadline, time.monotonic() + seconds)
        while time.monotonic() < until and not stop.is_set():
            maybe_mute()
            if predicate():
                return
            time.sleep(.01)
        raise RuntimeError(reason)

    def settle(seconds):
        until = time.monotonic() + seconds
        wait_for(lambda: time.monotonic() >= until, seconds + .05, 'pass_deadline_or_device_failure')

    def maybe_mute():
        if ('primary' not in markers or args.mute_after_output_s is None
                or 'requested_mute' in markers):
            return
        selected = [args.mute_direction] if args.mute_direction is not None else list(clips)
        detections = [first_active_run(traces[name + '.output'].snapshot(), markers['primary']) for name in selected]
        available = [row['read_return_monotonic'] for row in detections if row is not None]
        if available and time.monotonic() >= min(available) + args.mute_after_output_s:
            before = {name: route.session.epoch for name, route in endpoint.routes.items()}
            active_at_request = {name: any(row['rms'] >= ACTIVITY_RMS for row in
                                          traces[name + '.output'].snapshot()[-3:]) for name in clips}
            for name in selected:
                endpoint.set_mode(name, 'Muted')
            after = {name: route.session.epoch for name, route in endpoint.routes.items()}
            row = log.add('requested_mute', phase='primary', directions=selected,
                          output_active_at_request=active_at_request,
                          other_direction_epochs_unchanged=all(before[name] == after[name] for name in clips if name not in selected))
            markers['requested_mute'] = row['at_monotonic']
            report['mute_control'] = row

    def play_phase(phase, content, modes):
        for name, mode in modes.items():
            endpoint.set_mode(name, mode)
        settle(.15)
        markers[phase] = log.add('phase_start', phase=phase, modes=modes,
                                epochs={name: route.session.epoch for name, route in endpoint.routes.items()})['at_monotonic']
        completed = [players[name + '.input'].submit(pcm, phase) for name, pcm in content.items()]
        while not all(event.is_set() for event in completed):
            if stop.is_set() or time.monotonic() >= deadline:
                raise RuntimeError('pass_deadline_or_device_failure')
            maybe_mute()
            time.sleep(.01)
        log.add('phase_fixture_submitted', phase=phase)
        return markers.get('requested_mute')

    warning_observer.start()
    try:
        for trace in traces.values():
            trace.thread.start()
        for player in players.values():
            player.thread.start()
        endpoint.start(audio=True, network=args.mode == 'Translated')
        wait_for(lambda: all(item.ready.is_set() for item in [*traces.values(), *players.values()]),
                 3, 'audio_devices_not_ready')
        wait_for(lambda: all(len(trace.snapshot()) >= 15 for trace in traces.values()), 2, 'loopback_clock_not_observed')
        if any(max(row['peak'] for row in trace.snapshot()[-10:]) > QUIET_PEAK for trace in traces.values()):
            raise RuntimeError('selected_virtual_bus_is_already_active')
        if args.mode == 'Translated':
            wait_for(lambda: endpoint.network.state == 'connected', 5, 'real_worker_connection_not_ready')
        probe_content = {}
        for name, clip in clips.items():
            samples = clip.samples()
            blocks = len(samples) // PACKET_FRAMES
            energy = np.sqrt(np.mean(samples[:blocks * PACKET_FRAMES].reshape(blocks, PACKET_FRAMES, 2) ** 2, axis=(1, 2)))
            active = np.flatnonzero(energy >= ACTIVITY_RMS * 2)
            if len(active) == 0:
                raise RuntimeError('fixed_excerpt_has_no_probe_activity')
            start = max(0, int(active[0]) * PACKET_FRAMES - PACKET_FRAMES * 2)
            probe_content[name] = clip.pcm48[start * 4:(start + round(PROBE_SECONDS * RATE)) * 4]
        play_phase('muted_routing_check', probe_content, {name: 'Muted' for name in clips})
        settle(.4)
        for name in clips:
            if first_active_run(traces[name + '.input'].snapshot(), markers['muted_routing_check']) is None:
                raise RuntimeError('fixture_not_observed_on_selected_input')
            if first_active_run(traces[name + '.output'].snapshot(), markers['muted_routing_check']) is not None:
                raise RuntimeError('muted_output_or_external_digital_leak_detected')
        settle(.3)
        wait_for(lambda: all(all(row['rms'] < ACTIVITY_RMS for row in trace.snapshot()[-10:])
                             for trace in traces.values()), 1.5, 'routing_probe_tail_did_not_clear')
        play_phase('primary', {name: clip.pcm48 for name, clip in clips.items()},
                   primary_modes)
        settle(args.post_roll_s)
        markers['primary_end'] = log.add('phase_end', phase='primary')['at_monotonic']
        report['endpoint_at_primary_end'] = endpoint.snapshot()
        if args.recovery_wait_s:
            previous = {name: route.session.epoch for name, route in endpoint.routes.items()}
            log.add('awaiting_root_controlled_server_disconnect')
            wait_for(lambda: any(not route.session.connected for route in endpoint.routes.values()),
                     timing['effective_disconnect_wait_s'], 'external_disconnect_not_observed')
            markers['disconnected'] = log.add('observed_disconnected')['at_monotonic']
            wait_for(lambda: all(route.session.connected and route.session.epoch > previous[name]
                                 for name, route in endpoint.routes.items()),
                     args.recovery_wait_s, 'external_recovery_not_observed')
            markers['reconnected'] = log.add('observed_reconnected')['at_monotonic']
            settle(.3)
            play_phase('recovered', {name: clip.pcm48 for name, clip in clips.items()},
                       primary_modes)
            settle(args.post_roll_s)
            markers['recovered_end'] = log.add('phase_end', phase='recovered')['at_monotonic']
            report['endpoint_at_recovered_end'] = endpoint.snapshot()
        for name in clips:
            endpoint.set_mode(name, 'Muted')
        markers['final_mute'] = log.add('final_mute')['at_monotonic']
        settle(.3)
        report['status'] = 'observed'
    except Exception as error:
        report['status'] = 'failed'
        report['error_type'] = type(error).__name__
        # Only internal fixed reason codes, never an exception's private path,
        # server URL, certificate contents or bearer value.
        if type(error) is RuntimeError and re.fullmatch(r'[a-z_]{1,100}', str(error)):
            report['reason'] = str(error)
        log.add('pass_failed', error_type=type(error).__name__, reason=report.get('reason'))
    finally:
        report['endpoint_before_stop'] = endpoint.snapshot()
        endpoint.stop()
        stop.set()
        for item in [*traces.values(), *players.values()]:
            item.thread.join(max(0, min(.5, deadline + 1 - time.monotonic())))
        endpoint.join(timeout=.5)
        report['endpoint_snapshot'] = endpoint.snapshot()
        report['device_threads_still_running'] = [item.label for item in [*traces.values(), *players.values()] if item.thread.is_alive()]
        report['endpoint_threads_still_running'] = [thread.name for thread in endpoint.threads if thread.is_alive()]
        report['network_thread_still_running'] = bool(endpoint.network.thread and endpoint.network.thread.is_alive())
        report['wasapi_owner_observations'] = audio_threads.snapshot()
        warning_observer.close()
        report['warnings'] = warning_observer.snapshot()
        report['warning_count_total'] = warning_observer.total
        report['warning_details_truncated'] = warning_observer.total > len(report['warnings'])
        report['recording_discontinuity_warning_count'] = warning_observer.discontinuities
        report['warning_event_writer'] = warning_observer.writer_status()
        report['capture_continuity_status'] = ('discontinuity_reported' if warning_observer.discontinuities
            else 'no_discontinuity_warning_observed')
        if report['device_threads_still_running']:
            report['status'] = 'failed'
            report['reason'] = 'device_call_did_not_return_before_cleanup_deadline'
        elif report['endpoint_threads_still_running'] or report['network_thread_still_running']:
            report['status'] = 'failed'
            report['reason'] = 'endpoint_did_not_stop_before_cleanup_deadline'
        elif not report['wasapi_owner_observations']['requested_policy_and_cleanup_observed']:
            report['status'] = 'failed'
            report['reason'] = 'wasapi_owner_registration_or_telemetry_incomplete'
        elif (report['warning_event_writer']['writer_still_running']
                or report['warning_event_writer']['writer_error_type'] is not None
                or report['warning_event_writer']['queued_events_dropped']
                or report['warning_event_writer']['events_written'] != len(report['warnings'])):
            report['status'] = 'failed'
            report['reason'] = 'warning_evidence_writer_incomplete'
        report['markers'] = markers
        report['finished_monotonic'] = time.monotonic()
        report['elapsed_s'] = report['finished_monotonic'] - begin
        if (not report['device_threads_still_running'] and not report['endpoint_threads_still_running']
                and not report['network_thread_still_running']
                and not report['warning_event_writer']['writer_still_running']):
            log.close()

    report['directions'] = {}
    if not report['device_threads_still_running']:
        mode_failures = []
        mute_continuity = {}
        for name, clip in clips.items():
            mode = primary_modes[name]
            source_trace, output_trace = traces[name + '.input'], traces[name + '.output']
            source_rows, output_rows = source_trace.snapshot(), output_trace.snapshot()
            details = {'input_frames': sum(r['frames'] for r in source_rows),
                       'output_frames': sum(r['frames'] for r in output_rows),
                       'input_wav_sha256': sha256(source_trace.path.read_bytes()),
                       'output_wav_sha256': sha256(output_trace.path.read_bytes()),
                       'input_clip_fraction': float(np.mean([r['clip_fraction'] for r in source_rows])) if source_rows else None,
                       'output_clip_fraction': float(np.mean([r['clip_fraction'] for r in output_rows])) if output_rows else None,
                       'phases': {}}
            for phase in ('primary', 'recovered'):
                if phase not in markers:
                    continue
                end = markers.get(phase + '_end', report['finished_monotonic'])
                input_onset = observed_onset(source_trace, markers[phase], end)
                output_onset = observed_onset(output_trace, markers[phase], end)
                metrics = onset_metrics(input_onset, output_onset)
                if input_onset is not None and output_onset is not None:
                    source_audio = read_wav_samples(source_trace.path)[input_onset['wav_frame']:]
                    output_audio = read_wav_samples(output_trace.path)[output_onset['wav_frame']:]
                    # Restrict the reference to this fixed excerpt, excluding
                    # subsequent test phases and observer-clock silence.
                    reference = source_audio[:min(round(clip.duration_s * RATE), 2 * RATE)]
                    metrics['original_waveform_similarity'] = original_similarity(reference, output_audio)
                metrics['expected_output_activity'] = mode != 'Muted'
                metrics['output_activity_observed'] = output_onset is not None
                if input_onset is None:
                    mode_failures.append(name + ':' + phase + ':input_not_observed')
                if (mode == 'Muted') != (output_onset is None):
                    mode_failures.append(name + ':' + phase + ':unexpected_output_activity_state')
                if mode == 'Original' and output_onset is not None:
                    match = metrics.get('original_waveform_similarity')
                    if match is None or match['normalized_correlation'] < .9:
                        mode_failures.append(name + ':' + phase + ':original_waveform_does_not_match')
                deliberately_truncated = (phase == 'primary' and report.get('mute_control') is not None
                                          and name in report['mute_control']['directions'])
                full_output = (phase_audio(output_trace, markers[phase], end)
                               if mode == 'Original' and not deliberately_truncated else None)
                full = complete_fixture_check(clip.samples(), phase_audio(source_trace, markers[phase], end), full_output)
                full['output_not_evaluated_reason'] = ('intentionally_muted' if mode == 'Original' and deliberately_truncated
                    else 'translated_or_muted_waveform_is_not_the_original' if mode != 'Original' else None)
                metrics['complete_fixture_fidelity'] = full
                for failed in full['failed_comparisons']:
                    mode_failures.append(name + ':' + phase + ':complete_fixture_' + failed + '_does_not_match')
                if mode == 'Translated' and output_onset is not None:
                    accepted = [row for row in log.rows if row['event'] == 'worker_audio'
                                and row.get('direction') == name and row.get('accepted')
                                and markers[phase] <= row['at_monotonic'] <= end]
                    metrics['accepted_worker_audio_frames'] = sum(row['frames'] for row in accepted)
                    metrics['accepted_worker_audio_seconds'] = sum(row['frames'] / row['sample_rate'] for row in accepted)
                    metrics['accepted_worker_audio_rates'] = sorted({row['sample_rate'] for row in accepted})
                    metrics['accepted_worker_audio_epochs'] = sorted({row['epoch'] for row in accepted})
                    if not accepted:
                        mode_failures.append(name + ':' + phase + ':output_without_accepted_worker_audio')
                details['phases'][phase] = metrics
            if 'requested_mute' in markers and name in report['mute_control']['directions']:
                active = [r for r in output_rows if r['read_return_monotonic'] >= markers['requested_mute'] and r['rms'] >= ACTIVITY_RMS]
                details['last_active_block_observed_after_mute_ms'] = (
                    max(r['read_return_monotonic'] for r in active) - markers['requested_mute']) * 1000 if active else 0.0
                details['mute_measurement_includes_unknown_capture_buffering'] = True
            elif 'requested_mute' in markers:
                details['other_direction_activity_after_mute_observed'] = first_active_run(
                    output_rows, markers['requested_mute'] + .04, markers.get('primary_end', math.inf)) is not None
                mute_continuity[name] = details['other_direction_activity_after_mute_observed']
            if 'reconnected' in markers and 'recovered' in markers:
                details['unexpected_activity_before_fresh_recovery_input'] = first_active_run(
                    output_rows, markers['reconnected'], markers['recovered']) is not None
                if details['unexpected_activity_before_fresh_recovery_input']:
                    mode_failures.append(name + ':activity_before_fresh_recovery_input')
            stats = report['endpoint_before_stop']['routes'][name]
            details['pipeline_drop_counts'] = {key: stats[key] for key in ('request_drops', 'playback_drops', 'expired_outputs')}
            if any(details['pipeline_drop_counts'].values()):
                mode_failures.append(name + ':pipeline_dropped_or_expired_audio')
            report['directions'][name] = details
        if args.mute_after_output_s is not None:
            mode_failures.extend(mute_check_failures(report.get('mute_control'), mute_continuity))
        report['mode_check_failures'] = mode_failures
        if mode_failures:
            report['status'] = 'failed'
    (output / 'report.json').write_text(json.dumps(report, indent=2, ensure_ascii=True), encoding='utf-8')
    return 0 if report['status'] == 'observed' else 1


def supervise(command, output, timeout_s):
    """Terminate only the child created for this pass; preserve partial evidence."""
    started = time.monotonic()
    with (output / 'supervisor.stdout.txt').open('x', encoding='utf-8') as stdout, \
            (output / 'supervisor.stderr.txt').open('x', encoding='utf-8') as stderr:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                                 creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        try:
            code = child.wait(timeout=timeout_s)
        except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
            child.kill()
            child.wait(timeout=2)
            status = 'timeout' if isinstance(error, subprocess.TimeoutExpired) else 'interrupted'
            watchdog = {
                'status': status, 'owned_child_terminated': True, 'timeout_s': timeout_s,
                'elapsed_s': time.monotonic() - started, 'real_audio_acceptance': False,
                'partial_wavs_may_exist': True, 'onset_to_dac_ms': None}
            (output / 'watchdog.json').write_text(json.dumps(watchdog, indent=2), encoding='utf-8')
            previous = {}
            try:
                previous, _ = read_json(output / 'report.json')
            except (OSError, ValueError):
                pass
            previous.update(watchdog)
            (output / 'report.json').write_text(json.dumps(previous, indent=2), encoding='utf-8')
            return 124 if status == 'timeout' else 130
    return code


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True, help='private connection/token-file/routes/corpus references; not logged')
    parser.add_argument('--output', type=Path, required=True, help='new private evidence directory')
    parser.add_argument('--mode', choices=MODES, required=True)
    parser.add_argument('--timeout-s', type=float, default=55)
    parser.add_argument('--clip-seconds', type=float, default=6)
    parser.add_argument('--post-roll-s', type=float, default=6)
    parser.add_argument('--mute-after-output-s', type=float)
    parser.add_argument('--mute-direction', choices=('incoming', 'outgoing'), help='mute only this route during a duplex isolation test')
    parser.add_argument('--original-direction', choices=('incoming', 'outgoing'), help='keep this explicit second route in Original during a Translated isolation test')
    parser.add_argument('--recovery-wait-s', type=float, default=0, help='observe a root-controlled outage; never stop a service here')
    parser.add_argument('--disconnect-wait-s', type=float, help='explicit outage-observation window; defaults to --recovery-wait-s')
    parser.add_argument('--mmcss-audio', action='store_true', help='A/B only: explicitly register each WASAPI owner with MMCSS Audio; buffers unchanged')
    parser.add_argument('--_worker', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        pass_timing_budget(args.timeout_s, args.clip_seconds, args.post_roll_s,
                           args.recovery_wait_s, args.disconnect_wait_s)
    except ValueError as error:
        parser.error(str(error))
    if args.mute_after_output_s is not None and not .1 <= args.mute_after_output_s <= 2:
        parser.error('test duration/control parameters are outside bounded limits')
    if args.mute_direction is not None and args.mute_after_output_s is None:
        parser.error('--mute-direction requires --mute-after-output-s')
    try:
        if args._worker:
            return run_worker(args)
        args.output.mkdir(parents=True, exist_ok=False)
        command = [sys.executable, '-m', __spec__.name, *(sys.argv[1:] if argv is None else argv), '--_worker']
        return supervise(command, args.output, args.timeout_s)
    except Exception as error:
        # The private config, token and device IDs must never be dumped to stdout.
        print(json.dumps({'status': 'failed', 'error_type': type(error).__name__, 'real_audio_acceptance': False}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
