"""Synthetic Original continuity and control fences through the real Endpoint.

No device or remote model is opened.  A bounded fake player holds its first
call so queued PCM and callbacks overlap disconnect/reconnect deterministically.
Byte equality proves this application route only, not WASAPI/DAC continuity.
"""
from contextlib import contextmanager
import threading
import unittest

import numpy as np

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.endpoint import Endpoint, EndpointConfig
from labs.voice_translation.protocol import AudioPacket
from labs.voice_translation.session import DirectionSession


CAPABILITIES = {'voice_identity': {
    'version': 1, 'enabled': True, 'languages': ['en'], 'identity_required': True,
    'attribution': 'operator_configured_single_speaker',
    'speakers': [{'id': 'participant', 'directions': ['incoming', 'outgoing']}],
}}


def block(marker):
    position = np.arange(960, dtype=np.int16)
    # Distinct channels and a 12 kHz component detect unintended processing,
    # packet loss, replay, reordering and gain changes at the PCM48 boundary.
    left = marker + position % 17 - 8
    right = -marker + np.tile(np.array([0, 20, 0, -20], dtype=np.int16), 240)
    return np.column_stack((left, right)).astype('<i2')


class ControlledDevices:
    def __init__(self):
        self.started, self.release, self.closed = (threading.Event() for _ in range(3))
        self.condition = threading.Condition()
        self.blocks, self.opens, self.closes = [], [], []

    def inventory(self):
        return {'inputs': [dict(id='source-'+x, name='Synthetic source '+x,
                               channels=2, is_loopback=False) for x in ('a', 'b')],
                'outputs': [dict(id='sink-'+x, name='Synthetic sink '+x,
                                channels=2) for x in ('a', 'b')]}

    def recorder(self, *args, **kwargs):
        raise AssertionError('no audio capture device is used by these tests')

    @contextmanager
    def player(self, sink_id, rate):
        owner = threading.get_ident()
        self.opens.append((sink_id, rate, owner))
        devices = self

        class Player:
            def play(self, samples):
                if threading.get_ident() != owner:
                    raise AssertionError('player used on a different owner thread')
                with devices.condition:
                    devices.blocks.append(np.rint(samples*32768).astype('<i2').copy())
                    first = len(devices.blocks) == 1
                    devices.condition.notify_all()
                if first:
                    devices.started.set()
                    if not devices.release.wait(2):
                        raise TimeoutError('bounded synthetic player gate expired')
        try:
            yield Player()
        finally:
            self.closes.append((sink_id, rate, threading.get_ident()))
            self.closed.set()

    def wait_blocks(self, count):
        with self.condition:
            return self.condition.wait_for(lambda: len(self.blocks) >= count, timeout=1)


