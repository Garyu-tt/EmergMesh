import threading
import unittest

import numpy as np

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.session import DirectionSession


def frame(seq=0, *, capture=100.0, duration=0.02, rate=48000):
    t = np.arange(round(rate * duration)) / rate
    return PCMFrame(encode_pcm(0.2 * np.sin(2 * np.pi * 12000 * t)),
                    rate, 1, seq, capture, seq * round(rate * duration))


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.now = [100.1]

    def session(self, direction="incoming", **kwargs):
        return DirectionSession(direction, clock=lambda: self.now[0], **kwargs)

    def translated(self, **kwargs):
        session = self.session(**kwargs)
        session.reconnect()
        session.set_mode("Translated")
        return session

    def test_cancel_rejects_foreign_ticket_and_revokes_only_current_stream(self):
        session = self.translated()
        foreign = self.translated()
        first = session.submit(frame())
        other = session.submit(frame(1))
        alien = foreign.submit(frame())
        self.assertTrue(session.accept_output(first, frame()))
        detached = session.pop_playback()
        self.assertTrue(session.accept_output(first, frame(1)))
        self.assertTrue(session.accept_output(other, frame()))
        self.assertFalse(session.cancel(alien))
        self.assertTrue(session.permit_playback(detached))
        self.assertTrue(session.cancel(first))
        self.assertFalse(session.cancel(first))
        self.assertFalse(session.permit_playback(detached))
        self.assertFalse(session.accept_output(first, frame(2)))
        session.finish(other)
        remaining = session.pop_playback()
        self.assertEqual(remaining.request_id, other.request_id)
        self.assertTrue(session.permit_playback(remaining))
        self.assertIsNone(session.pop_playback())

    def test_unrepresentable_session_limits_are_validation_errors(self):
        for name in ("max_age_s", "max_output_s", "max_playback_s"):
            for value in (10**400, -(10**400), float("nan"), float("inf")):
                with self.subTest(name=name, value=value):
                    with self.assertRaises(ValueError):
                        self.session(**{name: value})

    def test_invalid_playback_timestamp_does_not_consume_ack(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame(), final=True))
        playback = session.pop_playback()
        self.now[0] = 100.5
        for value in (10**400, -(10**400), True, float("nan"), float("inf")):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    session.acknowledge_playback(playback, played_monotonic=value,
                                                 evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
        result = session.acknowledge_playback(playback, played_monotonic=100.4,
                                             evidence="synthetic")
        self.assertAlmostEqual(result["onset_to_playback_ms"], 400)
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)

    def test_original_is_bit_exact_48khz_without_connection(self):
        session = self.session()
        session.set_mode("Original")
        source = frame()
        self.assertIsNone(session.submit(source))
        playback = session.pop_playback()
        self.assertIs(playback.frame, source)
        self.assertEqual(playback.frame.pcm, source.pcm)
        self.assertEqual(playback.frame.sample_rate, 48000)
        self.assertFalse(playback.translated)
        self.assertEqual(playback.gain, 1)
        self.assertTrue(session.permit_playback(playback))

    def test_mute_does_not_wait_for_blocked_model(self):
        session = self.translated()
        request = session.submit(frame())
        blocked, release, result = threading.Event(), threading.Event(), []
        def inference():
            blocked.set()
            release.wait(5)
            result.append(session.accept_output(request, frame()))
        worker = threading.Thread(target=inference)
        worker.start()
        self.assertTrue(blocked.wait(1))
        session.mute()
        self.assertTrue(worker.is_alive())
        self.assertEqual(session.snapshot()["pending_requests"], 0)
        release.set()
        worker.join(1)
        self.assertFalse(worker.is_alive())
        self.assertEqual(result, [False])
        self.assertIsNone(session.pop_playback())

    def test_control_revokes_even_already_popped_chunk(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame(), final=True))
        playback = session.pop_playback()
        self.assertTrue(session.permit_playback(playback))
        session.set_mode("Original")
        self.assertFalse(session.permit_playback(playback))
        self.assertIsNone(session.pop_playback())

    def test_late_capture_cannot_be_relabelled_after_reconnect(self):
        session = self.translated()
        capture_epoch = session.epoch
        session.disconnect()
        session.reconnect()
        self.assertIsNone(session.submit(frame(), epoch=capture_epoch))
        self.assertEqual(session.snapshot()["stale_inputs"], 1)
        self.assertIsNotNone(session.submit(frame(), epoch=session.epoch))

    def test_reconnect_no_replay_and_user_mute_stays_muted(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        session.disconnect()
        session.reconnect()
        self.assertFalse(session.accept_output(request, frame(1)))
        self.assertIsNone(session.pop_playback())
        session.mute()
        session.disconnect()
        session.reconnect()
        self.assertEqual(session.mode, "Muted")
        self.assertIsNone(session.submit(frame()))

    def test_network_failure_does_not_expose_original(self):
        session = self.translated()
        session.disconnect()
        self.assertIsNone(session.submit(frame()))
        self.assertIsNone(session.pop_playback())
        session.set_mode("Original")
        session.submit(frame())
        self.assertIsNotNone(session.pop_playback())

    def test_direction_handles_are_not_interchangeable(self):
        incoming, outgoing = self.translated(), self.translated(direction="outgoing")
        a, b = incoming.submit(frame()), outgoing.submit(frame())
        self.assertFalse(incoming.accept_output(b, frame()))
        self.assertFalse(outgoing.accept_output(a, frame()))
        incoming.mute()
        self.assertTrue(outgoing.accept_output(b, frame(), final=True))
        self.assertTrue(outgoing.pop_playback().translated)

    def test_inference_and_playback_bounds(self):
        session = self.translated(capacity=1, playback_capacity=1)
        request = session.submit(frame())
        self.assertIsNone(session.submit(frame(1)))
        self.assertTrue(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame(1)))
        self.assertEqual(session.snapshot()["pending_requests"], 0)
        self.assertIsNone(session.pop_playback())
        self.assertEqual(session.snapshot()["request_drops"], 1)
        self.assertEqual(session.snapshot()["playback_drops"], 2)

    def test_cancelled_stream_counts_queued_drops_without_touching_peer(self):
        for cause in ("gap", "overflow", "expiry"):
            with self.subTest(cause=cause):
                self.now[0] = 100.1
                session = self.translated(capacity=3, playback_capacity=3,
                                          max_output_s=5)
                old = session.submit(frame())
                self.assertTrue(session.accept_output(old, frame()))
                self.assertTrue(session.accept_output(old, frame(1)))
                # Keep the old first chunk playable until the intended
                # cancellation trigger; admission now reaps expired audio.
                self.now[0] = 102.9
                peer = session.submit(frame(1, capture=102.8))
                self.assertTrue(session.accept_output(peer, frame(), final=True))
                self.assertTrue(session.is_current(old))
                if cause == "expiry":
                    self.now[0] = 105.2
                    self.assertIsNotNone(session.submit(frame(2, capture=105.1)))
                else:
                    self.assertFalse(session.accept_output(old, frame(3 if cause == "gap" else 2)))
                self.assertFalse(session.is_current(old))
                self.assertEqual(session.snapshot()["playback_drops"],
                                 3 if cause == "overflow" else 2)
                self.assertEqual(session.pop_playback().request_id, peer.request_id)
                self.assertIsNone(session.pop_playback())

    def test_playback_duration_is_bounded_even_for_large_packets(self):
        session = self.session(playback_capacity=256, max_playback_s=0.1)
        session.set_mode("Original")
        for i in range(10):
            session.submit(frame(i))
        self.assertLessEqual(session.snapshot()["playback_seconds"], 0.100001)
        self.assertEqual(session.snapshot()["playback_chunks"], 5)
        self.assertEqual(session.snapshot()["playback_drops"], 5)

    def test_deadline_counts_capture_time_not_submission_time(self):
        session = self.translated()
        self.now[0] = 106
        self.assertIsNone(session.submit(frame(capture=100)))
        self.assertEqual(session.snapshot()["request_drops"], 1)
        self.now[0] = 100.1
        request = session.submit(frame(1))
        self.now[0] = 103.01
        self.assertFalse(session.accept_output(request, frame()))

    def test_expired_unstarted_requests_release_capacity_without_server_end(self):
        session = self.translated(capacity=2)
        old = [session.submit(frame(i)) for i in range(2)]
        self.assertTrue(all(old))
        self.now[0] = 103.01
        fresh = session.submit(frame(2, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertEqual(session.snapshot()["pending_requests"], 1)
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 2)
        for request in old:
            self.assertFalse(session.is_current(request))
            self.assertFalse(session.accept_output(request, frame()))
            session.finish(request)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_reaping_retains_recent_unstarted_ticket(self):
        session = self.translated(capacity=2)
        old = session.submit(frame())
        self.now[0] = 102.9
        recent = session.submit(frame(1, capture=102.8))
        self.assertIsNotNone(recent)
        self.now[0] = 103.01
        fresh = session.submit(frame(2, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertTrue(session.is_current(recent))
        self.assertEqual(session.snapshot()["pending_requests"], 2)
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertFalse(session.accept_output(old, frame()))
        session.finish(old)
        self.assertTrue(session.accept_output(recent, frame(), final=True))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, recent.request_id)
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())
        self.assertEqual(session.snapshot()["pending_requests"], 0)

    def test_reaping_preserves_active_stream_and_exact_deadline(self):
        session = self.translated(capacity=2)
        active = session.submit(frame())
        idle = session.submit(frame(1))
        self.now[0] = 102.0
        self.assertTrue(session.accept_output(active, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.now[0] = 103.0
        self.assertIsNone(session.submit(frame(2, capture=103.0)))
        self.assertTrue(session.is_current(idle))
        self.now[0] = 103.01
        fresh = session.submit(frame(3, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.is_current(active))
        self.assertFalse(session.is_current(idle))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertTrue(session.accept_output(active, frame(1), final=True))
        self.assertEqual(session.pop_playback().request_id, active.request_id)

    def test_reap_in_mixed_mode_preserves_original_and_epoch_fences(self):
        session = self.session(capacity=1)
        session.reconnect()
        session.set_mode("Mixed")
        old = session.submit(frame())
        self.assertIsNotNone(old)
        self.now[0] = 103.01
        self.assertIsNone(session.submit(frame(1, capture=103.0),
                                         epoch=session.epoch - 1))
        self.assertTrue(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 0)

        fresh = session.submit(frame(1, capture=103.0), epoch=session.epoch)
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertFalse(session.accept_output(old, frame(), final=True))
        session.finish(old)
        self.assertTrue(session.is_current(fresh))
        self.assertEqual(session.snapshot()["pending_requests"], 1)

        for request in (old, fresh):
            original = session.pop_playback()
            self.assertIsNotNone(original)
            self.assertFalse(original.translated)
            self.assertIs(original.frame, request.frame)
            self.assertEqual(original.gain, 0.18)
        self.assertIsNone(session.pop_playback())
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        translated = session.pop_playback()
        self.assertTrue(translated.translated)
        self.assertEqual(translated.request_id, fresh.request_id)
        self.assertEqual(session.snapshot()["pending_requests"], 0)

    def test_reaping_does_not_allow_foreign_finish_with_same_request_id(self):
        incoming = self.translated(capacity=1)
        outgoing = self.translated(direction="outgoing", capacity=1)
        expired = incoming.submit(frame())
        active = outgoing.submit(frame())
        self.assertEqual(expired.request_id, active.request_id)
        self.assertEqual(expired.epoch, active.epoch)
        self.assertTrue(outgoing.accept_output(active, frame()))
        self.assertIsNotNone(outgoing.pop_playback())
        self.now[0] = 103.01
        fresh = incoming.submit(frame(1, capture=103.0))
        self.assertIsNotNone(fresh)
        outgoing.finish(expired)
        incoming.finish(active)
        self.assertTrue(outgoing.is_current(active))
        self.assertTrue(incoming.is_current(fresh))
        self.assertEqual(incoming.snapshot()["expired_unstarted_requests"], 1)
        self.assertEqual(outgoing.snapshot()["expired_unstarted_requests"], 0)
        self.assertTrue(outgoing.accept_output(active, frame(1), final=True))
        self.assertTrue(incoming.accept_output(fresh, frame(), final=True))
        self.assertEqual(outgoing.pop_playback().request_id, active.request_id)
        self.assertEqual(incoming.pop_playback().request_id, fresh.request_id)

    def test_expired_first_playback_keeps_fresh_request_and_its_audio(self):
        session = self.translated(capacity=3)
        old = session.submit(frame())
        idle = session.submit(frame(1))
        self.now[0] = 102.0
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1)))
        self.now[0] = 103.01
        fresh = session.submit(frame(2, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(idle))
        self.assertTrue(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertTrue(session.accept_output(fresh, frame()))
        playback = session.pop_playback()
        self.assertIsNotNone(playback)
        self.assertEqual(playback.request_id, fresh.request_id)
        self.assertFalse(session.is_current(old))
        self.assertTrue(session.is_current(fresh))
        self.assertEqual(session.snapshot()["pending_requests"], 1)
        self.assertFalse(session.accept_output(old, frame(2)))
        self.assertTrue(session.accept_output(fresh, frame(1), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())
        self.assertEqual(session.snapshot()["pending_requests"], 0)

    def test_stale_admission_cannot_reap_current_epoch_tickets(self):
        session = self.translated(capacity=1)
        stale_epoch = session.epoch
        session.disconnect()
        session.reconnect()
        current = session.submit(frame(), epoch=session.epoch)
        self.assertIsNotNone(current)
        self.now[0] = 103.01
        self.assertIsNone(session.submit(frame(9, capture=103.0), epoch=stale_epoch))
        self.assertTrue(session.is_current(current))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 0)
        fresh = session.submit(frame(1, capture=103.0), epoch=session.epoch)
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(current))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_duplicate_admission_does_not_reap_or_enqueue_mixed_audio(self):
        session = self.translated(capacity=1)
        session.set_mode("Mixed")
        old = session.submit(frame())
        self.assertIsNotNone(old)
        self.assertFalse(session.pop_playback().translated)
        self.now[0] = 103.01
        self.assertIsNone(session.submit(frame(capture=103.0), epoch=session.epoch))
        snapshot = session.snapshot()
        self.assertEqual(snapshot["duplicate_inputs"], 1)
        self.assertEqual(snapshot["expired_unstarted_requests"], 0)
        self.assertEqual(snapshot["pending_requests"], 1)
        self.assertEqual(snapshot["playback_chunks"], 0)
        fresh = session.submit(frame(1, capture=103.0), epoch=session.epoch)
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertEqual(session.pop_playback().frame.sequence, 1)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_reaping_distinguishes_queued_output_from_unstarted_ticket(self):
        session = self.translated(capacity=2)
        active = session.submit(frame())
        idle = session.submit(frame(1))
        self.now[0] = 102.9
        self.assertTrue(session.accept_output(active, frame()))
        self.now[0] = 103.01
        fresh = session.submit(frame(2, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.is_current(active))
        self.assertFalse(session.is_current(idle))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        # First output was accepted but missed the playback deadline. Only
        # playback validation, not admission, should retire this stream.
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.is_current(active))
        self.assertTrue(session.is_current(fresh))
        self.assertEqual(session.snapshot()["pending_requests"], 1)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_full_translated_admission_reaps_unplayed_expired_first_chunk(self):
        session = self.translated(capacity=1)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1)))
        self.now[0] = 103.0
        self.assertIsNone(session.submit(frame(1, capture=103.0)))
        self.assertTrue(session.is_current(old))
        self.assertEqual(session.snapshot()["playback_chunks"], 2)
        self.now[0] = 103.01
        fresh = session.submit(frame(2, capture=103.01))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 0)
        self.assertFalse(session.accept_output(old, frame(2)))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_full_translated_admission_preserves_already_popped_first_chunk(self):
        session = self.translated(capacity=1)
        active = session.submit(frame())
        self.assertTrue(session.accept_output(active, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.assertTrue(session.accept_output(active, frame(1)))
        self.now[0] = 103.01
        self.assertIsNone(session.submit(frame(1, capture=103.01)))
        self.assertTrue(session.is_current(active))
        self.assertEqual(session.snapshot()["playback_drops"], 0)
        self.assertEqual(session.pop_playback().request_id, active.request_id)

    def test_reaping_uses_each_onset_not_request_id_order(self):
        session = self.translated(capacity=2, max_age_s=2.0)
        recent = session.submit(frame(0, capture=100.0))
        older = session.submit(frame(1, capture=99.0))
        self.assertIsNotNone(recent)
        self.assertIsNotNone(older)
        self.now[0] = 101.01
        fresh = session.submit(frame(2, capture=101.0))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.is_current(recent))
        self.assertFalse(session.is_current(older))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertEqual(session.snapshot()["pending_requests"], 2)
        self.assertTrue(session.accept_output(recent, frame(), final=True))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, recent.request_id)
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_stalled_started_request_releases_capacity_after_output_deadline(self):
        session = self.translated(capacity=1, max_output_s=5)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.now[0] = 105.1
        self.assertIsNone(session.submit(frame(1, capture=105.0)))
        self.assertTrue(session.is_current(old))
        self.now[0] = 105.11
        fresh = session.submit(frame(2, capture=105.1))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_started_requests"], 1)
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 0)
        self.assertFalse(session.accept_output(old, frame(1)))
        session.finish(old)
        self.assertTrue(session.is_current(fresh))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))

    def test_reaping_started_request_preserves_other_queued_playback(self):
        session = self.translated(capacity=2, max_output_s=5)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.assertTrue(session.accept_output(old, frame(1)))
        self.now[0] = 104.9
        other = session.submit(frame(1, capture=104.8))
        self.assertTrue(session.accept_output(other, frame()))
        self.now[0] = 105.11
        fresh = session.submit(frame(2, capture=105.1))
        self.assertIsNotNone(fresh)
        self.assertEqual(session.snapshot()["playback_chunks"], 1)
        self.assertEqual(session.pop_playback().request_id, other.request_id)
        self.assertTrue(session.is_current(other))
        self.assertTrue(session.is_current(fresh))

    def test_late_output_reaps_expired_chunks_without_dropping_other_stream(self):
        session = self.translated(capacity=2, max_output_s=5)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.assertTrue(session.accept_output(old, frame(1)))
        self.assertTrue(session.accept_output(old, frame(2)))
        self.now[0] = 104.9
        other = session.submit(frame(1, capture=104.8))
        self.assertTrue(session.accept_output(other, frame()))
        self.now[0] = 105.11
        self.assertFalse(session.accept_output(old, frame(3)))
        self.assertFalse(session.is_current(old))
        self.assertTrue(session.is_current(other))
        self.assertEqual(session.snapshot()["playback_chunks"], 1)
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertEqual(session.snapshot()["expired_outputs"], 1)
        self.assertFalse(session.accept_output(old, frame(4)))
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertEqual(session.pop_playback().request_id, other.request_id)

    def test_output_deadline_rejects_detached_continuation_and_preserves_peer(self):
        for expire_via_admission in (False, True):
            with self.subTest(expire_via_admission=expire_via_admission):
                self.now[0] = 100.1
                session = self.translated(capacity=3, max_output_s=5)
                old = session.submit(frame())
                self.assertTrue(session.accept_output(old, frame()))
                self.assertIsNotNone(session.pop_playback())
                self.assertTrue(session.accept_output(old, frame(1)))
                detached = session.pop_playback()
                self.assertTrue(session.accept_output(old, frame(2)))
                self.now[0] = 104.9
                peer = session.submit(frame(1, capture=104.9))
                self.assertTrue(session.accept_output(peer, frame()))
                self.now[0] = 105.1
                self.assertTrue(session.permit_playback(detached))
                self.now[0] = 105.11
                if expire_via_admission:
                    self.assertIsNotNone(session.submit(frame(2, capture=105.1)))
                else:
                    self.assertFalse(session.accept_output(old, frame(3)))
                self.assertFalse(session.permit_playback(detached))
                self.assertFalse(session.is_current(old))
                self.assertTrue(session.is_current(peer))
                self.assertEqual(session.pop_playback().request_id, peer.request_id)
                self.assertIsNone(session.pop_playback())

    def test_translated_output_reclaims_expired_completed_stream(self):
        session = self.translated(playback_capacity=2)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1), final=True))
        self.now[0] = 102.9
        fresh = session.submit(frame(1, capture=102.9))
        self.now[0] = 103.01
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_translated_output_cannot_revive_own_expired_first_chunk(self):
        session = self.translated(playback_capacity=4)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.now[0] = 103.01
        self.assertFalse(session.accept_output(old, frame(1)))
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["playback_drops"], 1)
        self.assertIsNone(session.pop_playback())

    def test_mixed_admission_reaps_expired_output_before_original_enqueue(self):
        session = self.translated(capacity=1, playback_capacity=1, max_output_s=5)
        session.set_mode("Mixed")
        old = session.submit(frame())
        self.assertFalse(session.pop_playback().translated)
        self.assertTrue(session.accept_output(old, frame()))
        self.now[0] = 105.2
        source = frame(1, capture=105.1)
        fresh = session.submit(source)
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        playback = session.pop_playback()
        self.assertIsNotNone(playback)
        self.assertIs(playback.frame, source)
        self.assertFalse(playback.translated)
        self.assertTrue(session.is_current(fresh))
        self.assertEqual(session.snapshot()["expired_started_requests"], 1)

    def test_mixed_capture_reclaims_expired_completed_audio(self):
        for raw_capture in (False, True):
            with self.subTest(raw_capture=raw_capture):
                self.now[0] = 100.1
                session = self.translated(playback_capacity=2)
                session.set_mode("Mixed")
                old = session.submit(frame())
                self.assertFalse(session.pop_playback().translated)
                self.assertTrue(session.accept_output(old, frame()))
                self.assertTrue(session.accept_output(old, frame(1), final=True))
                self.assertFalse(session.is_current(old))
                self.now[0] = 103.0
                # Exact deadline still permits the first translated chunk.
                self.assertEqual(session.snapshot()["playback_chunks"], 2)
                self.now[0] = 103.01
                source = frame(2, capture=103.01)
                if raw_capture:
                    self.assertTrue(session.route_capture(source, epoch=session.epoch))
                else:
                    self.assertIsNotNone(session.submit(source))
                playback = session.pop_playback()
                self.assertIsNotNone(playback)
                self.assertIs(playback.frame, source)
                self.assertFalse(playback.translated)
                self.assertIsNone(session.pop_playback())

    def test_mixed_capture_retains_valid_completed_audio_at_deadline(self):
        session = self.translated(playback_capacity=2)
        session.set_mode("Mixed")
        old = session.submit(frame())
        self.assertFalse(session.pop_playback().translated)
        self.assertTrue(session.accept_output(old, frame(), final=True))
        self.now[0] = 103.0
        source = frame(1, capture=103.0)
        self.assertTrue(session.route_capture(source, epoch=session.epoch))
        playback = session.pop_playback()
        self.assertTrue(playback.translated)
        self.assertEqual(playback.request_id, old.request_id)
        self.assertIs(session.pop_playback().frame, source)
        self.assertEqual(session.snapshot()["playback_drops"], 0)

    def test_first_playback_deadline_drops_entire_unplayed_result(self):
        session = self.translated()
        request = session.submit(frame())
        session.accept_output(request, frame())
        session.accept_output(request, frame(1))
        self.now[0] = 103.01
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.accept_output(request, frame(2)))

    def test_expired_first_playback_counts_all_discarded_chunks(self):
        for mode in ("Translated", "Mixed"):
            with self.subTest(mode=mode):
                self.now[0] = 100.1
                session = self.translated()
                session.set_mode(mode)
                request = session.submit(frame())
                if mode == "Mixed":
                    self.assertFalse(session.pop_playback().translated)
                for sequence in range(3):
                    self.assertTrue(session.accept_output(request, frame(sequence)))
                self.now[0] = 103.01
                if mode == "Mixed":
                    source = frame(1, capture=103.0)
                    session.route_capture(source, epoch=session.epoch)
                    self.assertIs(session.pop_playback().frame, source)
                self.assertIsNone(session.pop_playback())
                self.assertEqual(session.snapshot()["playback_drops"], 3)
                self.assertFalse(session.is_current(request))

    def test_late_device_fence_counts_queued_siblings_once(self):
        session = self.translated()
        request = session.submit(frame())
        for sequence in range(3):
            self.assertTrue(session.accept_output(request, frame(sequence)))
        first = session.pop_playback()
        self.assertIsNotNone(first)
        self.now[0] = 103.01
        self.assertFalse(session.permit_playback(first))
        self.assertFalse(session.permit_playback(first))
        self.assertIsNone(session.pop_playback())
        # The first chunk was already handed to the device adapter; only
        # the two remaining queued chunks are counted as queue drops.
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertFalse(session.is_current(request))

    def test_sequence_gap_revokes_detached_audio(self):
        session = self.translated()
        request = session.submit(frame())
        peer = session.submit(frame(1))
        self.assertTrue(session.accept_output(request, frame()))
        detached = session.pop_playback()
        self.assertTrue(session.accept_output(peer, frame()))
        self.assertFalse(session.accept_output(request, frame(2)))
        self.assertFalse(session.permit_playback(detached))
        self.assertFalse(session.is_current(request))
        self.assertTrue(session.is_current(peer))
        self.assertEqual(session.pop_playback().request_id, peer.request_id)

    def test_playback_overflow_revokes_detached_audio(self):
        session = self.translated(playback_capacity=1)
        request = session.submit(frame())
        peer = session.submit(frame(1))
        self.assertTrue(session.accept_output(request, frame()))
        detached = session.pop_playback()
        self.assertTrue(session.accept_output(peer, frame()))
        self.assertFalse(session.accept_output(request, frame(1)))
        self.assertFalse(session.permit_playback(detached))
        self.assertFalse(session.is_current(request))
        self.assertTrue(session.is_current(peer))
        self.assertEqual(session.pop_playback().request_id, peer.request_id)

    def test_missed_first_deadline_revokes_detached_siblings(self):
        for finished in (False, True):
            with self.subTest(finished=finished):
                self.now[0] = 100.1
                session = self.translated()
                request = session.submit(frame())
                peer = session.submit(frame(1, capture=100.1))
                self.assertTrue(session.accept_output(request, frame()))
                self.assertTrue(session.accept_output(request, frame(1), final=finished))
                first = session.pop_playback()
                sibling = session.pop_playback()
                self.assertTrue(session.accept_output(peer, frame()))
                self.now[0] = 103.05
                self.assertFalse(session.permit_playback(first))
                self.assertFalse(session.permit_playback(sibling))
                self.assertFalse(session.is_current(request))
                self.assertEqual(session.pop_playback().request_id, peer.request_id)

    def test_stream_can_finish_after_first_sample_latency_deadline(self):
        session = self.translated()
        request = session.submit(frame())
        self.now[0] = 102
        self.assertTrue(session.accept_output(request, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.now[0] = 104
        self.assertTrue(session.accept_output(request, frame(1), final=True))
        self.assertIsNotNone(session.pop_playback())

    def test_duplicate_and_missing_output_chunks(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame(2)))
        self.assertIsNone(session.pop_playback())

    def test_duplicate_output_does_not_revoke_detached_or_peer_audio(self):
        for duplicate in (0, 1):
            with self.subTest(duplicate=duplicate):
                session = self.translated()
                request = session.submit(frame())
                peer = session.submit(frame(1))
                self.assertTrue(session.accept_output(request, frame()))
                detached = session.pop_playback()
                self.assertTrue(session.accept_output(request, frame(1)))
                self.assertTrue(session.accept_output(peer, frame(), final=True))
                before = session.snapshot()
                self.assertFalse(session.accept_output(request, frame(duplicate), final=True))
                after = session.snapshot()
                self.assertEqual(after["stale_outputs"], before["stale_outputs"] + 1)
                self.assertEqual(after["playback_chunks"], before["playback_chunks"])
                self.assertEqual(after["playback_drops"], before["playback_drops"])
                self.assertTrue(session.is_current(request))
                self.assertTrue(session.permit_playback(detached))
                self.assertTrue(session.accept_output(request, frame(2), final=True))
                for ticket, seq in ((request, 1), (peer, 0), (request, 2)):
                    item = session.pop_playback()
                    self.assertEqual((item.request_id, item.frame.sequence),
                                     (ticket.request_id, seq))
                self.assertIsNone(session.pop_playback())

    def test_duplicate_output_does_not_consume_duration_budget(self):
        session = self.translated(max_output_s=0.07)
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame(duration=0.04)))
        detached = session.pop_playback()
        before = session.snapshot()
        self.assertFalse(session.accept_output(request, frame(duration=0.04), final=True))
        after = session.snapshot()
        self.assertEqual(after["stale_outputs"], before["stale_outputs"] + 1)
        self.assertEqual(after["expired_outputs"], before["expired_outputs"])
        self.assertTrue(session.is_current(request))
        self.assertTrue(session.permit_playback(detached))
        self.assertTrue(session.accept_output(request, frame(1), final=True))
        self.assertEqual(session.pop_playback().frame.sequence, 1)

    def test_output_duration_budget_accepts_exact_sample_boundary(self):
        for extra_samples in (0, 1):
            with self.subTest(extra_samples=extra_samples):
                session = self.translated(max_output_s=0.3)
                request = session.submit(frame())
                self.assertTrue(session.accept_output(request, frame(duration=0.1)))
                accepted = session.accept_output(
                    request, frame(1, duration=0.2 + extra_samples / 48000), final=True)
                self.assertEqual(accepted, extra_samples == 0)
                self.assertEqual(session.snapshot()["expired_outputs"], extra_samples)
                self.assertEqual(session.pop_playback().frame.sequence, 0)
                if not extra_samples:
                    self.assertEqual(session.pop_playback().frame.sequence, 1)
                self.assertIsNone(session.pop_playback())

    def test_output_duration_boundary_across_pcm_rates(self):
        rates = (8000, 16000, 22050, 24000, 32000, 44100, 48000)
        for first_rate in rates:
            for second_rate in rates:
                for extra in (0, 1):
                    with self.subTest(first=first_rate, second=second_rate, extra=extra):
                        session = self.translated(max_output_s=0.3)
                        request = session.submit(frame())
                        self.assertTrue(session.accept_output(
                            request, frame(duration=0.1, rate=first_rate)))
                        accepted = session.accept_output(
                            request, frame(1, duration=0.2 + extra / second_rate,
                                           rate=second_rate), final=True)
                        self.assertEqual(accepted, extra == 0)
                        self.assertFalse(session.is_current(request))
                        self.assertEqual(session.snapshot()["expired_outputs"], extra)
                        first = session.pop_playback()
                        self.assertEqual(first.frame.sample_rate, first_rate)
                        if not extra:
                            second = session.pop_playback()
                            self.assertEqual(second.frame.sample_rate, second_rate)
                            self.assertEqual(second.frame.sequence, 1)
                        self.assertIsNone(session.pop_playback())

    def test_first_output_respects_shorter_stream_deadline(self):
        for trigger in ("admission", "late_output", "finished"):
            with self.subTest(trigger=trigger):
                self.now[0] = 100.1
                session = self.translated(max_age_s=3, max_output_s=0.5)
                old = session.submit(frame())
                self.assertTrue(session.accept_output(
                    old, frame(), final=trigger == "finished"))
                detached = session.pop_playback()
                self.now[0] = 100.55
                peer = session.submit(frame(1, capture=100.55))
                self.assertTrue(session.accept_output(peer, frame(), final=True))
                self.assertTrue(session.permit_playback(detached))
                self.now[0] = 100.61
                if trigger == "admission":
                    self.assertIsNotNone(session.submit(frame(2, capture=100.61)))
                elif trigger == "late_output":
                    self.assertFalse(session.accept_output(old, frame(1)))
                self.assertFalse(session.permit_playback(detached))
                self.assertFalse(session.is_current(old))
                self.assertEqual(session.pop_playback().request_id, peer.request_id)

    def test_short_stream_deadline_inclusive_and_revokes_detached_siblings(self):
        for mode in ("Translated", "Mixed"):
            for final in (False, True):
                with self.subTest(mode=mode, final=final):
                    self.now[0] = 100.125
                    session = self.translated(max_age_s=3, max_output_s=0.5)
                    session.set_mode(mode)
                    old = session.submit(frame())
                    if mode == "Mixed":
                        self.assertFalse(session.pop_playback().translated)
                    self.assertTrue(session.accept_output(old, frame()))
                    self.assertTrue(session.accept_output(old, frame(1), final=final))
                    first = session.pop_playback()
                    sibling = session.pop_playback()
                    self.now[0] = 100.5
                    peer = session.submit(frame(1, capture=100.5))
                    if mode == "Mixed":
                        self.assertFalse(session.pop_playback().translated)
                    self.assertTrue(session.accept_output(peer, frame(), final=True))
                    self.now[0] = 100.625
                    self.assertTrue(session.permit_playback(first))
                    self.assertTrue(session.permit_playback(sibling))
                    self.now[0] = 100.625001
                    self.assertFalse(session.permit_playback(first))
                    self.assertFalse(session.permit_playback(sibling))
                    self.assertFalse(session.is_current(old))
                    self.assertEqual(session.pop_playback().request_id, peer.request_id)
                    self.assertIsNone(session.pop_playback())

    def test_playback_ack_deadline_is_inclusive_and_invalid_ack_is_not_counted(self):
        for mode in ("Translated", "Mixed"):
            with self.subTest(mode=mode):
                self.now[0] = 100.125
                session = self.translated(max_age_s=3, max_output_s=0.5)
                session.set_mode(mode)
                request = session.submit(frame())
                if mode == "Mixed":
                    self.assertFalse(session.pop_playback().translated)
                self.assertTrue(session.accept_output(request, frame(), final=True))
                playback = session.pop_playback()
                self.assertEqual(playback.expires_monotonic, 100.625)
                self.now[0] = 101.0  # delayed receipt, not delayed rendering
                with self.assertRaises(ValueError):
                    session.acknowledge_playback(
                        playback, played_monotonic=100.625001, evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
                result = session.acknowledge_playback(
                    playback, played_monotonic=100.625, evidence="synthetic")
                self.assertEqual(result["request_id"], request.request_id)
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)
                with self.assertRaises(ValueError):
                    session.acknowledge_playback(
                        playback, played_monotonic=100.625, evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)

    def test_foreign_playback_cannot_render_or_consume_local_receipt(self):
        for mode in ("Original", "Translated", "Mixed"):
            with self.subTest(mode=mode):
                self.now[0] = 100.125
                local, foreign = self.translated(), self.translated()
                for session in (local, foreign):
                    session.set_mode(mode)
                    ticket = session.submit(frame())
                    if ticket is not None:
                        self.assertTrue(session.accept_output(ticket, frame(), final=True))
                local_audio = local.pop_playback()
                foreign_audio = foreign.pop_playback()
                self.assertEqual(local_audio.epoch, foreign_audio.epoch)
                self.assertEqual(local_audio.request_id, foreign_audio.request_id)
                self.assertFalse(local.permit_playback(foreign_audio))
                with self.assertRaises(ValueError):
                    local.acknowledge_playback(foreign_audio, played_monotonic=100.125,
                                               evidence="synthetic")
                self.assertEqual(local.snapshot()["playback_acknowledgements"], 0)
                self.assertTrue(local.permit_playback(local_audio))
                local.acknowledge_playback(local_audio, played_monotonic=100.125,
                                           evidence="synthetic")
                self.assertEqual(local.snapshot()["playback_acknowledgements"], 1)
                self.assertTrue(foreign.permit_playback(foreign_audio))
                if mode == "Mixed":
                    local_audio, foreign_audio = local.pop_playback(), foreign.pop_playback()
                    self.assertTrue(local_audio.translated and foreign_audio.translated)
                    self.assertFalse(local.permit_playback(foreign_audio))
                    with self.assertRaises(ValueError):
                        local.acknowledge_playback(foreign_audio, played_monotonic=100.125,
                                                   evidence="synthetic")
                    self.assertTrue(local.permit_playback(local_audio))
                    local.acknowledge_playback(local_audio, played_monotonic=100.125,
                                               evidence="synthetic")
                    self.assertEqual(local.snapshot()["playback_acknowledgements"], 2)

    def test_detached_playback_epoch_and_transport_fences(self):
        for mode in ("Original", "Translated", "Mixed"):
            with self.subTest(mode=mode):
                self.now[0] = 100.125
                session = self.translated()
                session.set_mode(mode)
                request = session.submit(frame())
                if request is not None:
                    self.assertTrue(session.accept_output(request, frame(), final=True))
                old = [session.pop_playback()]
                if mode == "Mixed":
                    old.append(session.pop_playback())
                epoch = session.epoch
                session.disconnect()
                session.reconnect()
                if mode == "Original":
                    self.assertEqual(session.epoch, epoch)
                    self.assertTrue(session.permit_playback(old[0]))
                    session.acknowledge_playback(old[0], played_monotonic=100.125,
                                                 evidence="synthetic")
                    continue
                self.assertNotEqual(session.epoch, epoch)
                new_request = session.submit(frame())
                self.assertTrue(session.accept_output(new_request, frame(), final=True))
                for audio in old:
                    self.assertFalse(session.permit_playback(audio))
                    with self.assertRaises(ValueError):
                        session.acknowledge_playback(audio, played_monotonic=100.125,
                                                     evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
                current = session.pop_playback()
                self.assertTrue(session.permit_playback(current))
                session.acknowledge_playback(current, played_monotonic=100.125,
                                             evidence="synthetic")
                if mode == "Mixed":
                    current = session.pop_playback()
                    self.assertTrue(current.translated)
                    self.assertTrue(session.permit_playback(current))
                    session.acknowledge_playback(current, played_monotonic=100.125,
                                                 evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"],
                                 2 if mode == "Mixed" else 1)

    def test_playback_receipt_cannot_replay_after_history_eviction(self):
        for mode in ("Original", "Translated", "Mixed"):
            with self.subTest(mode=mode):
                session = self.translated()
                session.set_mode(mode)
                first = []
                count = 0
                for sequence in range(258):
                    request = session.submit(frame(sequence))
                    if request is not None:
                        self.assertTrue(session.accept_output(request, frame(), final=True))
                    while (playback := session.pop_playback()) is not None:
                        session.acknowledge_playback(playback, played_monotonic=100.1,
                                                     evidence="synthetic")
                        count += 1
                        if sequence == 0:
                            first.append(playback)
                for playback in first:
                    with self.assertRaises(ValueError):
                        session.acknowledge_playback(playback, played_monotonic=100.1,
                                                     evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"], count)

    def test_concurrent_receipts_after_history_rollover(self):
        for mode in ("Original", "Translated", "Mixed"):
            with self.subTest(mode=mode):
                session = self.translated()
                session.set_mode(mode)
                old, fresh = [], []
                count = 0
                for sequence in range(258):
                    request = session.submit(frame(sequence))
                    if request is not None:
                        self.assertTrue(session.accept_output(request, frame(), final=True))
                    while (audio := session.pop_playback()) is not None:
                        if sequence == 257:
                            fresh.append(audio)
                            continue
                        session.acknowledge_playback(audio, played_monotonic=100.1,
                                                     evidence="synthetic")
                        count += 1
                        if sequence == 0:
                            old.append(audio)
                # One stale and two competing fresh callbacks per layer.
                # A duplicate must never steal another layer's receipt.
                jobs = old + fresh + fresh
                start = threading.Barrier(len(jobs) + 1, timeout=5)
                results = [None] * len(jobs)

                def acknowledge(index, audio):
                    start.wait()
                    try:
                        session.acknowledge_playback(audio, played_monotonic=100.1,
                                                     evidence="synthetic")
                        results[index] = True
                    except ValueError:
                        results[index] = False

                workers = [threading.Thread(target=acknowledge, args=(i, audio),
                                            daemon=True)
                           for i, audio in enumerate(jobs)]
                for worker in workers:
                    worker.start()
                start.wait()
                for worker in workers:
                    worker.join(timeout=5)
                    self.assertFalse(worker.is_alive())
                layers = len(fresh)
                self.assertEqual(layers, 2 if mode == "Mixed" else 1)
                self.assertEqual(results[:layers], [False] * layers)
                for index in range(layers):
                    self.assertCountEqual(
                        [results[layers + index], results[2 * layers + index]],
                        [True, False])
                self.assertEqual(session.snapshot()["playback_acknowledgements"],
                                 count + layers)

    def test_invalid_receipts_do_not_consume_either_mixed_layer(self):
        session = self.translated()
        session.set_mode("Mixed")
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame(), final=True))
        audio = [session.pop_playback(), session.pop_playback()]
        self.assertEqual({item.translated for item in audio}, {False, True})
        for item in audio:
            for timestamp, evidence in ((100.2, "synthetic"), (99.9, "synthetic"),
                                        (100.1, ""), (100.1, " " * 2),
                                        (100.1, "x" * 161)):
                with self.subTest(translated=item.translated, evidence=evidence):
                    with self.assertRaises(ValueError):
                        session.acknowledge_playback(item, played_monotonic=timestamp,
                                                     evidence=evidence)
            self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
        for count, item in enumerate(reversed(audio), 1):
            receipt = session.acknowledge_playback(item, played_monotonic=100.1,
                                                   evidence="synthetic")
            self.assertEqual(receipt["translated"], item.translated)
            self.assertEqual(session.snapshot()["playback_acknowledgements"], count)
            with self.assertRaises(ValueError):
                session.acknowledge_playback(item, played_monotonic=100.1,
                                             evidence="synthetic")
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 2)

    def test_nonfinite_latency_does_not_consume_original_receipt(self):
        for mode in ("Original", "Mixed"):
            with self.subTest(mode=mode):
                self.now[0] = 100.125
                session = self.translated()
                session.set_mode(mode)
                session.submit(frame())
                playback = session.pop_playback()
                self.assertFalse(playback.translated)
                self.now[0] = 1e308
                with self.assertRaises(ValueError):
                    session.acknowledge_playback(
                        playback, played_monotonic=1e308, evidence="synthetic")
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
                receipt = session.acknowledge_playback(
                    playback, played_monotonic=100.125, evidence="synthetic")
                self.assertAlmostEqual(receipt["onset_to_playback_ms"], 125.0)
                self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)

    def test_invalid_local_clock_does_not_consume_playback_receipt(self):
        for mode in ("Original", "Translated", "Mixed"):
            for invalid in (float("nan"), float("inf"), -float("inf"), True, 10**400, -1, -0.125):
                with self.subTest(mode=mode, invalid=invalid):
                    self.now[0] = 100.125
                    session = self.translated()
                    session.set_mode(mode)
                    request = session.submit(frame())
                    if request is not None:
                        self.assertTrue(session.accept_output(request, frame(), final=True))
                    receipts = []
                    while (playback := session.pop_playback()) is not None:
                        receipts.append(playback)
                    self.assertEqual(len(receipts), 2 if mode == "Mixed" else 1)
                    self.now[0] = invalid
                    for playback in receipts:
                        with self.assertRaises(ValueError):
                            session.acknowledge_playback(
                                playback, played_monotonic=100.125, evidence="synthetic")
                    self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
                    self.now[0] = 100.125
                    for playback in receipts:
                        result = session.acknowledge_playback(
                            playback, played_monotonic=100.125, evidence="synthetic")
                        self.assertAlmostEqual(result["onset_to_playback_ms"], 125.0)
                    self.assertEqual(session.snapshot()["playback_acknowledgements"],
                                     len(receipts))

    def test_invalid_clock_does_not_consume_input_sequence(self):
        for mode in ("Translated", "Mixed"):
            for invalid in (float("nan"), float("inf"), -float("inf"), True, 10**400, -1, -0.125):
                with self.subTest(mode=mode, invalid=invalid):
                    self.now[0] = 100.1
                    session = self.translated()
                    session.set_mode(mode)
                    before = session.snapshot()
                    self.now[0] = invalid
                    self.assertIsNone(session.submit(frame()))
                    self.assertEqual(session.snapshot(), before)
                    self.now[0] = 100.1
                    self.assertIsNotNone(session.submit(frame()))
                    self.assertEqual(session.snapshot()["submitted"], before["submitted"] + 1)

    def test_invalid_clock_does_not_consume_output_sequence(self):
        for mode in ("Translated", "Mixed"):
            for invalid in (float("nan"), float("inf"), -float("inf"), True, 10**400, -1, -0.125):
                for started in (False, True):
                    with self.subTest(mode=mode, invalid=invalid, started=started):
                        self.now[0] = 100.1
                        session = self.translated()
                        session.set_mode(mode)
                        request = session.submit(frame())
                        if started:
                            self.assertTrue(session.accept_output(request, frame()))
                        sequence = int(started)
                        self.now[0] = invalid
                        self.assertFalse(session.accept_output(request, frame(sequence), final=True))
                        self.now[0] = 100.1
                        self.assertTrue(session.is_current(request))
                        self.assertTrue(session.accept_output(request, frame(sequence), final=True))
                        translated = []
                        while (audio := session.pop_playback()) is not None:
                            if audio.translated:
                                translated.append(audio.frame.sequence)
                        self.assertEqual(translated, list(range(sequence + 1)))

    def test_bad_clock_fences_translated_first_chunk_without_raising(self):
        for mode in ("Translated", "Mixed"):
            for invalid in (None, "invalid", float("nan"), float("inf"), True, 10**400, -1, -0.125):
                with self.subTest(mode=mode, invalid=invalid):
                    self.now[0] = 100.1
                    session = self.translated()
                    session.set_mode(mode)
                    request = session.submit(frame())
                    if mode == "Mixed":
                        original = session.pop_playback()
                    self.assertTrue(session.accept_output(request, frame()))
                    self.assertTrue(session.accept_output(request, frame(1)))
                    first = session.pop_playback()
                    self.now[0] = invalid
                    self.assertFalse(session.permit_playback(first))
                    if mode == "Mixed":
                        self.assertTrue(session.permit_playback(original))
                    self.assertFalse(session.is_current(request))
                    self.assertIsNone(session.pop_playback())
                    self.now[0] = 100.1
                    self.assertFalse(session.permit_playback(first))
                    peer = session.submit(frame(1))
                    self.assertIsNotNone(peer)
                    self.assertTrue(session.accept_output(peer, frame(), final=True))
                    if mode == "Mixed":
                        self.assertFalse(session.pop_playback().translated)
                    self.assertEqual(session.pop_playback().request_id, peer.request_id)

    def test_latency_requires_explicit_first_playback_evidence(self):
        session = self.translated()
        request = session.submit(frame())
        session.accept_output(request, frame(), final=True)
        playback = session.pop_playback()
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
        self.now[0] = 100.5
        with self.assertRaises(ValueError):
            session.acknowledge_playback(playback, played_monotonic=100.4, evidence="")
        result = session.acknowledge_playback(playback, played_monotonic=100.4,
                                             evidence="synthetic-test-clock; not physical audio")
        self.assertAlmostEqual(result["onset_to_playback_ms"], 400)
        with self.assertRaises(ValueError):
            session.acknowledge_playback(playback, played_monotonic=100.4, evidence="duplicate")

    def test_queued_output_without_ack_is_not_an_end_to_end_measurement(self):
        session = self.translated()
        request = session.submit(frame())
        session.accept_output(request, frame())
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
        session.close()
        self.assertFalse(session.accept_output(request, frame(1)))
        with self.assertRaises(RuntimeError):
            session.reconnect()


if __name__ == "__main__":
    unittest.main()
