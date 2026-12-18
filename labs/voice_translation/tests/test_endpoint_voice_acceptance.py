"""Synthetic harness invariants; no device, human audio, model or network."""
from __future__ import annotations

import copy
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
import wave

import numpy as np

from labs.voice_translation.audio import PCMFrame, decode_pcm, encode_pcm
from labs.voice_translation.endpoint import EndpointConfig
from labs.voice_translation.endpoint_voice_acceptance import (
    AuthorizedClip, CASE_IDS, CONFIG_SCHEMA, CONSENT_BASIS, CONSENT_SCHEMA, TEST_SCOPE, VoicePlan,
    VoiceEvidenceEndpoint, active_now, analyze_run, any_active_block, cleanup_owned, control_checks, load_authorized_clip,
    prepare_voice_plan, recording_network_losses, control_diagnostics,
    semantic_spans, sha256, timing_budget, validate_live_capabilities,
)
from labs.voice_translation.protocol import AudioPacket
from labs.voice_translation.segment_control import build_segment_control


class FakeDevices:
    """Inventory-only fixture; no worker/server or native device dependency."""
    def inventory(self):
        return {'inputs': [{'id': 'source-a', 'name': 'Synthetic virtual source', 'channels': 2,
                            'is_loopback': True}],
                'outputs': [{'id': 'sink-a', 'name': 'Synthetic virtual output', 'channels': 2}]}

    def recorder(self, *_):
        raise AssertionError('voice harness logic tests never open a recorder')

    def player(self, *_):
        raise AssertionError('voice harness logic tests never open a player')


def raw_samples():
    timeline = np.arange(960) / 48000
    return np.column_stack((.1 * np.sin(2 * np.pi * 1000 * timeline),
                            .1 * np.sin(2 * np.pi * 12000 * timeline)))


class MemoryLog:
    def __init__(self):
        self.rows = []

    def add(self, event, **fields):
        row = dict(event=event, at_monotonic=100.9, **fields)
        self.rows.append(row)
        return row


def capabilities():
    return {'voice_identity': {'version': 1, 'enabled': True, 'identity_required': True,
        'attribution': 'operator_configured_single_speaker', 'languages': ['uk'],
        'speakers': [{'id': 'participant-synthetic', 'directions': ['incoming']}],
        'enrollment_target_seconds': 6., 'min_voiced_seconds': 3., 'identity_quality_validated': False},
        'tts': {'uk': {'backend': 'RemoteTTS', 'remote': {'languages': {'uk': {
            'backend': 'HolosLiveTTS', 'model_revision': 'synthetic-fixture-only'}}}}}}


class ConsentLoaderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = b'OggS' + b'synthetic-not-real-audio' * 3
        self.pcm = (np.sin(np.arange(12 * 48000) * .03) * 1000).astype('<i2').tobytes()
        wav = io.BytesIO()
        with wave.open(wav, 'wb') as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(48000)
            file.writeframes(self.pcm)
        self.wav = wav.getvalue()
        (self.root / 'recording.ogg').write_bytes(self.source)
        (self.root / 'recording.wav').write_bytes(self.wav)
        self.consent = dict(schema=CONSENT_SCHEMA, basis=CONSENT_BASIS, voice_identity_allowed=True,
            source_sha256=sha256(self.source), source_bytes=len(self.source),
            public_redistribution_or_public_Git_authorized=False,
            permission_for_unrelated_voices_or_future_tasks_inferred=False,
            derived_artifacts={'recording.wav': dict(sha256=sha256(self.wav), bytes=len(self.wav),
                pcm_sha256=sha256(self.pcm), sample_rate=48000, channels=1, frames=12 * 48000)})
        self.write_consent()
        (self.root / 'connection.json').write_text(json.dumps({'url': 'ws://127.0.0.1:8766/v2/stream'}))
        (self.root / 'token.txt').write_text('synthetic-token-not-a-real-credential-123456')
        self.value = dict(schema=CONFIG_SCHEMA, connection_file=str(self.root / 'connection.json'),
            token_file=str(self.root / 'token.txt'), source_file=str(self.root / 'recording.ogg'),
            pcm48_wav=str(self.root / 'recording.wav'), consent_file=str(self.root / 'consent.json'),
            translated_direction='incoming', routes=[dict(direction='incoming', source_id='source-a',
                sink_id='sink-a', source_lang='ru', target_lang='uk')],
            test_authorization=dict(test_id='synthetic-current-test', scope=TEST_SCOPE, basis=CONSENT_BASIS,
                source_sha256=sha256(self.source), pcm_wav_sha256=sha256(self.wav),
                voice_identity_allowed=True, single_speaker_confirmed=True, full_recording_required=True,
                runtime_capture_only=True, authorized_cases=list(CASE_IDS), speaker_id='participant-synthetic'))

    def tearDown(self):
        self.tmp.cleanup()

    def write_consent(self):
        (self.root / 'consent.json').write_text(json.dumps(self.consent))

    def load(self, value=None, **kw):
        return load_authorized_clip(value or self.value, test_id=kw.get('test_id', 'synthetic-current-test'),
                                    case_id=kw.get('case_id', 'live'))

    def test_complete_source_is_bound_and_stereo_duplication_is_byte_exact(self):
        clip = self.load()
        self.assertEqual(clip.frames, 12 * 48000)
        expected = np.repeat(np.frombuffer(self.pcm, '<i2'), 2).tobytes()
        self.assertEqual(clip.pcm48, expected)
        self.assertEqual(clip.metadata['playback_gain'], 1.)
        self.assertTrue(clip.metadata['full_recording_used'])
        self.assertFalse(clip.metadata['independent_human_identity_verification'])

    def test_wrong_test_case_or_corpus_permission_is_rejected(self):
        with self.assertRaises(ValueError):
            self.load(test_id='a-different-task')
        changed = copy.deepcopy(self.value)
        changed['test_authorization']['authorized_cases'] = ['live']
        with self.assertRaises(ValueError):
            self.load(changed, case_id='controls_mute')
        self.consent['schema'] = 'fleurs.licensed-corpus.v1'
        self.write_consent()
        with self.assertRaises(ValueError):
            self.load()

    def test_source_or_decoded_pcm_mutation_fails_even_with_same_length(self):
        (self.root / 'recording.ogg').write_bytes(self.source[:-1] + b'X')
        with self.assertRaises(ValueError):
            self.load()
        (self.root / 'recording.ogg').write_bytes(self.source)
        mutated = bytearray(self.wav)
        mutated[-5] ^= 1
        (self.root / 'recording.wav').write_bytes(mutated)
        with self.assertRaises(ValueError):
            self.load()

    def test_a_precut_six_second_prompt_cannot_replace_the_full_recording(self):
        data = io.BytesIO()
        with wave.open(data, 'wb') as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(48000)
            file.writeframes(self.pcm[:6 * 48000 * 2])
        cropped = data.getvalue()
        (self.root / 'recording.wav').write_bytes(cropped)
        self.value['test_authorization']['pcm_wav_sha256'] = sha256(cropped)
        with self.assertRaises(ValueError):
            self.load()
        # Even a rewritten synthetic manifest cannot turn this into a full
        # 12-20s runtime fixture. Real grants are never generated by tests.
        self.consent['derived_artifacts']['recording.wav'].update(
            sha256=sha256(cropped), bytes=len(cropped), frames=6 * 48000,
            pcm_sha256=sha256(self.pcm[:6 * 48000 * 2]))
        self.write_consent()
        with self.assertRaises(ValueError):
            self.load()

    def test_controls_require_second_explicit_route_and_no_prompt_fields(self):
        config = self.root / 'test.json'
        config.write_text(json.dumps(self.value))
        plan = prepare_voice_plan(config, test_id='synthetic-current-test', case='live')
        self.assertEqual(plan.endpoint.routes[0].mode, 'Muted')
        with self.assertRaises(ValueError):
            prepare_voice_plan(config, test_id='synthetic-current-test', case='controls', control='mute')
        changed = copy.deepcopy(self.value)
        changed['routes'].append(dict(direction='outgoing', source_id='source-b', sink_id='sink-b',
                                      source_lang='ru', target_lang='uk'))
        config.write_text(json.dumps(changed))
        plan = prepare_voice_plan(config, test_id='synthetic-current-test', case='controls', control='revoke')
        self.assertEqual(plan.original_direction, 'outgoing')
        changed['voice_prompt_file'] = str(self.root / 'recording.wav')
        config.write_text(json.dumps(changed))
        with self.assertRaises(ValueError):
            prepare_voice_plan(config, test_id='synthetic-current-test', case='live')


