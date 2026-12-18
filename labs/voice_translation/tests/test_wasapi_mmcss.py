"""Synthetic native-contract tests; no Windows audio or scheduling is exercised."""
from contextlib import contextmanager
import ctypes
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from labs.voice_translation import wasapi_mmcss as module
from labs.voice_translation.endpoint import SoundcardBackend
from labs.voice_translation.wasapi_mmcss import MMCSSAudio, MMCSSRegistrationError, WasapiThreadProbe, native_parameters


class FakeAPI:
    def __init__(self):
        self.calls = []
        self.handle = 0x1234567887654321

    def register_audio(self):
        self.calls.append(('register', threading.get_native_id()))
        return self.handle, 7

    def unregister(self, handle):
        if handle != self.handle:
            raise AssertionError('task handle truncated or changed')
        self.calls.append(('revert', threading.get_native_id()))


class FakeNative:
    buffersize, deviceperiod, currentpadding = 1920, (.01, .003), 240

    def __init__(self, events=None):
        self.events = [] if events is None else events
        self.signal = np.full((960, 2), .125, dtype=np.float32)

    def __enter__(self):
        self.events.append(('open', threading.get_native_id()))
        return self

    def __exit__(self, *_):
        self.events.append(('close', threading.get_native_id()))

    def record(self, numframes):
        self.events.append(('record', threading.get_native_id(), numframes))
        return self.signal

    def play(self, samples):
        if samples is not self.signal:
            raise AssertionError('wrapper replaced the supplied audio object')
        self.events.append(('play', threading.get_native_id(), len(samples)))
        return 'original-return-value'


