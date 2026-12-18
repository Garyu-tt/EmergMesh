"""Pure device-contract tests; requested capacity is not native audio evidence."""
from contextlib import contextmanager
import os
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from labs.voice_translation.audio import PCMFrame, SAMPLE_RATES, encode_pcm
from labs.voice_translation.endpoint import Endpoint, EndpointConfig, SoundcardBackend
from labs.voice_translation.protocol import AudioPacket


def config(*, native_buffer_ms=None, mode='Original'):
    value = dict(url='ws://127.0.0.1:8766/v2/stream', token_env='SYNTHETIC_BUFFER_TEST_TOKEN',
                 routes=[dict(direction='incoming', source_id='source', sink_id='sink',
                              source_lang='ru', target_lang='en', mode=mode)])
    if native_buffer_ms is not None:
        value['native_buffer_ms'] = native_buffer_ms
    return EndpointConfig.from_dict(value)


class Device:
    def __init__(self, owner, identifier, *, loopback=False, channels=2):
        self.owner, self.id = owner, identifier
        self.name, self.channels, self.isloopback = identifier, channels, loopback

    @contextmanager
    def stream(self, kind, options):
        thread = threading.get_ident()
        record = dict(kind=kind, id=self.id, owner=thread, **options)
        self.owner.opened.append(record)
        outer = self.owner

        class Stream:
            def record(self, *, numframes):
                if threading.get_ident() != thread:
                    raise AssertionError('recorder owner changed')
                outer.reads.append(numframes)
                return np.zeros((numframes, 2), dtype=np.float32)

            def play(self, samples):
                if threading.get_ident() != thread:
                    raise AssertionError('player owner changed')
                outer.played.append((options['samplerate'], np.array(samples, copy=True)))
                outer.changed.set()

        try:
            yield Stream()
        finally:
            if threading.get_ident() != thread:
                raise AssertionError('stream closed on a different owner')
            self.owner.closed.append(dict(record))

    def recorder(self, **options):
        return self.stream('capture', options)

    def player(self, **options):
        return self.stream('render', options)


class Devices:
    def __init__(self):
        self.opened, self.closed, self.reads, self.played = [], [], [], []
        self.changed = threading.Event()
        self.inputs = [Device(self, 'source', loopback=True)]
        self.outputs = [Device(self, 'sink')]

    def all_microphones(self, *, include_loopback):
        if include_loopback is not True:
            raise AssertionError('explicit loopback inventory required')
        return self.inputs

    def all_speakers(self):
        return self.outputs


class Probe:
    def __init__(self):
        self.calls = []

    def stream(self, factory, **metadata):
        self.calls.append(metadata)
        return factory()


def backend(devices, *, milliseconds=20, probe=None):
    # No Windows module or native API is imported: only the adapter guard is
    # bypassed while constructing a synthetic, in-memory SoundCard facade.
    with patch('labs.voice_translation.endpoint.os.name', 'nt'):
        result = SoundcardBackend(native_buffer_ms=milliseconds, audio_thread_probe=probe)
    result._soundcard = lambda: devices
    return result