class OriginalSessionContinuityTests(unittest.TestCase):
    def test_popped_and_queued_original_authority_survives_transport_but_not_mute(self):
        session = DirectionSession('outgoing', clock=lambda: 100.1)
        session.set_mode('Original')
        epoch = session.epoch
        frames = [PCMFrame(block(1000+i*1000).tobytes(), 48000, 2, i, 100+i*.02, i*960)
                  for i in range(2)]
        session.submit(frames[0], epoch=epoch)
        popped = session.pop_playback()
        session.submit(frames[1], epoch=epoch)
        self.assertEqual(session.disconnect(), epoch)
        self.assertFalse(session.connected)
        self.assertTrue(session.permit_playback(popped))
        self.assertEqual(session.reconnect(), epoch)
        self.assertTrue(session.connected)
        self.assertEqual(session.pop_playback().frame.pcm, frames[1].pcm)
        session.submit(frames[1], epoch=epoch)
        self.assertIsNone(session.pop_playback())  # No sequence replay after reconnect.
        self.assertEqual(session.snapshot()['duplicate_inputs'], 1)
        session.mute()
        self.assertGreater(session.epoch, epoch)
        self.assertFalse(session.permit_playback(popped))
        session.close()

    def test_disconnected_original_queue_stays_bounded_without_resetting_it(self):
        session = DirectionSession('outgoing', playback_capacity=2, max_playback_s=.04)
        session.set_mode('Original')
        epoch = session.epoch
        for i in range(6):
            frame = PCMFrame(block(1000+i).tobytes(), 48000, 2, i, 100+i*.02, i*960)
            session.route_capture(frame, epoch=epoch)
            session.disconnect()
            session.reconnect()
        self.assertEqual(session.epoch, epoch)
        self.assertEqual(session.snapshot()['playback_chunks'], 2)
        self.assertEqual(session.snapshot()['playback_drops'], 4)
        self.assertEqual(session.pop_playback().frame.sequence, 0)
        self.assertEqual(session.pop_playback().frame.sequence, 1)
        session.close()

    def test_muted_translated_and_mixed_retain_transport_invalidation(self):
        for mode in ('Muted', 'Translated', 'Mixed'):
            with self.subTest(mode=mode):
                session = DirectionSession('incoming', clock=lambda: 100.1)
                session.reconnect()
                session.set_mode(mode)
                epoch = session.epoch
                request = session.submit(PCMFrame(block(1000).tobytes(), 48000, 2, 0, 100.))
                session.disconnect()
                self.assertGreater(session.epoch, epoch)
                disconnected = session.epoch
                session.reconnect()
                self.assertGreater(session.epoch, disconnected)
                self.assertEqual(session.mode, mode)
                self.assertIsNone(session.pop_playback())
                if request is not None:
                    self.assertFalse(session.accept_output(request,
                        PCMFrame(bytes(480*2), 24000, 1, 0, 100.)))
                session.close()


