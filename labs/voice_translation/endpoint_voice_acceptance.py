"""Private, bounded Windows acceptance of a live, consent-gated voice profile.

This separate harness plays the complete operator-authorized recording into an
explicit virtual bus. Enrollment receives only Endpoint's real capture stream;
no reference WAV, preset or precomputed embedding is submitted to the worker.
The FLEURS-only validator in endpoint_acceptance is deliberately not reused.
Each invocation owns one child process, at most 60 seconds, and no service.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import sys
import threading
import time
import wave

import numpy as np

from .audio import decode_pcm, encode_pcm
from .endpoint import Endpoint, EndpointConfig, PACKET_FRAMES, RATE, SoundcardBackend
from .endpoint_acceptance import (
    ACTIVITY_RMS, MAX_PASS_SECONDS, PROBE_SECONDS, QUIET_PEAK,
    EventLog, FixturePlayer, LoopbackTrace, ObservedBackend, WarningObserver,
    complete_fixture_check, complete_similarity, first_active_run, observed_onset,
    onset_metrics, phase_audio, read_json, supervise, validate_virtual_topology, write_wave,
)
from .wasapi_mmcss import WasapiThreadProbe
from .segment_control import ASR_FIELDS, SCALAR_FIELDS


SCHEMA = 'emergmesh.endpoint-voice-acceptance.v1'
CONFIG_SCHEMA = 'emergmesh.endpoint-voice-acceptance.config.v1'
CONSENT_SCHEMA = 'emergmesh.voice-transfer-permission.v1'
CONSENT_BASIS = 'operator_submitted_in_reply_to_voice_transfer_request'
TEST_SCOPE = 'current_emergmesh_r02_voice_acceptance'
ENROLLMENT_SECONDS = 6.0
CONTROL_QUIET_AFTER_S = .5
CASE_IDS = ('live', 'controls_mute', 'controls_revoke')
MAX_SOURCE_BYTES = 16 * 1024 * 1024
MAX_WAV_BYTES = 8 * 1024 * 1024


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def exact_file(value, limit):
    if not isinstance(value, str) or not Path(value).is_absolute():
        raise ValueError('an explicit absolute private file is required')
    path = Path(value).resolve(strict=True)
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError('private file exceeds its bound or is not regular')
    data = path.read_bytes()
    if len(data) > limit:
        raise ValueError('private file exceeds its bound')
    return path, data


@dataclass(frozen=True)
class AuthorizedClip:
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


@dataclass(frozen=True)
class VoicePlan:
    endpoint: EndpointConfig
    token_file: Path
    clip: AuthorizedClip
    test_id: str
    speaker_id: str
    translated_direction: str
    original_direction: str | None
    case_id: str


def load_authorized_clip(value, *, test_id, case_id):
    """Bind the complete decoded recording to consent and this explicit test.

    These are operator assertions, not a human-identity authentication system.
    The existing consent artifact is verified; this function never grants or
    broadens permission and accepts no corpus-wide/FLEURS authorization.
    """
    auth = value.get('test_authorization')
    required = {'test_id', 'scope', 'basis', 'source_sha256', 'pcm_wav_sha256',
                'voice_identity_allowed', 'single_speaker_confirmed', 'full_recording_required',
                'runtime_capture_only', 'authorized_cases', 'speaker_id'}
    if type(auth) is not dict or set(auth) != required:
        raise ValueError('explicit current-test voice authorization is required')
    if (not isinstance(test_id, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}', test_id)
            or auth['test_id'] != test_id or auth['scope'] != TEST_SCOPE
            or auth['basis'] != CONSENT_BASIS or case_id not in CASE_IDS
            or type(auth['authorized_cases']) is not list
            or not auth['authorized_cases'] or len(set(auth['authorized_cases'])) != len(auth['authorized_cases'])
            or any(item not in CASE_IDS for item in auth['authorized_cases'])
            or case_id not in auth['authorized_cases']):
        raise ValueError('recording is not authorized for this exact test and case')
    for key in ('voice_identity_allowed', 'single_speaker_confirmed',
                'full_recording_required', 'runtime_capture_only'):
        if auth[key] is not True:
            raise ValueError('explicit voice permission, full recording and runtime capture are required')
    if not isinstance(auth['speaker_id'], str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}', auth['speaker_id']):
        raise ValueError('invalid authorized participant identifier')
    _, consent_data = exact_file(value.get('consent_file'), 65536)
    consent = json.loads(consent_data)
    if (type(consent) is not dict or consent.get('schema') != CONSENT_SCHEMA
            or consent.get('basis') != CONSENT_BASIS or consent.get('voice_identity_allowed') is not True
            or consent.get('public_redistribution_or_public_Git_authorized') is not False
            or consent.get('permission_for_unrelated_voices_or_future_tasks_inferred') is not False):
        raise ValueError('a source-specific private operator voice permission is required')
    _, source = exact_file(value.get('source_file'), MAX_SOURCE_BYTES)
    source_hash = sha256(source)
    if (not source.startswith(b'OggS') or source_hash != consent.get('source_sha256')
            or source_hash != auth['source_sha256'] or len(source) != consent.get('source_bytes')):
        raise ValueError('source recording does not match the permission')
    wav_path, wav_data = exact_file(value.get('pcm48_wav'), MAX_WAV_BYTES)
    derived = consent.get('derived_artifacts', {}).get(wav_path.name)
    if (type(derived) is not dict or sha256(wav_data) != derived.get('sha256')
            or sha256(wav_data) != auth['pcm_wav_sha256'] or len(wav_data) != derived.get('bytes')):
        raise ValueError('complete decoded WAV does not match the permission artifact')
    with wave.open(io.BytesIO(wav_data), 'rb') as wav:
        frames, channels = wav.getnframes(), wav.getnchannels()
        if (wav.getframerate() != RATE or channels not in (1, 2) or wav.getsampwidth() != 2
                or wav.getcomptype() != 'NONE' or not 12 * RATE <= frames <= 20 * RATE):
            raise ValueError('complete recording must be 12-20 seconds of PCM16 at 48 kHz')
        pcm = wav.readframes(frames)
    if (len(pcm) != frames * channels * 2 or frames != derived.get('frames')
            or channels != derived.get('channels') or derived.get('sample_rate') != RATE
            or sha256(pcm) != derived.get('pcm_sha256')):
        raise ValueError('decoded recording length or PCM differs from the consent manifest')
    # Byte duplication is the only transform. No crop, resample, gain, limiter,
    # normalization, denoiser or pre-cut enrollment reference is used here.
    stereo = pcm if channels == 2 else np.repeat(np.frombuffer(pcm, dtype='<i2'), 2).tobytes()
    samples = decode_pcm(stereo, RATE, 2)
    if np.max(np.abs(samples)) > .5:
        raise ValueError('authorized fixture exceeds the fixed virtual playback peak bound')
    return AuthorizedClip(stereo, {
        'source_sha256': source_hash, 'source_bytes': len(source),
        'pcm_wav_sha256': sha256(wav_data), 'source_pcm_sha256': sha256(pcm),
        'stereo_playback_pcm_sha256': sha256(stereo), 'consent_sha256': sha256(consent_data),
        'test_authorization_sha256': sha256(json.dumps(auth, sort_keys=True).encode()),
        'frames': frames, 'sample_rate': RATE, 'source_channels': channels, 'playback_channels': 2,
        'duration_s': frames / RATE, 'full_recording_used': True, 'playback_gain': 1.0,
        'transforms': ['duplicate_mono_to_stereo'] if channels == 1 else [],
        'consent_basis': CONSENT_BASIS, 'consent_scope': TEST_SCOPE,
        'independent_human_identity_verification': False, 'spoken_consent_verified_by_this_test': False,
        'public_redistribution_authorized': False,
    })


def prepare_voice_plan(path, *, test_id, case, control=None):
    if case not in ('live', 'controls') or (case == 'controls') != (control in ('mute', 'revoke')):
        raise ValueError('controls requires exactly one explicit mute or revoke action')
    case_id = case if case == 'live' else 'controls_' + control
    value, _ = read_json(path, 65536)
    fields = {'schema', 'connection_file', 'token_file', 'source_file', 'pcm48_wav', 'consent_file',
              'routes', 'translated_direction', 'test_authorization'}
    if set(value) != fields or value['schema'] != CONFIG_SCHEMA:
        raise ValueError('invalid private voice acceptance configuration')
    clip = load_authorized_clip(value, test_id=test_id, case_id=case_id)
    connection_path, _ = exact_file(value['connection_file'], 65536)
    connection, _ = read_json(connection_path, 65536)
    if 'routes' in connection:
        raise ValueError('voice acceptance routes must be explicitly selected in its private configuration')
    selected = value['translated_direction']
    if selected not in ('incoming', 'outgoing') or type(value['routes']) is not list:
        raise ValueError('select an explicit translated direction')
    speaker = value['test_authorization']['speaker_id']
    routes = []
    for route in value['routes']:
        if type(route) is not dict or set(route) - {'direction', 'source_id', 'sink_id', 'source_lang', 'target_lang'}:
            raise ValueError('private test routes contain only explicit devices and languages')
        routes.append(dict(route, mode='Muted', identity_required=route.get('direction') == selected,
                           speaker_id=speaker if route.get('direction') == selected else None))
    config = EndpointConfig.from_dict(dict(connection, routes=routes))
    translated = [route for route in config.routes if route.direction == selected]
    if len(translated) != 1 or translated[0].target_lang != 'uk' or config.codec != 'pcm_s16le':
        raise ValueError('this voice acceptance requires the explicit PCM48 to Ukrainian route')
    others = [route.direction for route in config.routes if route.direction != selected]
    if case == 'controls' and len(others) != 1:
        raise ValueError('independent controls require a distinct second Original direction')
    token, _ = exact_file(value['token_file'], 8192)
    return VoicePlan(config, token, clip, test_id, speaker, selected,
                     others[0] if others else None, case_id)


def timing_budget(timeout_s, duration_s, post_roll_s, early_original_s):
    values = (timeout_s, duration_s, post_roll_s, early_original_s)
    if any(type(x) not in (int, float) or not math.isfinite(x) for x in values):
        raise ValueError('finite bounded test durations are required')
    if (not 20 <= timeout_s <= MAX_PASS_SECONDS or not 12 <= duration_s <= 20
            or not 1 <= post_roll_s <= 12 or not 1 <= early_original_s <= 3):
        raise ValueError('voice acceptance durations are outside bounded limits')
    required = 18 + duration_s + post_roll_s
    if required + 3 > timeout_s or duration_s - early_original_s < ENROLLMENT_SECONDS + 3:
        raise ValueError('full recording, setup, observation and cleanup must fit the absolute deadline')
    return dict(planned_pass_s=required, setup_and_sequential_leak_probes_s=18,
                cleanup_reserve_s=3, supervisor_timeout_s=timeout_s,
                full_recording_s=duration_s, early_original_s=early_original_s, post_roll_s=post_roll_s)


def validate_live_capabilities(capabilities, direction, speaker):
    caps = capabilities.get('voice_identity', {})
    tts = capabilities.get('tts', {}).get('uk', {})
    remote = tts.get('remote') or {}
    leaf = remote.get('languages', {}).get('uk', {}) if tts.get('backend') == 'RemoteTTS' else tts
    if (caps.get('enabled') is not True or caps.get('identity_required') is not True
            or 'uk' not in caps.get('languages', ()) or leaf.get('backend') != 'HolosLiveTTS'
            or caps.get('enrollment_target_seconds') != ENROLLMENT_SECONDS
            or not any(row.get('id') == speaker and direction in row.get('directions', ())
                       for row in caps.get('speakers', ()))):
        raise RuntimeError('required_holos_runtime_voice_capability_not_observed')
    return {'backend': leaf['backend'], 'model_revision': leaf.get('model_revision'),
            'enrollment_target_seconds': caps['enrollment_target_seconds'],
            'min_voiced_seconds': caps.get('min_voiced_seconds'), 'identity_quality_validated': False}


def control_diagnostics(value):
    """Retain bounded stage measurements and explicit wire-preview provenance.

    These fields describe observed server work, not local playback latency.
    Unknown fields, credentials and full acoustic arrays are never copied.
    """
    def scalar(item):
        return (item is None or type(item) is bool
                or type(item) is int and -(2**63) < item < 2**63
                or type(item) is float and math.isfinite(item) and abs(item) <= 1e12)

    result = {}
    fields = (*SCALAR_FIELDS, 'tts_queue_ms', 'tts_generation_elapsed_ms',
              'tts_generation_rtf', 'server_playout_lead_ms',
              'tts_slot_includes_output_backpressure')
    for key in fields:
        if key in value and scalar(value[key]):
            result[key] = value[key]
    for key, expected in (('asr_rtf_scope', 'retained_context_audio'),
                          ('tts_elapsed_scope', 'generation_plus_paced_wire_delivery')):
        if value.get(key) == expected:
            result[key] = expected
    stream = value.get('asr_stream')
    if isinstance(stream, dict):
        result['asr_stream'] = {key: item for key, item in stream.items()
            if key in ASR_FIELDS and (scalar(item)
                or key in ('policy', 'confirmation') and isinstance(item, str) and len(item) <= 96)}
    metadata = value.get('wire_metadata')
    if isinstance(metadata, dict) and metadata.get('schema') == 'emergmesh.segment-control.v1':
        observed = {'schema': metadata['schema']}
        for key in ('prosody_omitted', 'asr_stream_fields_omitted', 'asr_stream_strings_truncated'):
            if type(metadata.get(key)) is bool:
                observed[key] = metadata[key]
        previews = metadata.get('text')
        if isinstance(previews, dict):
            observed['text'] = {}
            for key in ('source_text', 'translated_text'):
                item = previews.get(key)
                if (isinstance(item, dict) and type(item.get('truncated')) is bool
                        and type(item.get('original_characters')) is int
                        and 0 <= item['original_characters'] <= 10000):
                    observed['text'][key] = {name: item[name] for name in ('truncated', 'original_characters')}
        result['wire_metadata'] = observed
    return result


def recording_network_losses(rows, primary, end):
    """Use serialized event order to resolve equal Windows clock timestamps.

    A disconnect logged after the phase-end marker is cleanup even when its
    monotonic timestamp equals that marker. Missing/ambiguous phase markers
    retain the conservative inclusive timestamp check used by older evidence.
    """
    starts = [i for i, row in enumerate(rows) if row.get('event') == 'phase_start'
              and row.get('phase') == 'complete_authorized_recording' and row.get('at_monotonic') == primary]
    ends = [i for i, row in enumerate(rows) if row.get('event') == 'phase_end'
            and row.get('phase') == 'complete_authorized_recording' and row.get('at_monotonic') == end]
    ordered = len(starts) == len(ends) == 1 and starts[0] < ends[0]
    losses = []
    for index, row in enumerate(rows):
        if row.get('event') != 'endpoint_network_lost':
            continue
        at = row.get('at_monotonic', math.inf)
        # EventLog obtains its timestamp before its append lock. A strictly
        # in-phase event can therefore be appended after phase_end; keep it.
        if primary < at < end or (at in (primary, end) and
                (not ordered or starts[0] < index < ends[0])):
            losses.append(row)
    return losses, 'timestamp_with_equal_boundary_event_order' if ordered else 'inclusive_timestamp_fallback'


class VoiceEvidenceEndpoint(Endpoint):
    """Observe current APIs; the worker receives exactly the ordinary live PCM."""
    def __init__(self, *args, evidence, **kwargs):
        self.evidence = evidence
        self.advertised_capabilities = {}
        self.capture_rows = []
        self.capture_rows_overflow = False
        self.enrollment_epoch = None
        self.enrollment_direction = None
        self.enrollment_pcm = bytearray()
        self.enrollment_gaps = []
        self.enrollment_next_frame = 0
        self.profile_ready_observation = None
        super().__init__(*args, **kwargs)

    def report(self, event, **fields):
        super().report(event, **fields)
        self.evidence.add('endpoint_' + event, **fields)

    def network_ready(self, *, capabilities=None):
        self.advertised_capabilities = dict(capabilities or {})
        super().network_ready(capabilities=capabilities)

    def grant_voice(self, direction, speaker_id, **kwargs):
        route = self.routes[direction]
        with route.lock:
            super().grant_voice(direction, speaker_id, **kwargs)
            self.enrollment_direction, self.enrollment_epoch = direction, route.session.epoch
            self.enrollment_next_frame = 0
            self.enrollment_pcm.clear()
            self.enrollment_gaps.clear()
            self.profile_ready_observation = None
            binding = dict(route.voice_binding)
            committed = self.clock()
        self.evidence.add('voice_grant_local', direction=direction, epoch=binding['epoch'],
                          source_start_frame=binding['source_start_frame'], sample_rate=binding['sample_rate'],
                          channels=binding['channels'], grant_id=binding['grant_id'],
                          committed_monotonic=committed, reference_origin='real_endpoint_capture_only')

    def captured(self, name, samples, captured_at, epoch):
        route = self.routes[name]
        with route.lock:
            before = route.source_position
            mode = route.session.mode
            current = epoch == route.session.epoch
            forwarded = super().captured(name, samples, captured_at, epoch)
            if not current:
                return forwarded
            capture_estimate = (route.capture_anchor + before / RATE
                                if route.capture_anchor is not None else captured_at)
            if len(self.capture_rows) < MAX_PASS_SECONDS * 50 * 2:
                self.capture_rows.append(dict(direction=name, epoch=epoch, mode=mode,
                    source_start_frame=before, frames=PACKET_FRAMES,
                    capture_monotonic=capture_estimate, observed_return_monotonic=self.clock(), forwarded=forwarded))
            else:
                self.capture_rows_overflow = True
            if (name, epoch) == (self.enrollment_direction, self.enrollment_epoch):
                limit = round(ENROLLMENT_SECONDS * RATE)
                if before < limit:
                    if before != self.enrollment_next_frame:
                        self.enrollment_gaps.append(dict(expected=self.enrollment_next_frame, actual=before))
                    pcm = encode_pcm(samples)
                    count = min(PACKET_FRAMES, limit - before)
                    self.enrollment_pcm.extend(pcm[:count * 4])
                    self.enrollment_next_frame = before + count
        return forwarded

    def receive_control(self, value):
        super().receive_control(value)
        if value.get('type') not in ('configured', 'voice_status', 'segment', 'segment_end', 'dropped', 'error'):
            return
        allowed = ('type', 'direction', 'epoch', 'state', 'speaker_id', 'buffered_seconds', 'voiced_seconds',
                   'source_start_frame', 'source_frames', 'source_rate', 'source_channels',
                   'capture_monotonic', 'speech_onset_monotonic', 'code', 'error_type', 'reason',
                   'tts_first_chunk_ms', 'tts_elapsed_ms', 'server_since_enqueue_ms')
        fields = {key: value[key] for key in allowed if key in value}
        fields.update(control_diagnostics(value))
        for key in ('source_text', 'translated_text'):
            if isinstance(value.get(key), str):
                fields[key] = value[key][:1024]
                fields.setdefault('evidence_text', {})[key] = dict(
                    observed_characters=len(value[key]), logged_characters=len(fields[key]),
                    truncated=len(value[key]) > len(fields[key]))
        row = self.evidence.add('worker_control', **fields)
        if value.get('type') == 'voice_status' and value.get('state') == 'ready':
            route = self.routes.get(value.get('direction'))
            if route is not None:
                with route.lock:
                    if (route.voice_status.get('state') == 'ready'
                            and value.get('epoch') == route.session.epoch == self.enrollment_epoch
                            and self.profile_ready_observation is None):
                        self.profile_ready_observation = row

    def receive_audio(self, packet):
        route = self.routes.get(packet.direction)
        if route is None:
            return super().receive_audio(packet)
        with route.lock:
            accepted = super().receive_audio(packet)
            decision_at = self.clock()
            decision_epoch = route.session.epoch
        self.evidence.add('worker_audio', direction=packet.direction, epoch=packet.epoch,
            decision_monotonic=decision_at, decision_epoch=decision_epoch,
            source_start_frame=packet.frame.source_start_frame, source_frames=packet.source_frames,
            capture_monotonic=packet.frame.capture_monotonic,
            sample_rate=packet.frame.sample_rate, frames=packet.frame.frames, accepted=accepted)
        return accepted


def active_now(rows, now):
    return any(0 <= now - row['read_return_monotonic'] <= .12 and row['rms'] >= ACTIVITY_RMS
               for row in rows[-3:])


def any_active_block(rows, since, until):
    """Quiet means every observed block is quiet, including a 20 ms residue."""
    return any(since <= row['read_return_monotonic'] <= until and row['rms'] >= ACTIVITY_RMS
               for row in rows)


def cleanup_owned(endpoint, stop, traces, players, observer, probe, report):
    """Attempt every owner's cleanup even if evidence or an earlier step fails.

    Native owners close their own WASAPI objects. This helper never closes a
    native stream from the caller thread or touches a pre-existing process.
    A bounded supervisor handles an owner stuck inside a driver call.
    """
    errors = []

    def attempt(label, call, default=None):
        try:
            return call()
        except Exception as error:
            errors.append(dict(step=label, error_type=type(error).__name__))
            return default

    report['endpoint_before_stop'] = attempt('endpoint_snapshot', endpoint.snapshot, {'routes': {}})
    for name in endpoint.routes:
        attempt('mute_' + name, lambda name=name: endpoint.set_mode(name, 'Muted'))
    before_errors = len(errors)
    attempt('endpoint_stop', endpoint.stop)
    if len(errors) != before_errors:
        # If Endpoint.stop itself failed before/partway through its idempotent
        # control operations, finish each signal independently.
        attempt('endpoint_stop_event', endpoint.stop_event.set)
        for name, route in endpoint.routes.items():
            attempt('session_close_' + name, route.session.close)
            attempt('route_wake_' + name, route.wake.set)
        attempt('network_close_signal', endpoint.network.request_reconnect)
    attempt('fixture_stop_event', stop.set)
    owners = [(item.label, item.thread) for item in [*traces.values(), *players.values()]]
    endpoint_owners = [(thread.name, thread) for thread in endpoint.threads]
    network_thread = endpoint.network.thread
    all_owners = owners + endpoint_owners + ([('network', network_thread)] if network_thread else [])
    join_end = time.monotonic() + 1.5
    for label, thread in all_owners:
        # Thread.start may have failed midway through setup. Joining an
        # unstarted Python Thread raises and must not skip the other owners.
        if thread.ident is not None:
            attempt('join_' + label, lambda thread=thread: thread.join(max(0, join_end - time.monotonic())))
    attempt('warning_observer_close', observer.close)
    report['device_threads_still_running'] = [name for name, thread in owners
        if attempt('is_alive_' + name, thread.is_alive, True)]
    report['endpoint_threads_still_running'] = [name for name, thread in endpoint_owners
        if attempt('is_alive_' + name, thread.is_alive, True)]
    report['network_thread_still_running'] = bool(network_thread and
        attempt('network_is_alive', network_thread.is_alive, True))
    report['wasapi_owner_observations'] = attempt('wasapi_observations', probe.snapshot,
        {'requested_policy_and_cleanup_observed': False})
    report['warnings'] = attempt('warning_snapshot', observer.snapshot, [])
    report['warning_count_total'] = observer.total
    report['recording_discontinuity_warning_count'] = observer.discontinuities
    report['warning_details_truncated'] = observer.total > len(report['warnings'])
    report['warning_event_writer'] = attempt('warning_writer_status', observer.writer_status,
        dict(writer_still_running=True, writer_error_type='status_unavailable',
             queued_events_dropped=0, events_written=0))
    report['cleanup_errors'] = errors
    report['cleanup_error_types'] = [row['error_type'] for row in errors]
    if errors:
        report.update(status='failed', reason='cleanup_or_observation_step_failed')


def control_checks(control, *, other_continues, post_control_activity, accepted_after,
                   revoke_ack, player_closed):
    failures = []
    if control is None:
        return ['requested_control_not_exercised']
    if not control['output_active_at_request']:
        failures.append('translated_output_not_active_at_control')
    if not control['other_output_active_at_request']:
        failures.append('original_output_not_active_at_control')
    if not control['other_epoch_unchanged'] or not control['other_mode_unchanged']:
        failures.append('other_direction_changed_by_control')
    if not control['selected_epoch_advanced'] or not control['selected_mode_muted'] or not control['ephemeral_profile_cleared']:
        failures.append('local_profile_and_epoch_not_invalidated')
    if control['action'] == 'revoke' and not control['permission_revoked']:
        failures.append('local_permission_withdrawal_not_retained')
    if not other_continues:
        failures.append('other_direction_continuity_not_observed')
    if post_control_activity:
        failures.append('output_activity_after_declared_control_quiet_window')
    if accepted_after:
        failures.append('worker_output_accepted_after_local_control')
    if not player_closed:
        failures.append('native_player_close_not_observed_after_control')
    if control['action'] == 'revoke' and not revoke_ack:
        failures.append('durable_revoke_ack_not_observed')
    return failures


def semantic_spans(rows, direction, grant_epoch):
    """Same-origin source clocks and receive clocks; no remote clock arithmetic."""
    spans = {}
    for row in rows:
        if row.get('direction') != direction or row.get('epoch') != grant_epoch:
            continue
        start = row.get('source_start_frame')
        if row['event'] == 'worker_control' and row.get('type') == 'segment':
            spans[start] = {key: row.get(key) for key in ('source_start_frame', 'source_frames', 'source_rate',
                            'capture_monotonic', 'speech_onset_monotonic', 'source_text', 'translated_text')}
        if row['event'] == 'worker_audio' and row.get('accepted') and start in spans:
            span = spans[start]
            if 'first_worker_audio_observed_monotonic' not in span:
                span['first_worker_audio_observed_monotonic'] = row['decision_monotonic']
                span['source_capture_estimate_to_first_worker_audio_ms'] = (
                    row['decision_monotonic'] - row['capture_monotonic']) * 1000
            span['accepted_audio_seconds'] = span.get('accepted_audio_seconds', 0.) + row['frames'] / row['sample_rate']
    for span in spans.values():
        span['per_span_actual_loopback_onset_ms'] = None
        span['per_span_actual_dac_onset_ms'] = None
    return list(spans.values())


def run_worker(args):
    plan = prepare_voice_plan(args.config, test_id=args.test_id, case=args.case, control=args.control)
    timing = timing_budget(args.timeout_s, plan.clip.duration_s, args.post_roll_s, args.early_original_s)
    output = Path(args.output).resolve(strict=True)
    token = plan.token_file.read_text(encoding='utf-8').strip()
    if not 32 <= len(token) <= 4096 or any(not 33 <= ord(ch) <= 126 for ch in token):
        raise ValueError('invalid private bearer')
    os.environ[plan.endpoint.token_env] = token
    del token
    probe = WasapiThreadProbe(mmcss_audio=False)
    backend = SoundcardBackend(audio_thread_probe=probe, native_buffer_ms=plan.endpoint.native_buffer_ms)
    validate_virtual_topology(plan.endpoint, backend.inventory())
    begin = time.monotonic()
    deadline, stop = begin + args.timeout_s - 3, threading.Event()
    log = EventLog(output / 'events.jsonl')
    observer = WarningObserver(log)
    endpoint = VoiceEvidenceEndpoint(plan.endpoint, evidence=log,
        backend=ObservedBackend(backend, log, plan.endpoint.routes, observer))
    traces, players, markers = {}, {}, {}
    report = dict(schema=SCHEMA, status='running', case=plan.case_id, test_id=plan.test_id,
        started_utc=datetime.now(timezone.utc).isoformat(), started_monotonic=begin,
        source=plan.clip.metadata, sample_rate=RATE, channels=2, timing_budget=timing,
        physical_microphone_opened=False, routing_or_defaults_changed=False,
        voice_profile_origin='runtime_capture_only', enrollment_target_s=ENROLLMENT_SECONDS,
        actual_admission_max_start_age_s=plan.endpoint.max_start_age_s,
        native_buffer_ms_requested=plan.endpoint.native_buffer_ms,
        diagnostic_relaxed_admission_limit=plan.endpoint.max_start_age_s > 3.,
        latency_goal_p95_s=3., latency_goal_status='not_proven', p50_ms=None, p95_ms=None,
        identity_quality_validated=False, full_prosody_transfer_validated=False,
        speech_translation_semantics_verified=False, complete_translation_accepted=False,
        dac_observed=False, onset_to_dac_ms=None,
        clock_metadata={name: vars(time.get_clock_info(name)) for name in ('monotonic', 'perf_counter')},
        control_quiet_observation_after_s=CONTROL_QUIET_AFTER_S,
        quiet_window_is_not_instant_mute_or_dac_proof=True)
    (output / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    write_wave(output / 'authorized_full_fixture_pcm48.wav', plan.clip.pcm48)
    for route in plan.endpoint.routes:
        for role, identifier in (('input', route.source_id), ('output', route.sink_id)):
            label = route.direction + '.' + role
            traces[label] = LoopbackTrace(backend, identifier, label, output, stop, deadline, log, observer)
            players[label] = FixturePlayer(backend, identifier, label + '.clock_player', stop, deadline, log)

    def wait_for(predicate, seconds, reason):
        until = min(deadline, time.monotonic() + seconds)
        while time.monotonic() < until and not stop.is_set():
            if predicate():
                return
            time.sleep(.01)
        raise RuntimeError(reason)

    def settle(seconds):
        until = time.monotonic() + seconds
        wait_for(lambda: time.monotonic() >= until, seconds + .05, 'pass_deadline_or_device_failure')

    def maybe_control():
        if args.case != 'controls' or 'control' in report or 'profile_ready' not in markers:
            return
        now = time.monotonic()
        selected, other = plan.translated_direction, plan.original_direction
        found = first_active_run(traces[selected + '.output'].snapshot(), markers['profile_ready'])
        if (found is None or now < found['read_return_monotonic'] + .2
                or now > markers['primary'] + plan.clip.duration_s - 1):
            return
        active = active_now(traces[selected + '.output'].snapshot(), now)
        other_active = active_now(traces[other + '.output'].snapshot(), now)
        if not active or not other_active:
            return
        before = {name: route.session.snapshot() for name, route in endpoint.routes.items()}
        requested = time.monotonic()
        if args.control == 'revoke':
            endpoint.revoke_voice(selected, plan.speaker_id)
        else:
            endpoint.set_mode(selected, 'Muted')
        committed = time.monotonic()
        after = {name: route.session.snapshot() for name, route in endpoint.routes.items()}
        report['control'] = log.add('requested_voice_control', action=args.control, direction=selected,
            requested_monotonic=requested, committed_monotonic=committed,
            before_epochs={n: r['epoch'] for n, r in before.items()},
            after_epochs={n: r['epoch'] for n, r in after.items()}, output_active_at_request=active,
            other_output_active_at_request=other_active,
            other_epoch_unchanged=before[other]['epoch'] == after[other]['epoch'],
            other_mode_unchanged=before[other]['mode'] == after[other]['mode'] == 'Original',
            selected_epoch_advanced=after[selected]['epoch'] > before[selected]['epoch'],
            selected_mode_muted=after[selected]['mode'] == 'Muted',
            ephemeral_profile_cleared=endpoint.routes[selected].voice_binding is None,
            permission_revoked=endpoint.routes[selected].permission_revoked)
        markers['control'] = requested

    def observe_profile():
        observed = endpoint.profile_ready_observation
        if observed is not None and 'profile_ready' not in markers:
            markers['profile_ready'] = observed['at_monotonic']
            log.add('profile_ready_observed', direction=plan.translated_direction,
                epoch=observed['epoch'], buffered_seconds=observed.get('buffered_seconds'),
                voiced_seconds=observed.get('voiced_seconds'),
                worker_control_observed_monotonic=observed['at_monotonic'])

    try:
        observer.start()
        for item in [*traces.values(), *players.values()]:
            item.thread.start()
        endpoint.start(audio=True, network=True)
        wait_for(lambda: all(item.ready.is_set() for item in [*traces.values(), *players.values()]),
                 3, 'audio_devices_not_ready')
        wait_for(lambda: all(len(t.snapshot()) >= 15 for t in traces.values()), 2, 'loopback_clock_not_observed')
        if any(max(row['peak'] for row in t.snapshot()[-10:]) > QUIET_PEAK for t in traces.values()):
            raise RuntimeError('selected_virtual_bus_is_already_active')
        wait_for(lambda: endpoint.network.state == 'connected', 5, 'real_worker_connection_not_ready')
        report['runtime_capability'] = validate_live_capabilities(endpoint.advertised_capabilities,
                                                                plan.translated_direction, plan.speaker_id)
        samples = plan.clip.samples()
        count = len(samples) // PACKET_FRAMES
        energy = np.sqrt(np.mean(samples[:count * PACKET_FRAMES].reshape(count, PACKET_FRAMES, 2) ** 2, axis=(1, 2)))
        active = np.flatnonzero(energy >= ACTIVITY_RMS * 2)
        if not len(active):
            raise RuntimeError('authorized_recording_has_no_probe_activity')
        start = max(0, int(active[0]) * PACKET_FRAMES - PACKET_FRAMES * 2)
        probe_pcm = plan.clip.pcm48[start * 4:(start + round(PROBE_SECONDS * RATE)) * 4]
        # Probe each selected virtual source AND output separately. Equal
        # authorized recordings on two routes must not conceal an external
        # cross-output or feedback bus; every other selected loop stays quiet.
        for label in traces:
            marker = log.add('phase_start', phase='muted_authorized_source_routing_probe',
                             selected_loopback=label)['at_monotonic']
            markers['probe_' + label] = marker
            completed = players[label].submit(probe_pcm, 'routing_probe')
            wait_for(completed.is_set, PROBE_SECONDS + .4, 'routing_probe_playback_incomplete')
            settle(.2)
            if first_active_run(traces[label].snapshot(), marker) is None:
                raise RuntimeError('authorized_probe_not_observed_on_selected_loopback')
            for other, trace in traces.items():
                if other != label and any_active_block(trace.snapshot(), marker, time.monotonic()):
                    raise RuntimeError('external_cross_bus_leak_detected')
            wait_for(lambda: all(all(row['rms'] < ACTIVITY_RMS for row in t.snapshot()[-10:])
                                 for t in traces.values()), .5, 'routing_probe_tail_did_not_clear')
        for name in endpoint.routes:
            endpoint.set_mode(name, 'Original')
        settle(.15)
        markers['primary'] = log.add('phase_start', phase='complete_authorized_recording',
            epochs={name: route.session.epoch for name, route in endpoint.routes.items()})['at_monotonic']
        completed = [players[r.direction + '.input'].submit(plan.clip.pcm48, 'primary') for r in plan.endpoint.routes]
        while not all(item.is_set() for item in completed):
            if stop.is_set() or time.monotonic() >= deadline:
                raise RuntimeError('pass_deadline_or_device_failure')
            if 'grant' not in markers and time.monotonic() >= markers['primary'] + args.early_original_s:
                endpoint.grant_voice(plan.translated_direction, plan.speaker_id, single_speaker_confirmed=True)
                markers['grant'] = time.monotonic()
            observe_profile()
            maybe_control()
            time.sleep(.01)
        markers['fixture_complete'] = log.add('full_recording_submitted', frames=plan.clip.frames)['at_monotonic']
        until = time.monotonic() + args.post_roll_s
        while time.monotonic() < until:
            if stop.is_set() or time.monotonic() >= deadline:
                raise RuntimeError('pass_deadline_or_device_failure')
            observe_profile()
            time.sleep(.01)
        markers['primary_end'] = log.add('phase_end', phase='complete_authorized_recording')['at_monotonic']
        report['status'] = 'observed'
    except Exception as error:
        report.update(status='failed', error_type=type(error).__name__)
        if type(error) is RuntimeError and re.fullmatch(r'[a-z_]{1,100}', str(error)):
            report['reason'] = str(error)
        try:
            log.add('pass_failed', error_type=type(error).__name__, reason=report.get('reason'))
        except Exception as journal_error:
            report['failure_journal_error_type'] = type(journal_error).__name__
    finally:
        cleanup_owned(endpoint, stop, traces, players, observer, probe, report)
        report['finished_monotonic'] = time.monotonic()
        report['elapsed_s'] = report['finished_monotonic'] - begin
        report['markers'] = markers
    busy = bool(report['device_threads_still_running'] or report['endpoint_threads_still_running']
                or report['network_thread_still_running'] or report['warning_event_writer']['writer_still_running'])
    if busy:
        report.update(status='failed', reason='owned_threads_not_stopped_before_cleanup_deadline')
    else:
        rows = list(log.rows)
        try:
            log.close()
            report['checks'] = analyze_run(plan, report, rows, endpoint, traces, output, args.early_original_s)
            if report['checks']['failures']:
                report['status'] = 'failed'
        except Exception as error:
            report.update(status='failed', reason='post_close_evidence_analysis_failed',
                          analysis_error_type=type(error).__name__)
    (output / 'report.json').write_text(json.dumps(report, indent=2, ensure_ascii=True), encoding='utf-8')
    return 0 if report['status'] == 'observed' else 1


def analyze_run(plan, report, rows, endpoint, traces, output, early_original_s):
    """Post-close evidence analysis; no audio calls and no changes to thresholds."""
    markers = report['markers']
    failures = []
    if report['cleanup_error_types']:
        failures.append('cleanup_control_errors')
    if not report['wasapi_owner_observations']['requested_policy_and_cleanup_observed']:
        failures.append('wasapi_owner_observations_incomplete')
    writer = report['warning_event_writer']
    if writer['writer_error_type'] or writer['queued_events_dropped'] or writer['events_written'] != len(report['warnings']):
        failures.append('warning_event_journal_incomplete')
    if endpoint.capture_rows_overflow:
        failures.append('capture_journal_overflow')
    with (output / 'endpoint_capture.clocks.jsonl').open('x', encoding='utf-8') as file:
        for row in endpoint.capture_rows:
            file.write(json.dumps(row) + '\n')
    prefix = bytes(endpoint.enrollment_pcm)
    write_wave(output / 'runtime_enrollment_capture_pcm48.wav', prefix)
    report['runtime_enrollment_capture'] = dict(frames=len(prefix) // 4, pcm_sha256=sha256(prefix),
        epoch=endpoint.enrollment_epoch, direction=endpoint.enrollment_direction,
        source_start_frame=0, gaps=endpoint.enrollment_gaps,
        provenance='first six seconds of real Endpoint capture in the explicitly granted epoch',
        submitted_as_reference_file=False)
    if len(prefix) != round(ENROLLMENT_SECONDS * RATE) * 4 or endpoint.enrollment_gaps:
        failures.append('six_second_runtime_capture_not_complete')
    if 'fixture_complete' not in markers:
        failures.append('full_recording_not_submitted')
    if 'profile_ready' not in markers:
        failures.append('runtime_voice_profile_not_ready')
    primary = markers.get('primary', math.inf)
    end = markers.get('primary_end', report['finished_monotonic'])
    grant = markers.get('grant', math.inf)
    ready = markers.get('profile_ready', math.inf)
    details = {}
    for name in endpoint.routes:
        source, rendered = traces[name + '.input'], traces[name + '.output']
        source_rows, output_rows = source.snapshot(), rendered.snapshot()
        full = complete_fixture_check(plan.clip.samples(), phase_audio(source, primary, end),
            phase_audio(rendered, primary, end) if name == plan.original_direction else None)
        for failed in full['failed_comparisons']:
            failures.append(name + ':complete_fixture_' + failed + '_does_not_match')
        stats = report['endpoint_before_stop']['routes'].get(name)
        drops = {key: stats.get(key) if stats else None for key in ('request_drops', 'playback_drops', 'expired_outputs')}
        if stats is None or any(value is None for value in drops.values()):
            failures.append(name + ':endpoint_drop_statistics_unavailable')
        details[name] = dict(complete_fixture_fidelity=full, pipeline_drop_counts=drops,
            input_wav_sha256=sha256(source.path.read_bytes()), output_wav_sha256=sha256(rendered.path.read_bytes()),
            input_clip_fraction=float(np.mean([r['clip_fraction'] for r in source_rows])) if source_rows else None,
            output_clip_fraction=float(np.mean([r['clip_fraction'] for r in output_rows])) if output_rows else None)
        if any(drops.values()):
            failures.append(name + ':pipeline_dropped_or_expired_audio')
        if any(r['clip_fraction'] for r in source_rows + output_rows):
            failures.append(name + ':clipped_audio_observed')
    selected = plan.translated_direction
    source, rendered = traces[selected + '.input'], traces[selected + '.output']
    early_frames = round(max(0, early_original_s - .25) * RATE)
    early = complete_similarity(plan.clip.samples()[:early_frames], phase_audio(rendered, primary, grant))
    report['early_original'] = dict(reference_frames=early_frames, result=early,
        scope='complete initial reference interval before the explicit grant; control tail excluded by 250 ms')
    if early is None or early['normalized_correlation'] < .9:
        failures.append('early_original_waveform_not_observed')
    source_onset = observed_onset(source, primary, end)
    translated_onset = observed_onset(rendered, ready, markers.get('control', end))
    report['cold_speaker_first_input_to_translated_output'] = onset_metrics(source_onset, translated_onset)
    report['cold_speaker_first_input_to_translated_output']['enrollment_time_subtracted'] = False
    report['speaker_enrollment_observed_ms'] = (ready - grant) * 1000 if math.isfinite(ready) and math.isfinite(grant) else None
    report['semantic_source_spans'] = semantic_spans(rows, selected, endpoint.enrollment_epoch)
    accepted = [r for r in rows if r['event'] == 'worker_audio' and r.get('direction') == selected and r.get('accepted')]
    report['accepted_translated_audio'] = dict(frames=sum(r['frames'] for r in accepted),
        seconds=sum(r['frames'] / r['sample_rate'] for r in accepted), rates=sorted({r['sample_rate'] for r in accepted}),
        epochs=sorted({r['epoch'] for r in accepted}))
    if not accepted or translated_onset is None:
        failures.append('live_profile_translated_output_not_observed')
    if any(r['sample_rate'] != 24000 or r['epoch'] != endpoint.enrollment_epoch for r in accepted):
        failures.append('unexpected_render_rate_or_epoch')
    if any(r['decision_monotonic'] < ready for r in accepted):
        failures.append('output_accepted_before_profile_ready')
    if any_active_block(rendered.snapshot(), grant + CONTROL_QUIET_AFTER_S, ready):
        failures.append('output_activity_while_runtime_profile_enrolling')
    errors = [r for r in rows if ((r['event'] == 'worker_control' and r.get('type') in ('error', 'dropped'))
        or r['event'] in ('endpoint_segment_rejected', 'endpoint_worker_error', 'endpoint_capture_failed',
                         'endpoint_playback_failed', 'endpoint_capture_overflow'))]
    report['worker_drops_rejections_and_errors'] = errors
    report['enrollment_period_errors_and_drops'] = [r for r in errors if grant <= r['at_monotonic'] <= ready]
    if errors:
        failures.append('worker_dropped_rejected_or_failed_audio')
    losses, scope = recording_network_losses(rows, primary, end)
    report['recording_network_losses'] = dict(count=len(losses), scope=scope)
    if losses:
        failures.append('connection_lost_during_recording')
    if args_control := report.get('control'):
        requested = args_control['requested_monotonic']
        active = [r for r in rendered.snapshot() if r['read_return_monotonic'] >= requested and r['rms'] >= ACTIVITY_RMS]
        args_control['last_active_block_observed_after_control_ms'] = max(
            (r['read_return_monotonic'] - requested) * 1000 for r in active) if active else 0.
        args_control['capture_buffer_uncertainty_ms'] = None
    if plan.case_id.startswith('controls_'):
        control = report.get('control')
        requested = control['requested_monotonic'] if control else math.inf
        committed = control['committed_monotonic'] if control else math.inf
        other_continues = first_active_run(traces[plan.original_direction + '.output'].snapshot(), requested + .04, end) is not None
        post_control = any_active_block(rendered.snapshot(), requested + CONTROL_QUIET_AFTER_S, end)
        accepted_after = [r for r in accepted if r['decision_monotonic'] >= committed]
        ack = any(r['event'] == 'endpoint_voice_permission_withdrawal_acknowledged'
                  and r.get('direction') == selected and r['at_monotonic'] >= requested for r in rows)
        closed = any(r['event'] == 'endpoint_player_closed' and r.get('direction') == selected
                     and requested <= r['at_monotonic'] < end for r in rows)
        failures.extend(control_checks(control, other_continues=other_continues, post_control_activity=post_control,
            accepted_after=accepted_after, revoke_ack=ack, player_closed=closed))
        report['control_observations'] = dict(other_output_continues=other_continues,
            late_output_activity=post_control, accepted_worker_packets_after_control=len(accepted_after),
            revoke_ack_observed=ack, native_player_close_observed=closed)
    useful_warnings = [r for r in report['warnings'] if primary <= r['warning_monotonic'] <= end]
    report['primary_phase_warnings'] = useful_warnings
    report['complete_audio_cleanliness_accepted'] = not useful_warnings and not failures
    first_ms = report['cold_speaker_first_input_to_translated_output']['observed_loopback_read_return_delta_ms']
    report['latency_goal_status'] = ('noncompliant_diagnostic_limit' if plan.endpoint.max_start_age_s > 3.
        else 'cold_speaker_goal_exceeded' if first_ms is not None and first_ms > 3000 else 'not_proven_by_single_pass')
    report['directions'] = details
    report['functional_voice_path_observed'] = bool(accepted and translated_onset is not None and 'profile_ready' in markers)
    return dict(failures=failures, control_and_waveform_checks_passed=not failures,
                full_task_acceptance=False, identity_listening_or_similarity_acceptance=False)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True, help='private source-specific permission, connection and exact virtual routes')
    parser.add_argument('--test-id', required=True, help='must exactly match the private current-test authorization')
    parser.add_argument('--case', choices=('live', 'controls'), required=True)
    parser.add_argument('--control', choices=('mute', 'revoke'), help='one separately exercised controls case; run revoke last')
    parser.add_argument('--output', type=Path, required=True, help='new private evidence directory')
    parser.add_argument('--timeout-s', type=float, default=55)
    parser.add_argument('--post-roll-s', type=float, default=8)
    parser.add_argument('--early-original-s', type=float, default=2)
    parser.add_argument('--validate-only', action='store_true', help='verify local permission/source/budget without opening devices or network')
    parser.add_argument('--_worker', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        plan = prepare_voice_plan(args.config, test_id=args.test_id, case=args.case, control=args.control)
        timing_budget(args.timeout_s, plan.clip.duration_s, args.post_roll_s, args.early_original_s)
        if args.validate_only:
            print(json.dumps(dict(status='local_inputs_validated', case=plan.case_id, frames=plan.clip.frames,
                duration_s=plan.clip.duration_s, runtime_capture_not_exercised=True, actual_audio_acceptance=False)))
            return 0
        if args._worker:
            return run_worker(args)
        args.output.mkdir(parents=True, exist_ok=False)
        command = [sys.executable, '-m', __spec__.name, *(sys.argv[1:] if argv is None else argv), '--_worker']
        return supervise(command, args.output, args.timeout_s)
    except Exception as error:
        print(json.dumps(dict(status='failed', error_type=type(error).__name__, actual_audio_acceptance=False)))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
