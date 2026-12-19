import threading
import unittest
from concurrent.futures import ThreadPoolExecutor

from labs.voice_translation.tests.test_session import frame
from labs.voice_translation.session import DirectionSession


class ExpiredTicketRaceTests(unittest.TestCase):
    def test_expired_worker_output_races_with_fresh_admission(self):
        for _ in range(16):
            now = [100.1]
            session = DirectionSession("incoming", capacity=1, clock=lambda: now[0])
            session.reconnect()
            session.set_mode("Translated")
            old = session.submit(frame())
            self.assertIsNotNone(old)
            now[0] = 103.01
            barrier = threading.Barrier(2, timeout=3)

            def late_output():
                barrier.wait()
                return session.accept_output(old, frame())

            def fresh_input():
                barrier.wait()
                return session.submit(frame(1, capture=103.0))

            with ThreadPoolExecutor(max_workers=2) as pool:
                late = pool.submit(late_output)
                new = pool.submit(fresh_input)
                self.assertFalse(late.result(timeout=5))
                fresh = new.result(timeout=5)

            self.assertIsNotNone(fresh)
            self.assertEqual(session.snapshot()["pending_requests"], 1)
            session.finish(old)
            self.assertTrue(session.is_current(fresh))
            self.assertIsNone(session.pop_playback())
            self.assertTrue(session.accept_output(fresh, frame(), final=True))
            self.assertEqual(session.pop_playback().request_id, fresh.request_id)
            self.assertIsNone(session.pop_playback())
            self.assertEqual(session.snapshot()["pending_requests"], 0)
