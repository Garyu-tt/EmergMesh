"""Synthetic logic checks for the real-device harness; never hardware evidence."""
from contextlib import contextmanager
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
import warnings
import wave

import numpy as np
from scipy import signal

from labs.voice_translation.audio import encode_pcm
from labs.voice_translation.endpoint import EndpointConfig, RouteConfig
from labs.voice_translation.endpoint_acceptance import (
    ACTIVITY_RMS, EventLog, LoopbackTrace, RATE, first_active_run, load_fleurs_clip,
    mute_check_failures, observed_onset, onset_metrics, original_similarity, sha256, supervise, validate_virtual_topology,
    WarningObserver, observed_recorder, pass_timing_budget, complete_fixture_check, complete_similarity,
)


class AcceptanceLogicTests(unittest.TestCase):
    def test_full_fixture_check_detects_tail_damage_missed_by_the_historical_early_metric(self):
        random = np.random.default_rng(42).standard_normal(RATE * 6).astype(np.float32) * .03
        source = np.column_stack((random, random))
        candidate = source.copy()
        candidate[RATE * 4:-1536] = source[RATE * 4 + 1536:]
        candidate[-1536:] = 0
        before = candidate.copy()
        early = original_similarity(source[:RATE * 2], candidate)
        self.assertGreater(early['normalized_correlation'], .999)
        full = complete_fixture_check(source, source, candidate)
        self.assertFalse(full['accepted'])
        self.assertEqual(full['failed_comparisons'], ['output', 'captured_input_to_output'])
        self.assertEqual(full['output']['reference_frames'], 288000)
        self.assertFalse(full['output']['time_warp_or_resample'])
        np.testing.assert_array_equal(candidate, before)

    def test_complete_comparison_requires_every_frame_and_preserves_a_fixed_delay(self):
        random = np.random.default_rng(7).standard_normal(RATE // 2).astype(np.float32) * .03
        source = np.column_stack((random, random))
        candidate = np.concatenate((np.zeros((1731, 2), dtype=np.float32), source * .7,
                                    np.zeros((4800, 2), dtype=np.float32)))
        result = complete_similarity(source, candidate)
        self.assertEqual(result['alignment_frames'], 1731)
        self.assertGreater(result['normalized_correlation'], .999)
        self.assertAlmostEqual(result['fitted_gain'], .7, places=4)
        self.assertIsNone(complete_similarity(source, candidate[:len(source) - 1]))
        self.assertTrue(complete_fixture_check(source, candidate)['accepted'])

    def test_explicit_recovery_twenty_seconds_preserves_global_deadline_and_old_default(self):
        timing = pass_timing_budget(60, 6, 6, 20, 5)
        self.assertEqual(timing['planned_pass_seconds'], 57)
        self.assertEqual(timing['effective_disconnect_wait_s'], 5)
        self.assertEqual(timing['requested_recovery_wait_s'], 20)
        self.assertEqual(timing['cleanup_reserve_s'], 3)
        old = pass_timing_budget(55, 6, 6, 10)
        self.assertIsNone(old['requested_disconnect_wait_s'])
        self.assertEqual(old['effective_disconnect_wait_s'], 10)
        self.assertEqual(old['planned_pass_seconds'], 52)
        for args in ((60, 6, 6, 21, 5), (55, 6, 6, 20, 5),
                     (60, 6, 6, 20, None), (60, 6, 6, 0, 5), (61, 6, 6, 20, 5)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                pass_timing_budget(*args)

    def make_corpus(self, directory):
        root = Path(directory)
        license_data = json.dumps({'license': 'CC-BY-4.0', 'voice_identity_allowed': False,
                                  'attribution': 'SYNTHETIC SCHEMA TEST ONLY; not actual FLEURS audio'}).encode()
        (root / 'license.json').write_bytes(license_data)
        t = np.arange(32000) / 16000
        pcm = encode_pcm(.3 * np.sin(2 * np.pi * 300 * t))
        path = root / 'fixture.wav'
        with wave.open(str(path), 'wb') as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(pcm)
        manifest = {'schema': 'emergmesh.voice-corpus.v1', 'samples': [{
            'id': 'synthetic_schema_fixture', 'path': 'fixture.wav', 'sha256': sha256(path.read_bytes()),
            'language': 'ru', 'direction': 'ru->en', 'scenario_detail': 'natural_read_speech_FLEURS_test',
            'source': {'dataset': 'google/fleurs', 'revision': 'SYNTHETIC TEST'},
            'consent': {'basis': 'licensed_dataset', 'file': 'license.json',
                        'sha256': sha256(license_data), 'voice_identity_allowed': False}}]}
        manifest_path = root / 'manifest.json'
        manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
        return manifest_path, manifest, path

    def test_fixed_corpus_hash_license_and_conversion_are_recorded(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest, _, source = self.make_corpus(directory)
            before = source.read_bytes()
            clip = load_fleurs_clip(manifest, 'synthetic_schema_fixture',
                                    RouteConfig('incoming', 'source', 'sink', 'ru', 'en'), clip_seconds=2)
            self.assertEqual(clip.frames, 96000)
            self.assertEqual(clip.samples().shape, (96000, 2))
            self.assertLessEqual(float(np.max(np.abs(clip.samples()))), .1201)
            self.assertLess(clip.metadata['fixture_gain'], 1)
            self.assertFalse(clip.metadata['voice_identity_used'])
            self.assertTrue(clip.metadata['original_bandwidth_not_restored_by_upsampling'])
            self.assertEqual(source.read_bytes(), before)
            source.write_bytes(before[:-1] + bytes([before[-1] ^ 1]))
            with self.assertRaises(ValueError):
                load_fleurs_clip(manifest, 'synthetic_schema_fixture', RouteConfig('incoming', 'a', 'b', 'ru', 'en'))

    def test_identity_permission_or_manifest_escape_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest, value, _ = self.make_corpus(directory)
            route = RouteConfig('incoming', 'a', 'b', 'ru', 'en')
            value['samples'][0]['consent']['voice_identity_allowed'] = True
            manifest.write_text(json.dumps(value))
            with self.assertRaises(ValueError):
                load_fleurs_clip(manifest, 'synthetic_schema_fixture', route)
            value['samples'][0]['consent']['voice_identity_allowed'] = False
            value['samples'][0]['path'] = '../other.wav'
            manifest.write_text(json.dumps(value))
            with self.assertRaises(ValueError):
                load_fleurs_clip(manifest, 'synthetic_schema_fixture', route)

    def test_fixture_gain_precedes_quantization_and_preserves_interpolation_overshoot(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest, value, source = self.make_corpus(directory)
            samples = np.tile(np.r_[np.full(80, .95), np.full(80, -.95)], 200).astype(np.float32)
            pcm = encode_pcm(samples)
            with wave.open(str(source), 'wb') as writer:
                writer.setnchannels(1)
                writer.setsampwidth(2)
                writer.setframerate(16000)
                writer.writeframes(pcm)
            original = source.read_bytes()
            value['samples'][0]['sha256'] = sha256(original)
            manifest.write_text(json.dumps(value))
            clip = load_fleurs_clip(manifest, 'synthetic_schema_fixture',
                                    RouteConfig('incoming', 'a', 'b', 'ru', 'en'), clip_seconds=2)
            floated = signal.resample_poly(np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768, 3, 1)
            peak = float(np.max(np.abs(floated)))
            self.assertGreater(peak, 1)
            expected = encode_pcm(np.column_stack((floated, floated)) * (.12 / peak))
            self.assertEqual(clip.pcm48, expected)
            self.assertEqual(clip.metadata['prepared_pcm16_encode_count'], 1)
            self.assertAlmostEqual(clip.metadata['fixture_gain'], .12 / peak)
            self.assertEqual(source.read_bytes(), original)

    def test_topology_requires_distinct_explicit_virtual_loops(self):
        inventory = {'outputs': [dict(id=name, name='Voicemeeter ' + name, channels=2) for name in 'abcd'],
                     'inputs': [dict(id=name, name='Voicemeeter ' + name, channels=2, is_loopback=True) for name in 'abcd']}
        routes = (RouteConfig('incoming', 'a', 'b'), RouteConfig('outgoing', 'c', 'd'))
        config = EndpointConfig('ws://127.0.0.1/v2/stream', routes)
        self.assertTrue(validate_virtual_topology(config, inventory))
        with self.assertRaises(ValueError):
            validate_virtual_topology(EndpointConfig(config.url, (routes[0], RouteConfig('outgoing', 'b', 'd'))), inventory)
        inventory['inputs'][0]['is_loopback'] = False
        with self.assertRaises(ValueError):
            validate_virtual_topology(config, inventory)
        inventory['inputs'][0]['is_loopback'] = True
        inventory['outputs'][0]['name'] = 'Physical speakers'
        with self.assertRaises(ValueError):
            validate_virtual_topology(config, inventory)

    def test_activity_requires_consecutive_signal_and_preserves_negative_clock_evidence(self):
        rows = [dict(sequence=i, read_return_monotonic=100 + i * .02, rms=value)
                for i, value in enumerate((0, .02, .02, 0, .02, .02, .02))]
        self.assertEqual(first_active_run(rows, 100)['sequence'], 4)
        self.assertIsNone(first_active_run(rows, 100, 100.1))
        source = dict(read_return_monotonic=100, sample_monotonic_estimate=99.99)
        output = dict(read_return_monotonic=99.98, sample_monotonic_estimate=99.97)
        metrics = onset_metrics(source, output)
        self.assertAlmostEqual(metrics['observed_loopback_read_return_delta_ms'], -20)
        self.assertFalse(metrics['observed_order_nonnegative'])
        self.assertIsNone(metrics['onset_to_dac_ms'])
        self.assertIsNone(metrics['device_buffer_clock_uncertainty_ms'])

    def test_inactive_mute_or_unexercised_duplex_is_never_a_success(self):
        control = {'directions': ['incoming'], 'output_active_at_request': {'incoming': True, 'outgoing': True},
                   'other_direction_epochs_unchanged': True}
        self.assertEqual(mute_check_failures(control, {'outgoing': True}), [])
        control['output_active_at_request']['incoming'] = False
        self.assertIn('mute_was_not_exercised_during_observed_output_activity', mute_check_failures(control, {'outgoing': True}))
        control['other_direction_epochs_unchanged'] = False
        failures = mute_check_failures(control, {'outgoing': False})
        self.assertIn('muting_one_direction_changed_the_other_epoch', failures)
        self.assertIn('outgoing:duplex_continuity_not_exercised_or_not_observed', failures)
        self.assertEqual(mute_check_failures(None, {}), ['requested_mute_condition_not_observed'])

    def test_loopback_wav_clocks_and_onset_have_actual_read_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            stop, owner = threading.Event(), []
            class Backend:
                @contextmanager
                def recorder(self, identifier):
                    owner.append(threading.get_ident())
                    class Recorder:
                        count = 0
                        def record(self, numframes):
                            self.count += 1
                            block = np.zeros((numframes, 2), dtype=np.float32)
                            if self.count >= 2:
                                block[100:] = .02
                            if self.count == 4:
                                stop.set()
                            return block
                    yield Recorder()
                    owner.append(threading.get_ident())
            log = EventLog(Path(directory) / 'events.jsonl')
            trace = LoopbackTrace(Backend(), 'explicit-synthetic-loopback', 'incoming.input', directory,
                                  stop, time.monotonic() + 1, log)
            trace.thread.start()
            trace.thread.join(1)
            self.assertFalse(trace.thread.is_alive())
            self.assertEqual(owner[0], owner[1])
            rows = trace.snapshot()
            self.assertEqual(len(rows), 4)
            with wave.open(str(trace.path), 'rb') as wav:
                self.assertEqual(wav.getnframes(), 3840)
                self.assertEqual(wav.getframerate(), 48000)
            onset = observed_onset(trace, 0)
            self.assertEqual(onset['wav_frame'], 1060)
            self.assertEqual(onset['read_return_monotonic'], rows[1]['read_return_monotonic'])
            self.assertAlmostEqual(onset['sample_monotonic_estimate'], rows[1]['read_return_monotonic'] - .02 + 100 / RATE)
            self.assertFalse(onset['calibrated_voice_activity'])
            log.close()

    def test_original_alignment_reports_gain_without_modifying_recordings(self):
        random = np.random.default_rng(42).standard_normal(RATE // 2).astype(np.float32) * .03
        source = np.column_stack((random, random))
        candidate = np.concatenate((np.zeros((1731, 2), dtype=np.float32), source * .7, np.zeros((4800, 2), dtype=np.float32)))
        saved = candidate.copy()
        result = original_similarity(source, candidate)
        self.assertGreater(result['normalized_correlation'], .999)
        self.assertEqual(result['alignment_frames'], 1731)
        self.assertAlmostEqual(result['fitted_gain'], .7, places=4)
        np.testing.assert_array_equal(candidate, saved)

    def test_supervisor_terminates_only_owned_child_and_never_marks_timeout_complete(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            (output / 'report.json').write_text(json.dumps({'status': 'running', 'partial': 'evidence retained'}))
            result = supervise([sys.executable, '-c', 'import time; time.sleep(5)'], output, .15)
            self.assertEqual(result, 124)
            report = json.loads((output / 'report.json').read_text())
            self.assertEqual(report['status'], 'timeout')
            self.assertEqual(report['partial'], 'evidence retained')
            self.assertTrue(report['owned_child_terminated'])
            self.assertFalse(report['real_audio_acceptance'])
            self.assertIsNone(report['onset_to_dac_ms'])

    def test_warning_evidence_identifies_parallel_recorder_and_actual_read_without_changing_samples(self):
        with tempfile.TemporaryDirectory() as directory:
            log = EventLog(Path(directory) / 'events.jsonl')
            observer, barrier, failures = WarningObserver(log), threading.Barrier(2), []
            previous = warnings.showwarning
            signal = np.full((960, 2), .125, dtype=np.float32)
            class Backend:
                @contextmanager
                def recorder(self, identifier):
                    warnings.warn('synthetic recorder opening', RuntimeWarning)
                    class Recorder:
                        def record(self, numframes):
                            barrier.wait(2)
                            warnings.warn('data discontinuity in recording', RuntimeWarning)
                            return signal
                    try:
                        yield Recorder()
                    finally:
                        warnings.warn('synthetic recorder closing', RuntimeWarning)
            def record(label):
                try:
                    with observed_recorder(Backend(), 'private-device-id', label, observer) as recorder:
                        for _ in range(2):
                            self.assertIs(recorder.record(numframes=960), signal)
                except BaseException as error:
                    failures.append(error)
            started = time.monotonic()
            with observer:
                workers = [threading.Thread(target=record, args=(label,))
                           for label in ('incoming.input', 'outgoing.endpoint_capture')]
                for worker in workers:
                    worker.start()
                for worker in workers:
                    worker.join(3)
                self.assertFalse(any(worker.is_alive() for worker in workers))
            self.assertFalse(failures)
            self.assertIs(warnings.showwarning, previous)
            self.assertEqual(observer.total, 8)
            self.assertEqual(observer.discontinuities, 4)
            rows = observer.snapshot()
            self.assertTrue(all(row['warning_monotonic'] >= started for row in rows))
            for label in ('incoming.input', 'outgoing.endpoint_capture'):
                owned = [row for row in rows if row['owner_label'] == label]
                self.assertEqual([row['operation'] for row in owned],
                                 ['recorder_open', 'record', 'record', 'recorder_close'])
                self.assertEqual([row['read_sequence'] for row in owned if row['operation'] == 'record'], [0, 1])
            self.assertNotIn('private-device-id', json.dumps(rows))
            log.close()


if __name__ == '__main__':
    unittest.main()