class NativeBufferTests(unittest.TestCase):
    def test_existing_default_remains_twenty_ms_at_every_declared_rate(self):
        self.assertEqual(config().native_buffer_ms, 20)
        devices = Devices()
        audio = backend(devices)
        with audio.recorder('source') as source:
            source.record(numframes=960)
        for rate in sorted(SAMPLE_RATES):
            with audio.player('sink', rate) as player:
                player.play(np.zeros((rate // 50, 2), dtype=np.float32))
        self.assertEqual(devices.reads, [960])
        self.assertEqual(devices.opened[0]['blocksize'], 960)
        self.assertEqual([x['blocksize'] for x in devices.opened[1:]],
                         [rate // 50 for rate in sorted(SAMPLE_RATES)])
        self.assertEqual(devices.opened, devices.closed)

    def test_capacity_scales_by_native_rate_without_larger_read_or_play_chunks(self):
        devices, probe = Devices(), Probe()
        audio = backend(devices, milliseconds=160, probe=probe)
        with audio.recorder('source') as source:
            block = source.record(numframes=960)
        with audio.player('sink', 48000) as player:
            for _ in range(5):
                player.play(block)
        with audio.player('sink', 24000) as player:
            player.play(np.full((480, 2), .125, dtype=np.float32))
        with audio.player('sink', 22050) as player:
            player.play(np.zeros((441, 2), dtype=np.float32))
        self.assertEqual([x['blocksize'] for x in devices.opened], [7680, 7680, 3840, 3528])
        self.assertEqual([x['requested_frames'] for x in probe.calls], [7680, 7680, 3840, 3528])
        self.assertEqual([x['rate'] for x in probe.calls], [48000, 48000, 24000, 22050])
        self.assertEqual(devices.reads, [960])
        self.assertEqual([len(x[1]) for x in devices.played], [960] * 5 + [480, 441])
        np.testing.assert_array_equal(devices.played[-2][1], np.full((480, 2), .125, dtype=np.float32))
        self.assertEqual(devices.opened, devices.closed)

    def test_integer_duration_rounds_up_capacity_at_fractional_frame_boundary(self):
        audio = backend(Devices(), milliseconds=21)
        self.assertEqual(audio._native_buffer_frames(22050), 464)
        self.assertGreaterEqual(464 / 22050, .021)
        self.assertLess((464 - 1) / 22050, .021)

    def test_invalid_capacity_config_and_adapter_are_rejected(self):
        for value in (True, False, 0, 19, 161, 160.0, '160', None, float('nan')):
            with self.subTest(value=value):
                raw = dict(url='ws://127.0.0.1:8766/v2/stream', routes=[
                    dict(direction='incoming', source_id='source', sink_id='sink')],
                    native_buffer_ms=value)
                with self.assertRaises(ValueError):
                    EndpointConfig.from_dict(raw)
                with self.assertRaises(ValueError):
                    backend(Devices(), milliseconds=value)
        for value in (20, 21, 100, 160):
            self.assertEqual(config(native_buffer_ms=value).native_buffer_ms, value)

    def test_rate_and_exact_stereo_device_guards_remain_strict(self):
        devices = Devices()
        audio = backend(devices, milliseconds=160)
        for rate in (True, 0, 44101, 24000.0, '24000'):
            with self.subTest(rate=rate), self.assertRaises(ValueError):
                audio.player('sink', rate)
        with self.assertRaises(ValueError):
            audio.recorder('sour')
        devices.inputs.append(Device(devices, 'source', loopback=True))
        with self.assertRaises(ValueError):
            audio.recorder('source')
        devices.outputs[0].channels = 1
        with self.assertRaises(ValueError):
            audio.player('sink', 24000)
        self.assertEqual(devices.opened, [])

    def test_config_reaches_default_backend_without_replacing_injected_backend(self):
        devices = Devices()
        audio = backend(devices, milliseconds=160)
        with patch('labs.voice_translation.endpoint.SoundcardBackend', return_value=audio) as factory:
            endpoint = Endpoint(config(native_buffer_ms=160))
            factory.assert_called_once_with(native_buffer_ms=160)
            endpoint.stop()
            endpoint.join()
        with patch('labs.voice_translation.endpoint.SoundcardBackend') as factory:
            endpoint = Endpoint(config(native_buffer_ms=160), backend=audio)
            factory.assert_not_called()
            self.assertIs(endpoint.backend, audio)
            endpoint.stop()
            endpoint.join()

    def test_real_endpoint_keeps_pcm_and_native_tts_rate_then_closes_on_mute(self):
        devices = Devices()
        audio = backend(devices, milliseconds=160)
        endpoint = Endpoint(config(native_buffer_ms=160), backend=audio, clock=lambda: 100.1)
        owner = threading.Thread(target=endpoint._play, args=('incoming',), daemon=True)
        endpoint.threads.append(owner)
        source = np.column_stack((np.sin(np.arange(960) / 12) * .1,
                                  np.cos(np.arange(960) / 7) * .1))
        try:
            owner.start()
            route = endpoint.routes['incoming']
            endpoint.captured('incoming', source, 100., route.session.epoch)
            self.assertTrue(devices.changed.wait(1), 'Original was not submitted')
            np.testing.assert_array_equal(devices.played[0][1],
                PCMFrame(encode_pcm(source), 48000, 2, 0, 100.).samples())
            devices.changed.clear()
            endpoint.set_mode('incoming', 'Translated')
            endpoint.network_ready()
            epoch = route.session.epoch
            endpoint.captured('incoming', source, 100., epoch)
            endpoint.receive_control(dict(type='segment', direction='incoming', epoch=epoch,
                source_start_frame=0, source_frames=960, source_rate=48000, source_channels=2,
                capture_monotonic=100., speech_onset_monotonic=100.))
            native = PCMFrame(bytes(480 * 2), 24000, 1, 0, 100., 0, 100.)
            self.assertTrue(endpoint.receive_audio(AudioPacket('incoming', epoch, native, True, 960)))
            self.assertTrue(devices.changed.wait(1), 'native 24k TTS was not submitted')
            endpoint.set_mode('incoming', 'Muted')
        finally:
            endpoint.stop()
            endpoint.join(1)
        self.assertFalse(owner.is_alive())
        self.assertEqual([(x['samplerate'], x['blocksize']) for x in devices.opened],
                         [(48000, 7680), (24000, 3840)])
        self.assertEqual([(rate, samples.shape) for rate, samples in devices.played],
                         [(48000, (960, 2)), (24000, (480, 2))])
        self.assertEqual(devices.opened, devices.closed)
        self.assertTrue(all(x['owner'] == owner.ident for x in devices.opened))
        self.assertFalse(endpoint.snapshot()['actual_dac_observed'])

    def test_both_acceptance_entrypoints_apply_config_before_opening_any_device(self):
        from labs.voice_translation import endpoint_acceptance as fleurs
        from labs.voice_translation import endpoint_voice_acceptance as voice

        class BoundaryReached(Exception):
            pass

        selected = config(native_buffer_ms=160)
        with tempfile.TemporaryDirectory() as output:
            args = SimpleNamespace(output=output, config='unused-private-config', mode='Original',
                timeout_s=60, clip_seconds=6., mute_direction=None, original_direction=None,
                recovery_wait_s=0, disconnect_wait_s=None, mute_after_output_s=None,
                post_roll_s=8., mmcss_audio=False, test_id='synthetic-current-task',
                case='live', control=None, early_original_s=1.)
            probe = object()
            with patch.object(fleurs, 'prepare_plan', return_value=(selected,
                    {'incoming': SimpleNamespace(duration_s=6.)}, None)), \
                 patch.object(fleurs, 'WasapiThreadProbe', return_value=probe), \
                 patch.object(fleurs, 'SoundcardBackend', side_effect=BoundaryReached) as factory:
                with self.assertRaises(BoundaryReached):
                    fleurs.run_worker(args)
                factory.assert_called_once_with(audio_thread_probe=probe, native_buffer_ms=160)
            token_file = SimpleNamespace(read_text=lambda **kwargs: 'synthetic-only-bearer-' + '0' * 40)
            plan = SimpleNamespace(endpoint=selected, clip=SimpleNamespace(duration_s=19.88),
                                   token_file=token_file)
            with patch.dict(os.environ), patch.object(voice, 'prepare_voice_plan', return_value=plan), \
                 patch.object(voice, 'WasapiThreadProbe', return_value=probe), \
                 patch.object(voice, 'SoundcardBackend', side_effect=BoundaryReached) as factory:
                with self.assertRaises(BoundaryReached):
                    voice.run_worker(args)
                factory.assert_called_once_with(audio_thread_probe=probe, native_buffer_ms=160)


if __name__ == '__main__':
    unittest.main()
