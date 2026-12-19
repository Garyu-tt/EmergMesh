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
        self.assertEqual(session.snapshot()["playback_drops"], 1)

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

    def test_late_output_releases_expired_playback_capacity(self):
        session = self.translated(capacity=1, playback_capacity=2, max_output_s=5)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.assertTrue(session.accept_output(old, frame(1)))
        self.assertTrue(session.accept_output(old, frame(2)))
        self.now[0] = 105.11
        self.assertFalse(session.accept_output(old, frame(3)))
        fresh = session.submit(frame(1, capture=105.1))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_completed_unplayed_translation_cannot_block_fresh_output(self):
        session = self.translated(capacity=1, playback_capacity=2)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1), final=True))
        self.assertEqual(session.snapshot()["pending_requests"], 0)
        self.now[0] = 103.01
        fresh = session.submit(frame(1, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_mixed_capture_preserves_original_after_completed_translation_expiry(self):
        session = self.translated(capacity=1, playback_capacity=2)
        session.set_mode("Mixed")
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame(), final=True))
        self.now[0] = 103.01
        fresh = frame(1, capture=103.0)
        self.assertTrue(session.route_capture(fresh, epoch=session.epoch))
        first, second = session.pop_playback(), session.pop_playback()
        self.assertFalse(first.translated)
        self.assertFalse(second.translated)
        self.assertIs(second.frame, fresh)
        self.assertIsNone(session.pop_playback())

    def test_expired_first_chunk_of_active_stream_releases_playback_capacity(self):
        session = self.translated(capacity=1, playback_capacity=2)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1)))
        self.now[0] = 103.01
        fresh = session.submit(frame(1, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertFalse(session.is_current(old))
        self.assertFalse(session.accept_output(old, frame(2)))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_late_continuation_cannot_resurrect_expired_first_chunk(self):
        session = self.translated(capacity=1, playback_capacity=3)
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.now[0] = 103.0
        self.assertTrue(session.accept_output(request, frame(1)))
        self.now[0] = 103.01
        self.assertFalse(session.accept_output(request, frame(2)))
        self.assertFalse(session.is_current(request))
        self.assertIsNone(session.pop_playback())
        fresh = session.submit(frame(1, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))

    def test_first_playback_deadline_drops_entire_unplayed_result(self):
        session = self.translated()
        request = session.submit(frame())
        session.accept_output(request, frame())
        session.accept_output(request, frame(1))
        self.now[0] = 103.01
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.accept_output(request, frame(2)))

    def test_stream_can_finish_after_first_sample_latency_deadline(self):
        session = self.translated()
        request = session.submit(frame())
        self.now[0] = 102
        self.assertTrue(session.accept_output(request, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.now[0] = 104
        self.assertTrue(session.accept_output(request, frame(1), final=True))
        self.assertIsNotNone(session.pop_playback())

    def test_exact_output_budget_across_sample_rates(self):
        session = self.translated(max_output_s=0.3)
        request = session.submit(frame())
        for seq, rate in enumerate((48000, 44100, 16000)):
            self.assertTrue(session.accept_output(request, frame(seq, duration=0.1, rate=rate)))
            self.assertIsNotNone(session.pop_playback())
        self.assertFalse(session.accept_output(request, frame(3, duration=1 / 48000)))
        self.assertEqual(session.snapshot()["expired_outputs"], 1)
        self.assertEqual(session.snapshot()["pending_requests"], 0)

    def test_duplicate_and_missing_output_chunks(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame(2)))
        self.assertIsNone(session.pop_playback())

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

    def test_expired_unstarted_reaping_keeps_mixed_original_audio(self):
        session = self.translated(capacity=1)
        session.set_mode("Mixed")
        original = frame()
        old = session.submit(original)
        self.assertIsNotNone(old)
        self.now[0] = 103.01
        next_original = frame(1, capture=103.0)
        fresh = session.submit(next_original)
        self.assertIsNotNone(fresh)
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertFalse(session.accept_output(old, frame()))
        session.finish(old)
        self.assertTrue(session.is_current(fresh))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        for expected in (original, next_original):
            playback = session.pop_playback()
            self.assertIsNotNone(playback)
            self.assertFalse(playback.translated)
            self.assertIs(playback.frame, expected)
            self.assertEqual(playback.gain, 0.18)
        translated = session.pop_playback()
        self.assertIsNotNone(translated)
        self.assertTrue(translated.translated)
        self.assertEqual(translated.request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_stale_epoch_and_duplicate_input_do_not_reap_tickets(self):
        session = self.translated(capacity=1)
        old = session.submit(frame())
        self.assertIsNotNone(old)
        self.now[0] = 103.01
        self.assertIsNone(session.submit(frame(1, capture=103.0),
                                         epoch=session.epoch - 1))
        self.assertIsNone(session.submit(frame(0, capture=103.0),
                                         epoch=session.epoch))
        self.assertTrue(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 0)
        fresh = session.submit(frame(1, capture=103.0), epoch=session.epoch)
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)

    def test_foreign_and_value_equal_tickets_cannot_finish_current_request(self):
        from dataclasses import replace
        session = self.translated(capacity=1)
        other = self.translated(capacity=1)
        current = session.submit(frame())
        foreign = other.submit(frame())
        clone = replace(current)
        self.assertEqual(current, clone)
        self.assertEqual(current, foreign)
        self.assertIsNot(current, clone)
        self.assertTrue(session.accept_output(current, frame()))
        for impostor in (foreign, clone):
            session.finish(impostor)
            self.assertFalse(session.accept_output(impostor, frame(1), final=True))
            self.assertTrue(session.is_current(current))
        self.assertIsNone(session.submit(frame(1)))
        self.assertEqual(session.snapshot()["pending_requests"], 1)
        self.assertEqual(session.pop_playback().request_id, current.request_id)
        self.assertTrue(session.accept_output(current, frame(1), final=True))
        self.assertIsNotNone(session.submit(frame(2)))
        self.assertTrue(other.is_current(foreign))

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
        self.assertFalse(session.is_current(active))
        self.assertFalse(session.is_current(idle))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertEqual(session.snapshot()["playback_drops"], 1)
        # First output was accepted but missed the playback deadline.
        # Admission now retires the unplayed stream before queueing.
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.is_current(active))
        self.assertTrue(session.is_current(fresh))
        self.assertEqual(session.snapshot()["pending_requests"], 1)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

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
        # Expired unplayed first output was pruned, not counted as
        # a separately timed-out active stream.
        self.assertEqual(session.snapshot()["playback_drops"], 1)
        self.assertEqual(session.snapshot()["pending_requests"], 1)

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


    def test_unrepresentable_playback_timestamp_is_refused_without_ack(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame(), final=True))
        playback = session.pop_playback()
        self.now[0] = 100.5
        for timestamp in (10**1000, -(10**1000), float("inf"), float("nan"), True):
            with self.subTest(timestamp_type=type(timestamp)):
                with self.assertRaisesRegex(ValueError, "invalid playback timestamp"):
                    session.acknowledge_playback(playback, played_monotonic=timestamp,
                                                 evidence="synthetic")
            self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
        receipt = session.acknowledge_playback(playback, played_monotonic=100.4,
                                               evidence="synthetic")
        self.assertAlmostEqual(receipt["onset_to_playback_ms"], 400)
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)

    def test_reaping_retains_completed_playback_and_other_direction(self):
        incoming = self.translated(capacity=2, max_output_s=10)
        outgoing = self.translated(direction="outgoing", capacity=1)
        idle = incoming.submit(frame())
        completed = incoming.submit(frame(1))
        remote = outgoing.submit(frame())
        self.now[0] = 102.0
        self.assertTrue(incoming.accept_output(completed, frame()))
        self.assertEqual(incoming.pop_playback().request_id, completed.request_id)
        self.assertTrue(incoming.accept_output(completed, frame(1), final=True))
        self.now[0] = 103.01
        fresh = incoming.submit(frame(2, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertEqual(incoming.snapshot()["expired_unstarted_requests"], 1)
        self.assertFalse(incoming.accept_output(idle, frame(), final=True))
        self.assertTrue(outgoing.is_current(remote))
        self.assertEqual(outgoing.snapshot()["expired_unstarted_requests"], 0)
        self.assertEqual(incoming.pop_playback().request_id, completed.request_id)
        self.assertTrue(incoming.accept_output(fresh, frame(), final=True))
        self.assertEqual(incoming.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(incoming.pop_playback())

    def test_playback_acknowledgement_preserves_deadline_and_epoch(self):
        session = self.translated()
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.assertTrue(session.accept_output(request, frame(1), final=True))
        first, continuation = session.pop_playback(), session.pop_playback()
        self.now[0] = 104.0
        for playback, stamp in ((first, 99.99), (first, 103.001),
                                (first, 104.001), (continuation, 102.0)):
            with self.subTest(stamp=stamp, first=playback.first_output):
                with self.assertRaises(ValueError):
                    session.acknowledge_playback(
                        playback, played_monotonic=stamp, evidence="synthetic")
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 0)
        receipt = session.acknowledge_playback(
            first, played_monotonic=103.0, evidence="synthetic exact boundary")
        self.assertEqual(receipt["onset_to_playback_ms"], 3000.0)
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)
        session.disconnect()
        session.reconnect()
        with self.assertRaises(ValueError):
            session.acknowledge_playback(
                first, played_monotonic=102.0, evidence="stale epoch")
        self.assertEqual(session.snapshot()["playback_acknowledgements"], 1)

if __name__ == "__main__":
    unittest.main()
