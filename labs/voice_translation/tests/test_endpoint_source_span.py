"""Past long ASR spans are late results, never a reason to reset both routes."""
import unittest

import numpy as np

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.endpoint import CaptureHistory, Endpoint, EndpointConfig, SourceExpiredError
from labs.voice_translation.streaming_asr import Hypothesis, LocalAgreementContext, Word


class InventoryOnly:
    def inventory(self):
        return {"inputs": [{"id": "synthetic-in-a", "name": "Fixture A", "channels": 2,
                            "is_loopback": False},
                           {"id": "synthetic-in-b", "name": "Fixture B", "channels": 2,
                            "is_loopback": False}],
                "outputs": [{"id": "synthetic-out-a", "name": "Fixture output A", "channels": 2},
                            {"id": "synthetic-out-b", "name": "Fixture output B", "channels": 2}]}

    def recorder(self, *args, **kwargs):
        raise AssertionError("no device I/O in this test")

    def player(self, *args, **kwargs):
        raise AssertionError("no device I/O in this test")


def history():
    value = CaptureHistory()
    value.reset(4)
    for sequence in range(390):
        value.append(PCMFrame(bytes(960*4), 48000, 2, sequence, 100+sequence*.02,
                              sequence*960), 4)
    return value


class EndpointSourceSpanTests(unittest.TestCase):
    def test_actual_streaming_context_can_commit_past_7_6_seconds_without_growing_history(self):
        context = LocalAgreementContext(max_context_seconds=8.)
        frame = PCMFrame(bytes(374400*4), 48000, 2, 0, 100., 0, 100.)
        hypothesis = Hypothesis("uk", (Word("Синтетична", 0., 2.), Word("перевірка", 2.1, 5.),
                                       Word("тривалості.", 5.1, 7.6)))
        result = context.process(frame, "uk", lambda samples, lang: hypothesis,
                                 lambda samples: [{"start": 0, "end": len(samples)}], final=True)
        self.assertEqual(result.frame.frames, 364800)
        value = history()
        self.assertEqual(value.total_frames, 6*48000)
        with self.assertRaises(SourceExpiredError):
            value.extract(result.frame.source_start_frame, result.frame.frames, epoch=4,
                          sequence=0, onset=result.frame.onset_monotonic)
        self.assertEqual(value.total_frames, 6*48000)

    def test_valid_past_long_span_keeps_both_epochs_original_mode_and_next_result(self):
        config = EndpointConfig.from_dict({"url": "ws://127.0.0.1:8766/v2/stream", "routes": [
            {"direction": "incoming", "source_id": "synthetic-in-a", "sink_id": "synthetic-out-a",
             "mode": "Translated"},
            {"direction": "outgoing", "source_id": "synthetic-in-b", "sink_id": "synthetic-out-b",
             "mode": "Original"}]})
        endpoint = Endpoint(config, backend=InventoryOnly(), clock=lambda: 107.8)
        try:
            endpoint.network_ready()
            route, other = endpoint.routes["incoming"], endpoint.routes["outgoing"]
            epochs = (route.session.epoch, other.session.epoch)
            samples = np.zeros((960, 2), dtype=np.float32)
            for sequence in range(390):
                endpoint.captured("incoming", samples, 100+sequence*.02, epochs[0])
                endpoint.outbound.get_nowait()
            def control(start, count):
                return dict(type="segment", direction="incoming", epoch=epochs[0],
                            source_start_frame=start, source_frames=count, source_rate=48000,
                            source_channels=2, capture_monotonic=100+start/48000,
                            speech_onset_monotonic=100+start/48000)
            endpoint.receive_control(control(0, 364800))
            self.assertEqual(endpoint.snapshot()["events"][-1]["reason"], "source_history_expired")
            self.assertTrue(route.session.connected)
            self.assertEqual((route.session.epoch, other.session.epoch), epochs)
            self.assertEqual(other.session.mode, "Original")
            self.assertFalse(endpoint.network.force_reconnect.is_set())
            self.assertEqual(route.session.snapshot()["pending_requests"], 0)
            for field, bad in (("capture_monotonic", 10**400),
                               ("speech_onset_monotonic", -(10**400)),
                               ("source_rate", 48000.0), ("source_channels", 2.0)):
                with self.subTest(field=field):
                    message = control(350400, 24000)
                    message[field] = bad
                    with self.assertRaises(ValueError):
                        endpoint.receive_control(message)
                    self.assertEqual(route.session.snapshot()["pending_requests"], 0)
                    self.assertNotIn(350400, route.requests)
            endpoint.receive_control(control(350400, 24000))
            self.assertEqual(route.session.snapshot()["pending_requests"], 1)
            self.assertIn(350400, route.requests)
        finally:
            endpoint.stop()

    def test_completion_rejects_noninteger_source_positions_without_retiring_ticket(self):
        config = EndpointConfig.from_dict({"url": "ws://127.0.0.1:8766/v2/stream", "routes": [
            {"direction": "incoming", "source_id": "synthetic-in-a", "sink_id": "synthetic-out-a",
             "mode": "Translated"},
            {"direction": "outgoing", "source_id": "synthetic-in-b", "sink_id": "synthetic-out-b",
             "mode": "Original"}]})
        endpoint = Endpoint(config, backend=InventoryOnly(), clock=lambda: 100.02)
        try:
            endpoint.network_ready()
            route = endpoint.routes["incoming"]
            epoch = route.session.epoch
            endpoint.captured("incoming", np.zeros((960, 2), dtype=np.float32), 100., epoch)
            endpoint.outbound.get_nowait()
            endpoint.receive_control(dict(type="segment", direction="incoming", epoch=epoch,
                source_start_frame=0, source_frames=960, source_rate=48000, source_channels=2,
                capture_monotonic=100., speech_onset_monotonic=100.))
            request = route.requests[0]
            for kind in ("segment_end", "dropped"):
                for bad in (False, 0.0, [], {}, -1, 2**63) + ((None,) if kind == "segment_end" else ()):
                    with self.subTest(kind=kind, bad=bad):
                        with self.assertRaises(ValueError):
                            endpoint.receive_control(dict(type=kind, direction="incoming",
                                epoch=epoch, source_start_frame=bad))
                        self.assertIs(route.requests[0], request)
                        self.assertTrue(route.session.is_current(request))
            endpoint.receive_control(dict(type="dropped", direction="incoming",
                epoch=epoch, source_start_frame=None))
            self.assertTrue(route.session.is_current(request))
            endpoint.receive_control(dict(type="segment_end", direction="incoming",
                epoch=epoch, source_start_frame=960))
            self.assertTrue(route.session.is_current(request))
            endpoint.receive_control(dict(type="segment_end", direction="incoming",
                epoch=epoch, source_start_frame=0))
            self.assertNotIn(0, route.requests)
            self.assertFalse(route.session.is_current(request))
        finally:
            endpoint.stop()

    def test_future_or_invalid_long_span_remains_protocol_error(self):
        value = history()
        invalid = ((0, 374401, 4), (86400, 288001, 4), (0, 48000*30+1, 4),
                   (0, True, 4), (False, 288001, 4), (-1, 288001, 4),
                   (0, 288001, True), (2**63-10, 288001, 4), (0, 288001, 5))
        for start, count, epoch in invalid:
            with self.subTest(start=start, count=count, epoch=epoch):
                with self.assertRaises(ValueError) as caught:
                    value.extract(start, count, epoch=epoch, sequence=0, onset=100.)
                self.assertNotIsInstance(caught.exception, SourceExpiredError)

    def test_six_seconds_still_roundtrips_and_future_end_is_checked_first(self):
        value = history()
        frame = value.extract(86400, 288000, epoch=4, sequence=0, onset=101.8)
        self.assertEqual(frame.duration_s, 6.)
        with self.assertRaisesRegex(ValueError, "future samples") as caught:
            value.extract(0, 400000, epoch=4, sequence=0, onset=100.)
        self.assertNotIsInstance(caught.exception, SourceExpiredError)


if __name__ == "__main__":
    unittest.main()