class OriginalEndpointContinuityTests(unittest.TestCase):
    def setUp(self):
        config = EndpointConfig.from_dict({'url': 'ws://127.0.0.1:8766/v2/stream', 'routes': [
            dict(direction='incoming', source_id='source-a', sink_id='sink-a', mode='Translated'),
            dict(direction='outgoing', source_id='source-b', sink_id='sink-b', mode='Original')]})
        self.devices = ControlledDevices()
        self.endpoint = Endpoint(config, backend=self.devices, clock=lambda: 100.9)
        self.endpoint.network_ready()
        self.route = self.endpoint.routes['outgoing']
        self.other = self.endpoint.routes['incoming']
        self.player = None

    def tearDown(self):
        self.devices.release.set()
        self.endpoint.stop()
        self.endpoint.join(2)
        self.assertTrue(all(not thread.is_alive() for thread in self.endpoint.threads))
        self.assertFalse(any(event['event'] == 'playback_failed'
                             for event in self.endpoint.snapshot()['events']))

    def capture(self, marker, *, epoch=None, captured_at=100.):
        samples = block(marker).astype(np.float32)/32768
        return self.endpoint.captured('outgoing', samples, captured_at,
                                     self.route.session.epoch if epoch is None else epoch)

    def start_blocked_player(self):
        self.capture(1000)
        self.player = threading.Thread(target=self.endpoint._play, args=('outgoing',), daemon=True)
        self.endpoint.threads.append(self.player)
        self.player.start()
        self.assertTrue(self.devices.started.wait(1))

    def test_five_pcm_blocks_survive_loss_ready_with_same_clock_player_and_other_fence(self):
        self.endpoint.captured('incoming', np.zeros((960, 2), dtype=np.float32), 100., self.other.session.epoch)
        old_wire = self.endpoint.outbound.get_nowait()
        self.endpoint.receive_control(dict(type='segment', direction='incoming', epoch=old_wire.epoch,
            source_start_frame=0, source_frames=960, source_rate=48000, source_channels=2,
            capture_monotonic=100., speech_onset_monotonic=100.))
        old_request = self.other.requests[0]
        output = AudioPacket('incoming', old_wire.epoch, PCMFrame(bytes(480*2), 24000, 1, 0, 100.), True, 960)
        self.assertTrue(self.endpoint.receive_audio(output))
        old_playback = self.other.session.pop_playback()
        self.start_blocked_player()
        epoch, anchor, flush = self.route.session.epoch, self.route.capture_anchor, self.route.flush_generation
        self.capture(2000)
        self.assertEqual(self.route.session.snapshot()['playback_chunks'], 1)

        self.endpoint.network_lost('synthetic injected outage')
        self.assertFalse(self.route.session.connected)
        self.assertEqual(self.route.session.epoch, epoch)
        self.assertEqual(self.route.capture_sequence, 2)
        self.assertEqual(self.route.source_position, 1920)
        self.assertEqual(self.route.session.snapshot()['playback_chunks'], 1)
        self.assertGreater(self.other.session.epoch, old_wire.epoch)
        self.assertFalse(self.other.session.permit_playback(old_playback))
        self.assertFalse(self.other.session.accept_output(old_request, output.frame))
        # A capture callback that started before the outage is still original
        # audio, with its same local epoch and monotonically advancing position.
        self.capture(3000, epoch=epoch, captured_at=123.)
        self.assertEqual(self.route.session.snapshot()['playback_chunks'], 2)

        self.endpoint.network_ready()
        self.assertTrue(self.route.session.connected)
        self.assertEqual(self.route.session.epoch, epoch)
        self.assertEqual(self.route.capture_anchor, anchor)
        self.assertEqual(self.route.flush_generation, flush)
        self.assertEqual(self.route.source_position, 2880)
        self.assertFalse(self.endpoint.receive_audio(output))
        self.assertFalse(self.endpoint.captured('incoming', np.zeros((960, 2), dtype=np.float32),
                                               100.1, old_wire.epoch))
        self.assertEqual(self.other.history.total_frames, 0)
        self.capture(4000)
        self.devices.release.set()
        self.assertTrue(self.devices.wait_blocks(4))
        self.capture(5000)
        self.assertTrue(self.devices.wait_blocks(5))
        expected = b''.join(block(marker).tobytes() for marker in (1000, 2000, 3000, 4000, 5000))
        self.assertEqual(b''.join(value.tobytes() for value in self.devices.blocks), expected)
        self.assertEqual((self.route.capture_sequence, self.route.source_position), (5, 4800))
        self.assertEqual(self.route.capture_anchor, 100.)
        self.assertEqual([(sink, rate) for sink, rate, _ in self.devices.opens], [('sink-b', 48000)])
        self.assertEqual(self.devices.closes, [])
        self.assertTrue(self.endpoint.outbound.empty())

    def test_explicit_mute_still_revokes_queued_and_late_capture_after_preserved_epoch(self):
        self.start_blocked_player()
        epoch = self.route.session.epoch
        self.capture(2000)
        self.endpoint.network_lost('synthetic outage')
        self.endpoint.network_ready()
        self.assertEqual(self.route.session.epoch, epoch)
        self.endpoint.set_mode('outgoing', 'Muted')
        self.assertGreater(self.route.session.epoch, epoch)
        self.assertEqual(self.route.source_position, 0)
        self.assertFalse(self.capture(3000, epoch=epoch))
        self.devices.release.set()
        self.assertTrue(self.devices.closed.wait(1))
        self.assertEqual(len(self.devices.blocks), 1)  # Already submitted; no DAC rollback claim.
        self.assertIsNone(self.route.session.pop_playback())
        self.endpoint.set_mode('outgoing', 'Original')
        self.capture(4000)
        self.assertTrue(self.devices.wait_blocks(2))
        self.assertEqual(self.devices.blocks[-1].tobytes(), block(4000).tobytes())
        self.assertEqual(len(self.devices.opens), 2)

    def test_original_to_translated_offline_requires_fresh_epoch_and_explicit_voice_grant(self):
        self.endpoint.network_ready(capabilities=CAPABILITIES)
        self.capture(1000)
        old_epoch = self.route.session.epoch
        self.endpoint.network_lost('synthetic outage')
        self.assertEqual(self.route.session.epoch, old_epoch)
        self.endpoint.set_mode('outgoing', 'Translated')
        self.assertGreater(self.route.session.epoch, old_epoch)
        self.assertEqual(self.route.source_position, 0)
        self.assertIsNone(self.route.session.pop_playback())
        self.assertFalse(self.capture(2000, epoch=old_epoch))
        with self.assertRaises(RuntimeError):
            self.endpoint.grant_voice('outgoing', 'participant', single_speaker_confirmed=True)
        self.endpoint.network_ready(capabilities=CAPABILITIES)
        self.assertIsNone(self.route.voice_binding)
        self.assertIsNone(self.route.voice_pending)
        self.assertEqual(self.route.voice_status['state'], 'awaiting_consent')
        before_grant = self.route.session.epoch
        self.capture(3000)
        self.endpoint.grant_voice('outgoing', 'participant', single_speaker_confirmed=True)
        self.assertGreater(self.route.session.epoch, before_grant)
        self.assertEqual((self.route.capture_sequence, self.route.source_position), (0, 0))
        self.assertEqual(self.route.history.total_frames, 0)
        self.assertEqual(self.route.voice_pending['source_start_frame'], 0)
        self.assertFalse(self.capture(4000, epoch=before_grant))

    def test_revoke_remains_durable_after_explicit_original_selection_and_reconnect(self):
        self.endpoint.network_ready(capabilities=CAPABILITIES)
        self.capture(1000)
        self.endpoint.grant_voice('outgoing', 'participant', single_speaker_confirmed=True)
        granted_epoch = self.route.session.epoch
        self.endpoint.receive_control(dict(type='voice_status', direction='outgoing', epoch=granted_epoch,
            speaker_id='participant', state='ready', buffered_seconds=6., voiced_seconds=3.1))
        self.endpoint.revoke_voice('outgoing')
        self.assertEqual(self.route.session.mode, 'Muted')
        self.assertTrue(self.route.permission_revoked)
        self.assertIsNone(self.route.voice_binding)
        self.endpoint.set_mode('outgoing', 'Original')
        epoch = self.route.session.epoch
        self.capture(2000)
        self.endpoint.network_lost('synthetic outage')
        self.endpoint.network_ready(capabilities=CAPABILITIES)
        self.assertEqual(self.route.session.epoch, epoch)
        self.assertEqual(self.route.session.mode, 'Original')
        self.assertEqual(self.route.source_position, 960)
        self.assertTrue(self.route.permission_revoked)
        self.assertIsNone(self.route.voice_pending)
        self.assertEqual(len(self.endpoint.pending_voice_revocations()), 1)
        with self.assertRaises(RuntimeError):
            self.endpoint.grant_voice('outgoing', 'participant', single_speaker_confirmed=True)
        self.endpoint.receive_control(dict(type='voice_status', direction='outgoing', epoch=granted_epoch,
            speaker_id='participant', state='revoked'))
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.assertTrue(self.route.permission_revoked)

    def test_stop_still_closes_original_and_rejects_all_late_callbacks(self):
        self.start_blocked_player()
        epoch = self.route.session.epoch
        self.capture(2000)
        self.endpoint.network_lost('synthetic outage')
        self.endpoint.network_ready()
        self.endpoint.stop()
        self.assertTrue(self.route.session.closed)
        self.assertEqual(self.route.session.mode, 'Muted')
        self.assertGreater(self.route.session.epoch, epoch)
        self.assertFalse(self.capture(3000, epoch=epoch))
        self.assertIsNone(self.route.session.pop_playback())
        self.devices.release.set()
        self.endpoint.join(1)
        self.assertFalse(self.player.is_alive())
        self.assertEqual(len(self.devices.blocks), 1)
        self.assertEqual(len(self.devices.opens), len(self.devices.closes))
        with self.assertRaises(RuntimeError):
            self.route.session.reconnect()


if __name__ == '__main__':
    unittest.main()