class VoiceObservationTests(unittest.TestCase):
    def setUp(self):
        self.log = MemoryLog()
        config = EndpointConfig.from_dict({'url': 'ws://127.0.0.1:8766/v2/stream', 'routes': [{
            'direction': 'incoming', 'source_id': 'source-a', 'sink_id': 'sink-a',
            'source_lang': 'ru', 'target_lang': 'uk', 'mode': 'Original',
            'identity_required': True, 'speaker_id': 'participant-synthetic'}]})
        self.endpoint = VoiceEvidenceEndpoint(config, backend=FakeDevices(), evidence=self.log, clock=lambda: 100.9)
        self.endpoint.network_ready(capabilities=capabilities())

    def tearDown(self):
        self.endpoint.stop()
        self.endpoint.join()

    def test_enrollment_contains_only_real_capture_in_new_granted_epoch(self):
        route = self.endpoint.routes['incoming']
        old_epoch = route.session.epoch
        self.endpoint.captured('incoming', raw_samples(), 100., old_epoch)
        self.assertEqual(self.endpoint.enrollment_pcm, b'')
        self.endpoint.grant_voice('incoming', 'participant-synthetic', single_speaker_confirmed=True)
        new_epoch = route.session.epoch
        self.assertGreater(new_epoch, old_epoch)
        self.endpoint.captured('incoming', raw_samples(), 100., old_epoch)
        self.assertEqual(self.endpoint.enrollment_pcm, b'')
        expected = bytearray()
        for i in range(301):
            block = raw_samples() * (1 if i % 2 else .5)
            self.endpoint.captured('incoming', block, 100 + i * .02, new_epoch)
            self.endpoint.outbound.get_nowait()
            if i < 300:
                expected.extend(encode_pcm(block))
        self.assertEqual(bytes(self.endpoint.enrollment_pcm), bytes(expected))
        self.assertEqual(len(expected) // 4, 288000)
        self.assertEqual(self.endpoint.enrollment_gaps, [])
        binding = self.endpoint.pending_voice_grant('incoming', new_epoch)
        self.assertEqual(binding['source_start_frame'], 0)
        self.assertFalse(any(k in binding for k in ('voice_path', 'reference', 'reference_wav', 'embedding')))

    def test_readiness_and_revoke_observations_do_not_regrant(self):
        self.endpoint.grant_voice('incoming', 'participant-synthetic', single_speaker_confirmed=True)
        route = self.endpoint.routes['incoming']
        epoch = route.session.epoch
        ready = dict(type='voice_status', direction='incoming', epoch=epoch, speaker_id='participant-synthetic',
                     state='ready', buffered_seconds=6., voiced_seconds=3.1)
        self.endpoint.receive_control(ready)
        self.assertEqual(self.endpoint.profile_ready_observation['epoch'], epoch)
        self.endpoint.revoke_voice('incoming', 'participant-synthetic')
        before = route.session.epoch
        self.endpoint.receive_control(dict(ready, state='revoked'))
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.assertEqual(route.session.epoch, before)
        self.assertEqual(route.session.mode, 'Muted')
        with self.assertRaises(RuntimeError):
            self.endpoint.grant_voice('incoming', 'participant-synthetic', single_speaker_confirmed=True)

    def test_post_revoke_stale_worker_packet_is_recorded_as_rejected(self):
        self.endpoint.grant_voice('incoming', 'participant-synthetic', single_speaker_confirmed=True)
        epoch = self.endpoint.routes['incoming'].session.epoch
        self.endpoint.revoke_voice('incoming', 'participant-synthetic')
        frame = PCMFrame(bytes(960), 24000, 1, 0, 100., 0)
        accepted = self.endpoint.receive_audio(AudioPacket('incoming', epoch, frame, True, 960))
        self.assertFalse(accepted)
        row = self.log.rows[-1]
        self.assertEqual(row['epoch'], epoch)
        self.assertGreater(row['decision_epoch'], epoch)
        self.assertFalse(row['accepted'])

    def test_wire_preview_provenance_and_stage_metrics_survive_private_evidence(self):
        route = self.endpoint.routes['incoming']
        self.endpoint.captured('incoming', raw_samples(), 100., route.session.epoch)
        frame = PCMFrame(encode_pcm(raw_samples()), 48000, 2, 0, 100., 0)
        prepared = dict(source_text='Синтетичний текст. ' * 200, translated_text='Тестова відповідь.',
            prosody={'f0_hz': [150.] * 400}, asr_ms=123., mt_ms=45., asr_rtf=.2,
            asr_rtf_scope='retained_context_audio', asr_stream={'context_seconds': 8.,
            'policy': 'synthetic', 'private_unknown': 'must-not-copy'})
        event = build_segment_control('incoming', route.session.epoch, frame, prepared)
        self.endpoint.receive_control(event)
        row = self.log.rows[-1]
        self.assertTrue(row['wire_metadata']['text']['source_text']['truncated'])
        self.assertEqual(row['wire_metadata']['text']['source_text']['original_characters'], len(prepared['source_text']))
        self.assertEqual(row['asr_ms'], 123.)
        self.assertEqual(row['asr_rtf_scope'], 'retained_context_audio')
        self.assertTrue(row['wire_metadata']['asr_stream_fields_omitted'])
        self.assertNotIn('private_unknown', row['asr_stream'])
        self.assertNotIn('prosody', row)
        self.endpoint.receive_control(dict(type='segment_end', direction='incoming', epoch=route.session.epoch,
            tts_generation_rtf=.25, tts_generation_elapsed_ms=500., tts_queue_ms=12.,
            tts_elapsed_ms=2000., tts_elapsed_scope='generation_plus_paced_wire_delivery',
            bearer='must-not-copy'))
        row = self.log.rows[-1]
        self.assertEqual(row['tts_generation_rtf'], .25)
        self.assertEqual(row['tts_elapsed_ms'], 2000.)
        self.assertEqual(row['tts_elapsed_scope'], 'generation_plus_paced_wire_delivery')
        self.assertNotIn('bearer', row)

    def test_malformed_nested_diagnostics_cannot_expand_or_poison_json_evidence(self):
        event = dict(asr_ms=float('nan'), tts_generation_rtf=float('inf'),
            asr_stream={'asr_model_ms': [1] * 10000, 'context_seconds': 8., 'private': 'secret',
                        'policy': 'x' * 1000},
            wire_metadata={'schema': 'emergmesh.segment-control.v1', 'secret': 'private',
                'text': {'source_text': {'truncated': True, 'original_characters': 999999},
                         'translated_text': {'truncated': False, 'original_characters': 4, 'secret': 'private'}}})
        recorded = control_diagnostics(event)
        self.assertEqual(recorded['asr_stream'], {'context_seconds': 8.})
        self.assertEqual(recorded['wire_metadata']['text'], {'translated_text': {
            'truncated': False, 'original_characters': 4}})
        self.assertNotIn('asr_ms', recorded)
        self.assertNotIn('tts_generation_rtf', recorded)
        self.assertNotIn('secret', json.dumps(recorded, allow_nan=False))


class AcceptanceCriteriaTests(unittest.TestCase):
    def test_serialized_order_separates_same_tick_cleanup_from_recording_loss(self):
        start = dict(event='phase_start', phase='complete_authorized_recording', at_monotonic=100.)
        end = dict(event='phase_end', phase='complete_authorized_recording', at_monotonic=114.)
        loss = dict(event='endpoint_network_lost', at_monotonic=114.)
        self.assertEqual(recording_network_losses([start, end, loss], 100., 114.),
                         ([], 'timestamp_with_equal_boundary_event_order'))
        self.assertEqual(recording_network_losses([start, loss, end], 100., 114.),
                         ([loss], 'timestamp_with_equal_boundary_event_order'))
        # Timestamp is taken before EventLog's lock: an in-phase event may be
        # appended late and must remain a failure regardless of append order.
        delayed = dict(loss, at_monotonic=113.9)
        self.assertEqual(recording_network_losses([start, end, delayed], 100., 114.),
                         ([delayed], 'timestamp_with_equal_boundary_event_order'))
        # Older/incomplete or ambiguous logs must not get an unsupported pass.
        for rows in ([loss], [start, start, end, loss]):
            self.assertEqual(recording_network_losses(rows, 100., 114.),
                             ([loss], 'inclusive_timestamp_fallback'))

    def test_required_backend_and_six_second_runtime_profile(self):
        validate_live_capabilities(capabilities(), 'incoming', 'participant-synthetic')
        caps = capabilities()
        caps['tts']['uk']['remote']['languages']['uk']['backend'] = 'PiperTTS'
        with self.assertRaises(RuntimeError):
            validate_live_capabilities(caps, 'incoming', 'participant-synthetic')
        caps = capabilities()
        caps['voice_identity']['enrollment_target_seconds'] = 2.
        with self.assertRaises(RuntimeError):
            validate_live_capabilities(caps, 'incoming', 'participant-synthetic')

    def test_control_cannot_pass_if_output_was_not_active_or_other_route_changed(self):
        control = dict(action='mute', output_active_at_request=True, other_output_active_at_request=True,
                       other_epoch_unchanged=True, other_mode_unchanged=True, selected_epoch_advanced=True,
                       selected_mode_muted=True, ephemeral_profile_cleared=True, permission_revoked=True)
        options = dict(other_continues=True, post_control_activity=False, accepted_after=[],
                       revoke_ack=False, player_closed=True)
        self.assertEqual(control_checks(control, **options), [])
        self.assertIn('translated_output_not_active_at_control', control_checks(
            dict(control, output_active_at_request=False), **options))
        self.assertIn('other_direction_changed_by_control', control_checks(
            dict(control, other_epoch_unchanged=False), **options))
        self.assertIn('durable_revoke_ack_not_observed', control_checks(dict(control, action='revoke'), **options))
        self.assertIn('worker_output_accepted_after_local_control', control_checks(
            control, **dict(options, accepted_after=[1])))
        self.assertIn('other_direction_continuity_not_observed', control_checks(
            control, **dict(options, other_continues=False)))
        self.assertIn('native_player_close_not_observed_after_control', control_checks(
            control, **dict(options, player_closed=False)))

    def test_old_output_activity_is_not_current_activity(self):
        row = dict(read_return_monotonic=10., rms=.1)
        self.assertTrue(active_now([row], 10.1))
        self.assertFalse(active_now([row], 10.3))

    def test_an_isolated_late_twenty_or_forty_ms_burst_fails_quiet_window(self):
        for count in (1, 2):
            rows = [dict(read_return_monotonic=10.6 + i * .02, rms=.1, sequence=i) for i in range(count)]
            self.assertTrue(any_active_block(rows, 10.5, 11.))
            control = dict(action='mute', output_active_at_request=True, other_output_active_at_request=True,
                other_epoch_unchanged=True, other_mode_unchanged=True, selected_epoch_advanced=True,
                selected_mode_muted=True, ephemeral_profile_cleared=True, permission_revoked=False)
            failures = control_checks(control, other_continues=True,
                post_control_activity=any_active_block(rows, 10.5, 11.), accepted_after=[],
                revoke_ack=False, player_closed=True)
            self.assertIn('output_activity_after_declared_control_quiet_window', failures)

    def test_full_fixture_and_cleanup_fit_existing_sixty_second_bound(self):
        budget = timing_budget(55, 19.88, 8, 2)
        self.assertEqual(budget['full_recording_s'], 19.88)
        self.assertEqual(budget['cleanup_reserve_s'], 3)
        timing_budget(60, 20, 12, 3)
        for args in ((61, 19.88, 8, 2), (40, 19.88, 8, 2), (60, 6, 8, 2), (60, 19.88, 13, 2)):
            with self.assertRaises(ValueError):
                timing_budget(*args)

    def test_semantic_clock_is_source_origin_to_receive_not_remote_or_dac(self):
        rows = [dict(event='worker_control', type='segment', direction='incoming', epoch=4,
                     source_start_frame=384000, source_frames=28800, source_rate=48000,
                     capture_monotonic=108., speech_onset_monotonic=108.1),
                dict(event='worker_audio', direction='incoming', epoch=4, source_start_frame=384000,
                     source_frames=28800, capture_monotonic=108., decision_monotonic=110.5,
                     frames=480, sample_rate=24000, accepted=True)]
        span = semantic_spans(rows, 'incoming', 4)[0]
        self.assertEqual(span['source_capture_estimate_to_first_worker_audio_ms'], 2500)
        self.assertEqual(span['source_start_frame'], 384000)
        self.assertIsNone(span['per_span_actual_loopback_onset_ms'])
        self.assertIsNone(span['per_span_actual_dac_onset_ms'])
        self.assertEqual(semantic_spans(rows, 'incoming', 5), [])

    def analyze_synthetic_recording(self, network_lost_at=()):
        # All samples are deterministic synthetic tones. This exercises the
        # actual WAV/clock analyzer, not a physical timing/identity claim.
        config = EndpointConfig.from_dict({'url': 'ws://127.0.0.1:8766/v2/stream', 'routes': [{
            'direction': 'incoming', 'source_id': 'source-a', 'sink_id': 'sink-a',
            'source_lang': 'ru', 'target_lang': 'uk', 'mode': 'Muted'}]})
        samples = np.zeros((12 * 48000, 2), dtype=np.float32)
        speech = .04 * np.sin(np.arange(int(11.7 * 48000)) * .0321)
        samples[int(.3 * 48000):] = speech[:, None]
        clip = AuthorizedClip(encode_pcm(samples), {})
        plan = VoicePlan(config, Path('unused'), clip, 'synthetic-current-test',
                         'participant-synthetic', 'incoming', None, 'live')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = np.pad(samples, ((0, 2 * 48000), (0, 0)))
            rendered = np.zeros_like(source)
            rendered[:2 * 48000] = source[:2 * 48000]
            rendered[9 * 48000:12 * 48000] = source[5 * 48000:8 * 48000]
            traces = {}
            for label, audio in (('incoming.input', source), ('incoming.output', rendered)):
                path = root / (label + '.wav')
                with wave.open(str(path), 'wb') as file:
                    file.setnchannels(2)
                    file.setsampwidth(2)
                    file.setframerate(48000)
                    file.writeframes(encode_pcm(audio))
                clock = [dict(sequence=i, source_start_frame=i * 960, frames=960,
                              read_return_monotonic=100 + (i + 1) * .02,
                              rms=float(np.sqrt(np.mean(block * block))), clip_fraction=0.)
                         for i, block in enumerate(audio.reshape(-1, 960, 2))]
                traces[label] = SimpleNamespace(path=path, snapshot=lambda saved=clock: list(saved))
            endpoint = SimpleNamespace(capture_rows_overflow=False, capture_rows=[],
                enrollment_pcm=clip.pcm48[2 * 48000 * 4:8 * 48000 * 4], enrollment_epoch=4,
                enrollment_direction='incoming', enrollment_gaps=[], routes={'incoming': object()})
            report = dict(markers=dict(primary=100., grant=102., profile_ready=108., fixture_complete=112., primary_end=114.),
                wasapi_owner_observations={'requested_policy_and_cleanup_observed': True},
                warning_event_writer={'writer_error_type': None, 'queued_events_dropped': 0, 'events_written': 0},
                warnings=[], cleanup_error_types=[], finished_monotonic=114.,
                endpoint_before_stop={'routes': {'incoming': dict(request_drops=0, playback_drops=0, expired_outputs=0)}})
            rows = [dict(event='worker_audio', direction='incoming', epoch=4, decision_monotonic=109.,
                         source_start_frame=288000, capture_monotonic=108., frames=480, sample_rate=24000,
                         accepted=True)]
            rows.extend(dict(event='endpoint_network_lost', at_monotonic=at) for at in network_lost_at)
            checks = analyze_run(plan, report, rows, endpoint, traces, root, 2.)
            return checks, report

    def test_analysis_keeps_full_input_and_six_second_enrollment_in_cold_latency(self):
        checks, report = self.analyze_synthetic_recording()
        self.assertEqual(checks['failures'], [])
        self.assertAlmostEqual(report['speaker_enrollment_observed_ms'], 6000)
        metrics = report['cold_speaker_first_input_to_translated_output']
        self.assertGreater(metrics['observed_loopback_read_return_delta_ms'], 8600)
        self.assertFalse(metrics['enrollment_time_subtracted'])
        self.assertEqual(report['directions']['incoming']['complete_fixture_fidelity']['input']['reference_frames'], 576000)
        self.assertEqual(report['latency_goal_status'], 'cold_speaker_goal_exceeded')
        self.assertFalse(checks['full_task_acceptance'])

    def test_cleanup_disconnect_after_phase_end_is_not_recording_failure(self):
        checks, _ = self.analyze_synthetic_recording(network_lost_at=(114.001,))
        self.assertEqual(checks['failures'], [])

    def test_disconnect_within_recording_including_its_boundaries_fails(self):
        for at in (100., 109., 114.):
            with self.subTest(at=at):
                checks, _ = self.analyze_synthetic_recording(network_lost_at=(at,))
                self.assertEqual(checks['failures'], ['connection_lost_during_recording'])


class CleanupFaultTests(unittest.TestCase):
    def exercise(self, fail):
        calls = []

        def action(name, result=None):
            def do(*args, **kwargs):
                calls.append(name)
                if name == fail:
                    raise OSError('synthetic fault with no private information')
                return result
            return do

        class FakeThread:
            def __init__(self, name, started=True):
                self.name, self.ident = name, 1 if started else None
            def join(self, timeout=None):
                if self.ident is None:
                    raise AssertionError('unstarted thread must not be joined')
                action('join_' + self.name)()
            def is_alive(self):
                return False

        route = SimpleNamespace(session=SimpleNamespace(close=action('session_close')),
                                wake=SimpleNamespace(set=action('route_wake')))
        endpoint = SimpleNamespace(routes={'incoming': route}, threads=[FakeThread('endpoint')],
            snapshot=action('snapshot', {'routes': {}}), set_mode=action('mode'), stop=action('stop'),
            stop_event=SimpleNamespace(set=action('endpoint_signal')),
            network=SimpleNamespace(thread=FakeThread('network'), request_reconnect=action('network_signal')))
        traces = {'first': SimpleNamespace(label='first', thread=FakeThread('first')),
                  'not_started': SimpleNamespace(label='not_started', thread=FakeThread('not_started', False)),
                  'last': SimpleNamespace(label='last', thread=FakeThread('last'))}
        players = {'player': SimpleNamespace(label='player', thread=FakeThread('player'))}
        observer = SimpleNamespace(close=action('observer_close'), total=0, discontinuities=0,
            snapshot=action('warning_snapshot', []), writer_status=action('writer_status', dict(
                writer_still_running=False, writer_error_type=None, queued_events_dropped=0, events_written=0)))
        probe = SimpleNamespace(snapshot=action('probe_snapshot', {'requested_policy_and_cleanup_observed': True}))
        report = {'status': 'observed'}
        cleanup_owned(endpoint, SimpleNamespace(set=action('fixture_signal')), traces, players, observer, probe, report)
        for expected in ('mode', 'stop', 'fixture_signal', 'join_first', 'join_last', 'join_player',
                         'join_endpoint', 'join_network', 'observer_close', 'warning_snapshot', 'writer_status'):
            self.assertIn(expected, calls)
        self.assertNotIn('join_not_started', calls)
        self.assertEqual(report['status'], 'failed')
        self.assertTrue(report['cleanup_errors'])
        return calls, report

    def test_snapshot_failure_cannot_skip_stopping_and_joining_owners(self):
        self.exercise('snapshot')

    def test_stop_failure_signals_every_remaining_owner_before_join(self):
        calls, _ = self.exercise('stop')
        for name in ('endpoint_signal', 'session_close', 'route_wake', 'network_signal'):
            self.assertIn(name, calls)

    def test_one_join_failure_cannot_skip_others_or_warning_cleanup(self):
        self.exercise('join_first')

    def test_warning_close_failure_still_records_failure_and_remaining_evidence(self):
        self.exercise('observer_close')


if __name__ == '__main__':
    unittest.main()
