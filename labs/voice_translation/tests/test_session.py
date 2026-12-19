import math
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

    def test_cancel_revokes_queued_and_detached_chunks_only_for_current_request(self):
        session = self.translated()
        old = session.submit(frame())
        fresh = session.submit(frame(1))
        self.assertTrue(session.accept_output(old, frame()))
        detached = session.pop_playback()
        self.assertTrue(session.accept_output(old, frame(1)))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertTrue(session.cancel(old))
        self.assertFalse(session.cancel(old))
        self.assertFalse(session.is_current(old))
        self.assertFalse(session.permit_playback(detached))
        self.assertEqual(session.snapshot()["playback_drops"], 1)
        self.assertFalse(session.cancel(fresh))
        playback = session.pop_playback()
        self.assertEqual(playback.request_id, fresh.request_id)
        self.assertTrue(session.permit_playback(playback))
        self.assertIsNone(session.pop_playback())

    def test_cancel_foreign_request_cannot_revoke_local_audio(self):
        session = self.translated()
        other = self.translated()
        local = session.submit(frame())
        foreign = other.submit(frame())
        self.assertTrue(session.accept_output(local, frame()))
        self.assertFalse(session.cancel(foreign))
        self.assertTrue(session.is_current(local))
        self.assertTrue(session.permit_playback(session.pop_playback()))

    def test_fractional_onset_deadline_admission(self):
        session = self.translated(max_age_s=0.1)
        self.now[0] = 1.1
        request = session.submit(frame(capture=1.0))
        self.assertIsNotNone(request)
        self.now[0] = math.nextafter(1.1, math.inf)
        self.assertIsNone(session.submit(frame(1, capture=1.0)))

    def test_fractional_onset_deadline_reclaim(self):
        session = self.translated(max_age_s=0.1)
        self.now[0] = 1.0
        request = session.submit(frame(capture=1.0))
        self.now[0] = 1.1
        self.assertTrue(session.route_capture(frame(1, capture=1.1), epoch=session.epoch))
        self.assertTrue(session.is_current(request))
        self.now[0] = math.nextafter(1.1, math.inf)
        self.assertTrue(session.route_capture(frame(2, capture=self.now[0]), epoch=session.epoch))
        self.assertFalse(session.is_current(request))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)

    def test_fractional_onset_deadline_output(self):
        session = self.translated(max_age_s=0.1)
        self.now[0] = 1.0
        request = session.submit(frame(capture=1.0))
        self.now[0] = 1.1
        self.assertTrue(session.accept_output(request, frame(), final=True))
        playback = session.pop_playback()
        self.assertIsNotNone(playback)
        self.assertTrue(session.permit_playback(playback))
        self.now[0] = math.nextafter(1.1, math.inf)
        self.assertFalse(session.permit_playback(playback))

    def test_late_worker_output_discards_unplayed_expired_stream(self):
        session = self.translated(capacity=2, max_output_s=0.05)
        old = session.submit(frame())
        fresh = session.submit(frame(1))
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.now[0] = 100.16
        self.assertFalse(session.accept_output(old, frame(1)))
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["playback_drops"], 1)
        self.assertEqual(session.snapshot()["expired_outputs"], 1)
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_output_budget_accepts_exact_duration_across_rates(self):
        for rate_a, rate_b in ((48000, 48000), (44100, 16000)):
            with self.subTest(rate_a=rate_a, rate_b=rate_b):
                session = self.translated(max_output_s=0.3)
                request = session.submit(frame())
                self.assertTrue(session.accept_output(request, frame(duration=0.1, rate=rate_a)))
                self.assertTrue(session.accept_output(request, frame(1, duration=0.2, rate=rate_b)))
                self.assertTrue(session.is_current(request))
                self.assertFalse(session.accept_output(request, frame(2, duration=1/rate_b, rate=rate_b)))
                self.assertEqual(session.snapshot()["expired_outputs"], 1)
                self.assertFalse(session.is_current(request))

    def test_duplicate_output_does_not_consume_duration_budget(self):
        session = self.translated(max_output_s=0.05)
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame(duration=0.04), final=True))
        self.assertTrue(session.is_current(request))
        self.assertEqual(session.snapshot()["expired_outputs"], 0)
        self.assertEqual(session.snapshot()["stale_outputs"], 1)
        self.assertTrue(session.accept_output(request, frame(1), final=True))
        self.assertEqual(session.pop_playback().frame.sequence, 0)
        self.assertEqual(session.pop_playback().frame.sequence, 1)
        self.assertIsNone(session.pop_playback())

    def test_output_overrun_discards_only_offending_queued_stream(self):
        session = self.translated(capacity=2, max_output_s=0.05)
        old = session.submit(frame())
        fresh = session.submit(frame(1))
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1)))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertFalse(session.accept_output(old, frame(2)))
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["expired_outputs"], 1)
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertFalse(session.accept_output(old, frame(3)))
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())

    def test_aborted_stream_revokes_already_popped_chunk(self):
        for failure in ("duration", "sequence", "capacity"):
            with self.subTest(failure=failure):
                session = self.translated(capacity=2, playback_capacity=2,
                                          max_output_s=0.05)
                old = session.submit(frame())
                fresh = session.submit(frame(1))
                self.assertTrue(session.accept_output(old, frame()))
                popped = session.pop_playback()
                self.assertTrue(session.permit_playback(popped))
                self.assertTrue(session.accept_output(old, frame(1)))
                self.assertTrue(session.accept_output(fresh, frame(), final=True))
                tail = (frame(2, duration=0.04) if failure == "duration" else
                        frame(3) if failure == "sequence" else
                        frame(2, duration=0.01))
                self.assertFalse(session.accept_output(old, tail))
                self.assertFalse(session.permit_playback(popped))
                other = session.pop_playback()
                self.assertEqual(other.request_id, fresh.request_id)
                self.assertTrue(session.permit_playback(other))
                self.assertIsNone(session.pop_playback())

    def test_distinct_output_still_enforces_duration_budget(self):
        session = self.translated(max_output_s=0.05)
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.assertFalse(session.accept_output(request, frame(1, duration=0.04)))
        self.assertFalse(session.is_current(request))
        self.assertEqual(session.snapshot()["expired_outputs"], 1)

    def test_raw_translated_capture_reclaims_expired_tickets_at_boundary(self):
        session = self.translated(capacity=2)
        idle = session.submit(frame())
        active = session.submit(frame(1, capture=100.0))
        self.assertTrue(session.accept_output(active, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.now[0] = 103.0
        self.assertTrue(session.route_capture(frame(2, capture=103.0), epoch=session.epoch))
        self.assertTrue(session.is_current(idle))
        self.now[0] = 103.01
        self.assertTrue(session.route_capture(frame(3, capture=103.01), epoch=session.epoch))
        self.assertFalse(session.is_current(idle))
        self.assertTrue(session.is_current(active))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)
        self.assertTrue(session.route_capture(frame(4, capture=103.01), epoch=session.epoch))
        self.assertEqual(session.snapshot()["expired_unstarted_requests"], 1)

    def test_raw_translated_capture_drops_missed_onset_before_worker_reply(self):
        session = self.translated(capacity=1)
        request = session.submit(frame())
        self.assertTrue(session.accept_output(request, frame()))
        self.assertTrue(session.accept_output(request, frame(1)))
        self.now[0] = 103.01
        self.assertTrue(session.route_capture(frame(2, capture=103.01), epoch=session.epoch))
        self.assertFalse(session.is_current(request))
        self.assertEqual(session.snapshot()["playback_chunks"], 0)
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertFalse(session.accept_output(request, frame(2)))

    def test_translated_output_reclaims_completed_expired_playback(self):
        session = self.translated(playback_capacity=1)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame(), final=True))
        self.now[0] = 102.99
        fresh = session.submit(frame(1, capture=102.99))
        self.now[0] = 103.01
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.snapshot()["playback_drops"], 1)
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_expired_unplayed_first_chunk_fences_late_followup(self):
        session = self.translated(playback_capacity=2)
        old = session.submit(frame())
        self.assertTrue(session.accept_output(old, frame()))
        self.now[0] = 103.01
        self.assertFalse(session.accept_output(old, frame(1), final=True))
        self.assertFalse(session.is_current(old))
        self.assertIsNone(session.pop_playback())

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

    def test_playback_cannot_cross_same_direction_session_instances(self):
        for mode in ("Original", "Translated", "Mixed"):
            with self.subTest(mode=mode):
                first = self.translated()
                second = self.translated()
                first.set_mode(mode)
                second.set_mode(mode)
                for session in (first, second):
                    request = session.submit(frame())
                    if request is not None:
                        self.assertTrue(session.accept_output(request, frame(), final=True))
                self.assertEqual(first.epoch, second.epoch)
                for _ in range(2 if mode == "Mixed" else 1):
                    old = first.pop_playback()
                    own = second.pop_playback()
                    self.assertIsNotNone(old)
                    self.assertIsNotNone(own)
                    self.assertFalse(second.permit_playback(old))
                    with self.assertRaises(ValueError):
                        second.acknowledge_playback(old, played_monotonic=100.0,
                                                    evidence="synthetic-clock")
                    self.assertTrue(second.permit_playback(own))
                    second.acknowledge_playback(own, played_monotonic=100.0,
                                                evidence="synthetic-clock")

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

    def test_aborted_translation_counts_queued_chunks_but_preserves_other_request(self):
        for reason in ("gap", "full"):
            with self.subTest(reason=reason):
                session = self.translated(playback_capacity=3)
                old = session.submit(frame())
                fresh = session.submit(frame(1))
                self.assertTrue(session.accept_output(old, frame()))
                self.assertTrue(session.accept_output(old, frame(1)))
                self.assertTrue(session.accept_output(fresh, frame(), final=True))
                bad_sequence = 3 if reason == "gap" else 2
                self.assertFalse(session.accept_output(old, frame(bad_sequence)))
                self.assertFalse(session.is_current(old))
                self.assertEqual(session.snapshot()["playback_drops"], 2 if reason == "gap" else 3)
                self.assertFalse(session.accept_output(old, frame(2)))
                self.assertEqual(session.snapshot()["playback_drops"], 2 if reason == "gap" else 3)
                self.assertEqual(session.pop_playback().request_id, fresh.request_id)
                self.assertIsNone(session.pop_playback())

    def test_playback_budget_rejects_even_subnanosecond_overrun(self):
        for rate in (16000, 44100, 48000):
            with self.subTest(rate=rate):
                exact = self.session(max_playback_s=0.02)
                exact.set_mode("Original")
                exact.submit(frame(rate=rate))
                self.assertEqual(exact.snapshot()["playback_chunks"], 1)
                bounded = self.session(max_playback_s=0.02 - 1e-10)
                bounded.set_mode("Original")
                bounded.submit(frame(rate=rate))
                self.assertEqual(bounded.snapshot()["playback_chunks"], 0)
                self.assertEqual(bounded.snapshot()["playback_drops"], 1)

    def test_playback_budget_accepts_exact_mixed_rate_total(self):
        session = self.session(max_playback_s=0.3)
        session.set_mode("Original")
        session.submit(frame(duration=0.1, rate=44100))
        session.submit(frame(1, duration=0.2, rate=16000))
        self.assertEqual(session.snapshot()["playback_chunks"], 2)
        session.submit(frame(2, duration=1/48000))
        self.assertEqual(session.snapshot()["playback_chunks"], 2)
        self.assertEqual(session.snapshot()["playback_drops"], 1)

    def test_snapshot_reports_exact_mixed_rate_playback_duration(self):
        session = self.session(max_playback_s=0.3)
        session.set_mode("Original")
        session.submit(frame(duration=0.1, rate=44100))
        session.submit(frame(1, duration=0.2, rate=16000))
        self.assertEqual(session.snapshot()["playback_seconds"], 0.3)
        self.assertIsNotNone(session.pop_playback())
        self.assertEqual(session.snapshot()["playback_seconds"], 0.2)
        self.assertIsNotNone(session.pop_playback())
        self.assertEqual(session.snapshot()["playback_seconds"], 0.0)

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

    def test_expired_started_stream_releases_capacity_and_queued_audio(self):
        session = self.translated(capacity=1, max_output_s=5.0)
        old = session.submit(frame())
        self.now[0] = 102.0
        self.assertTrue(session.accept_output(old, frame()))
        self.assertIsNotNone(session.pop_playback())
        self.assertTrue(session.accept_output(old, frame(1)))
        self.assertTrue(session.accept_output(old, frame(2)))
        self.now[0] = 107.0
        self.assertIsNone(session.submit(frame(1, capture=107.0)))
        self.assertTrue(session.is_current(old))
        self.now[0] = 107.01
        fresh = session.submit(frame(2, capture=107.0))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertFalse(session.accept_output(old, frame(3), final=True))
        session.finish(old)
        snapshot = session.snapshot()
        self.assertEqual(snapshot["pending_requests"], 1)
        self.assertEqual(snapshot["expired_started_requests"], 1)
        self.assertEqual(snapshot["playback_chunks"], 0)
        self.assertEqual(snapshot["playback_drops"], 2)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_expired_started_stream_keeps_mixed_original_and_other_direction(self):
        session = self.translated(capacity=1, max_output_s=5.0)
        session.set_mode("Mixed")
        other = self.translated(direction="outgoing")
        other_request = other.submit(frame())
        old = session.submit(frame())
        self.assertFalse(session.pop_playback().translated)
        self.now[0] = 102.0
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1)))
        self.now[0] = 107.01
        raw = frame(8, capture=107.0)
        self.assertTrue(session.route_capture(raw, epoch=session.epoch))
        fresh = session.submit(frame(1, capture=107.0))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertTrue(other.is_current(other_request))
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertEqual(session.snapshot()["expired_started_requests"], 1)
        self.assertIs(session.pop_playback().frame, raw)
        self.assertFalse(session.pop_playback().translated)
        self.assertFalse(session.accept_output(old, frame(2), final=True))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_mixed_reclaims_expired_audio_before_admitting_fresh_original(self):
        for route in ("submit", "capture"):
            with self.subTest(route=route):
                self.now[0] = 100.1
                session = self.translated(capacity=1, playback_capacity=1, max_output_s=5.0)
                session.set_mode("Mixed")
                old = session.submit(frame())
                self.assertFalse(session.pop_playback().translated)
                self.now[0] = 102.0
                self.assertTrue(session.accept_output(old, frame()))
                self.now[0] = 107.01
                fresh = frame(1, capture=107.0)
                if route == "submit":
                    self.assertIsNotNone(session.submit(fresh))
                else:
                    self.assertTrue(session.route_capture(fresh, epoch=session.epoch))
                self.assertFalse(session.is_current(old))
                playback = session.pop_playback()
                self.assertIsNotNone(playback)
                self.assertFalse(playback.translated)
                self.assertIs(playback.frame, fresh)
                self.assertEqual(session.snapshot()["playback_drops"], 1)
                self.assertEqual(session.snapshot()["expired_started_requests"], 1)
                self.now[0] = 100.1

    def test_mixed_reclaims_completed_translation_before_original_admission(self):
        for route in ("submit", "route_capture"):
            with self.subTest(route=route):
                self.now[0] = 100.1
                session = self.translated(playback_capacity=2)
                session.set_mode("Mixed")
                request = session.submit(frame())
                self.assertFalse(session.pop_playback().translated)
                self.assertTrue(session.accept_output(request, frame()))
                self.assertTrue(session.accept_output(request, frame(1), final=True))
                self.assertEqual(session.snapshot()["pending_requests"], 0)
                self.now[0] = 103.01
                fresh = frame(2, capture=103.0)
                if route == "submit":
                    self.assertIsNotNone(session.submit(fresh))
                else:
                    self.assertTrue(session.route_capture(fresh, epoch=session.epoch))
                playback = session.pop_playback()
                self.assertIsNotNone(playback)
                self.assertIs(playback.frame, fresh)
                self.assertFalse(playback.translated)
                self.assertIsNone(session.pop_playback())

    def test_translated_reclaims_missed_onset_before_admission(self):
        session = self.translated(capacity=1)
        old = session.submit(frame())
        self.now[0] = 102.0
        self.assertTrue(session.accept_output(old, frame()))
        self.assertTrue(session.accept_output(old, frame(1)))
        self.now[0] = 103.0
        self.assertIsNone(session.submit(frame(1, capture=103.0)))
        self.assertTrue(session.is_current(old))
        self.now[0] = 103.01
        fresh = session.submit(frame(2, capture=103.0))
        self.assertIsNotNone(fresh)
        self.assertFalse(session.is_current(old))
        self.assertFalse(session.accept_output(old, frame(2)))
        self.assertEqual(session.snapshot()["playback_chunks"], 0)
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)

    def test_first_playback_deadline_drops_entire_unplayed_result(self):
        session = self.translated()
        request = session.submit(frame())
        session.accept_output(request, frame())
        session.accept_output(request, frame(1))
        self.now[0] = 103.01
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.accept_output(request, frame(2)))

    def test_missed_onset_pop_accounts_for_every_discarded_chunk(self):
        session = self.translated()
        old = session.submit(frame())
        for seq in range(3):
            self.assertTrue(session.accept_output(old, frame(seq)))
        self.now[0] = 102.9
        fresh = session.submit(frame(1, capture=102.9))
        self.assertTrue(session.accept_output(fresh, frame(), final=True))
        self.now[0] = 103.01
        self.assertEqual(session.pop_playback().request_id, fresh.request_id)
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.is_current(old))
        self.assertEqual(session.snapshot()["playback_drops"], 3)

    def test_expired_popped_onset_counts_discarded_queued_tail_once(self):
        session = self.translated()
        request = session.submit(frame())
        for seq in range(3):
            self.assertTrue(session.accept_output(request, frame(seq)))
        first = session.pop_playback()
        self.now[0] = 103.01
        self.assertFalse(session.permit_playback(first))
        self.assertFalse(session.permit_playback(first))
        self.assertEqual(session.snapshot()["playback_drops"], 2)
        self.assertIsNone(session.pop_playback())
        self.assertFalse(session.is_current(request))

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