class MMCSSOwnerTests(unittest.TestCase):
    def test_disabled_registration_never_loads_native_library(self):
        def unexpected():
            self.fail('disabled MMCSS attempted native loading')
        policy = MMCSSAudio(False, api_factory=unexpected)
        with policy:
            self.assertFalse(policy.snapshot()['registered'])
        self.assertIsNone(policy.snapshot()['reverted'])
        self.assertFalse(policy.snapshot()['prior_thread_policy_observed'])

    def test_registered_owner_reverts_even_when_audio_body_raises(self):
        api = FakeAPI()
        policy = MMCSSAudio(True, api_factory=lambda: api)
        with self.assertRaisesRegex(ValueError, 'audio failure'):
            with policy:
                raise ValueError('audio failure')
        self.assertEqual(api.calls, [('register', threading.get_native_id()), ('revert', threading.get_native_id())])
        row = policy.snapshot()
        self.assertTrue(row['registered'])
        self.assertTrue(row['reverted'])
        self.assertEqual(row['native_tid'], row['revert_native_tid'])

    def test_foreign_thread_cannot_revert_original_owner(self):
        api, failures = FakeAPI(), []
        policy = MMCSSAudio(True, api_factory=lambda: api)
        policy.__enter__()
        def foreign():
            try:
                policy.__exit__(None, None, None)
            except BaseException as error:
                failures.append(type(error))
        thread = threading.Thread(target=foreign)
        thread.start(); thread.join(1)
        self.assertEqual(failures, [RuntimeError])
        self.assertEqual(len(api.calls), 1)
        policy.__exit__(None, None, None)
        self.assertTrue(policy.snapshot()['reverted'])

    def test_registration_failure_prevents_opening_audio_and_records_safe_error(self):
        class Denied(FakeAPI):
            def register_audio(self):
                raise OSError(5, 'private details must not enter the report')
        probe = WasapiThreadProbe(True, api_factory=Denied)
        def forbidden():
            self.fail('audio was opened after registration failure')
        with self.assertRaises(MMCSSRegistrationError):
            with probe.stream(forbidden, kind='capture', rate=48000, requested_frames=960):
                pass
        row = probe.snapshot()['contexts'][0]
        self.assertFalse(row['device_opened'])
        self.assertEqual(row['mmcss']['registration_error_code'], 5)
        self.assertNotIn('private details', str(row))
        self.assertFalse(probe.snapshot()['requested_policy_and_cleanup_observed'])

    def test_revert_failure_is_explicit_and_does_not_replace_original_audio_exception(self):
        class BadRevert(FakeAPI):
            def unregister(self, handle):
                raise OSError(6, 'native cleanup failed')
        policy = MMCSSAudio(True, api_factory=BadRevert)
        with self.assertRaisesRegex(ValueError, 'original audio error'):
            with policy:
                raise ValueError('original audio error')
        self.assertFalse(policy.snapshot()['reverted'])
        self.assertEqual(policy.snapshot()['revert_error_code'], 6)
        with self.assertRaises(MMCSSRegistrationError):
            with MMCSSAudio(True, api_factory=BadRevert):
                pass

    def test_native_binding_preserves_handle_width_and_initial_zero_task_index(self):
        handle = 0x1234567887654321
        class Function:
            def __init__(self, call):
                self.call = call
            def __call__(self, *args):
                return self.call(*args)
        seen = []
        def register(name, pointer):
            seen.append((name, pointer._obj.value))
            pointer._obj.value = 12
            return handle
        library = SimpleNamespace(AvSetMmThreadCharacteristicsW=Function(register),
                                  AvRevertMmThreadCharacteristics=Function(lambda value: seen.append(value) or 1))
        with patch.object(module.os, 'name', 'nt'), patch.object(module.ctypes, 'WinDLL', return_value=library, create=True) as load, \
                patch.object(module.ctypes, 'set_last_error', create=True):
            api = module._WindowsMMCSS()
            self.assertEqual(api.register_audio(), (handle, 12))
            api.unregister(handle)
        load.assert_called_once_with('avrt.dll', use_last_error=True, winmode=0x800)
        self.assertIs(library.AvSetMmThreadCharacteristicsW.restype, ctypes.c_void_p)
        self.assertEqual(ctypes.sizeof(library.AvSetMmThreadCharacteristicsW.argtypes[1]._type_), 4)
        self.assertEqual(seen, [('Audio', 0), handle])

    def test_native_padding_semantics_distinguish_capture_packet_from_render_capacity(self):
        native = FakeNative()
        capture = native_parameters(native, 'capture', 48000, 960)
        render = native_parameters(native, 'render', 48000, 960)
        self.assertEqual(capture['actual_buffer_capacity_ms'], 40)
        self.assertEqual(capture['padding_semantics'], 'next_capture_packet_frames')
        self.assertIsNone(capture['capture_backlog_frames'])
        self.assertIsNone(capture['capture_headroom_frames'])
        self.assertIsNone(capture['writable_render_frames_at_snapshot'])
        self.assertEqual(render['writable_render_frames_at_snapshot'], 1680)
        self.assertTrue(render['snapshot_is_not_latency_or_minimum_runtime_headroom'])

    def test_two_parallel_native_owners_preserve_samples_and_complete_their_own_lifetimes(self):
        probe, barrier, apis, errors = WasapiThreadProbe(True), threading.Barrier(2), [], []
        def factory_api():
            api = FakeAPI(); apis.append(api); return api
        probe.api_factory = factory_api
        def worker(kind):
            native = FakeNative()
            try:
                with probe.stream(lambda: native, kind=kind, rate=48000, requested_frames=960) as device:
                    barrier.wait(2)
                    if kind == 'capture':
                        self.assertIs(device.record(960), native.signal)
                    else:
                        self.assertEqual(device.play(native.signal), 'original-return-value')
                self.assertEqual(native.events[0][1], native.events[-1][1])
            except BaseException as error:
                errors.append(error)
        threads = [threading.Thread(target=worker, args=(kind,), name='synthetic.' + kind)
                   for kind in ('capture', 'render')]
        for thread in threads: thread.start()
        for thread in threads: thread.join(3)
        self.assertFalse(errors, errors)
        result = probe.snapshot()
        self.assertTrue(result['requested_policy_and_cleanup_observed'])
        self.assertEqual(len({row['native_tid'] for row in result['contexts']}), 2)
        for row in result['contexts']:
            self.assertEqual(row['native_tid'], row['finished_native_tid'])
            self.assertEqual(row['call_timing']['calls'], 1)
            self.assertGreaterEqual(row['call_timing']['max_call_duration_ns'], 0)
            self.assertTrue(row['device_closed'])
        for api in apis: self.assertEqual(api.calls[0][1], api.calls[1][1])

    def test_probe_bound_refuses_new_native_open_and_marks_incomplete_evidence(self):
        probe, count = WasapiThreadProbe(False, max_contexts=1), []
        def create():
            count.append(1)
            return FakeNative()
        with probe.stream(create, kind='render', rate=48000, requested_frames=960):
            self.assertFalse(probe.snapshot()['requested_policy_and_cleanup_observed'])
        with self.assertRaises(RuntimeError):
            with probe.stream(create, kind='render', rate=48000, requested_frames=960):
                pass
        self.assertEqual(count, [1])
        self.assertEqual(probe.snapshot()['contexts_refused_at_bound'], 1)
        self.assertFalse(probe.snapshot()['requested_policy_and_cleanup_observed'])

    def test_soundcard_adapter_defers_native_creation_to_owner_and_preserves_native_rate_block(self):
        events, failures = [], []
        probe = WasapiThreadProbe(True, api_factory=FakeAPI)
        native = FakeNative()
        class Speaker:
            id, channels = 'exact-sink', 2
            def player(self, **kwargs):
                events.append((threading.get_native_id(), kwargs))
                return native
        fake_card = SimpleNamespace(all_speakers=lambda: [Speaker()])
        with patch('labs.voice_translation.endpoint.os.name', 'nt'), \
                patch.object(SoundcardBackend, '_soundcard', return_value=fake_card):
            backend = SoundcardBackend(audio_thread_probe=probe)
            context = backend.player('exact-sink', 22050)
            self.assertEqual(events, [])
            def own():
                try:
                    with context as player:
                        player.play(native.signal)
                except BaseException as error:
                    failures.append(error)
            thread = threading.Thread(target=own)
            thread.start(); thread.join(1)
        self.assertFalse(failures, failures)
        self.assertNotEqual(events[0][0], threading.get_native_id())
        self.assertEqual(events[0][1], {'samplerate': 22050, 'channels': [0, 1], 'blocksize': 441})
        self.assertEqual(probe.snapshot()['contexts'][0]['native_parameters']['sample_rate'], 22050)


if __name__ == '__main__':
    unittest.main()
