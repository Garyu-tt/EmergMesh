"""Expired local tickets must not escalate late packets into protocol failures."""
import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.endpoint import Endpoint, EndpointConfig
from labs.voice_translation.protocol import AudioPacket


class ExpiredTicketTests(unittest.TestCase):
    def test_expired_index_entry_cannot_raise_span_error(self):
        now = [100.1]
        config = EndpointConfig.from_dict({
            "url": "ws://127.0.0.1:8766/v2/stream",
            "routes": [{"direction": "incoming", "source_id": "mic",
                        "sink_id": "speaker", "source_lang": "ru",
                        "target_lang": "en", "mode": "Translated"}],
        })
        class Devices:
            def inventory(self):
                return {"inputs": [{"id": "mic", "channels": 2, "is_loopback": False}],
                        "outputs": [{"id": "speaker", "channels": 2}]}
        endpoint = Endpoint(config, backend=Devices(), clock=lambda: now[0])
        try:
            endpoint.network_ready()
            route = endpoint.routes["incoming"]
            epoch = route.session.epoch
            old = route.session.submit(PCMFrame(bytes(3840), 48000, 2, 0, 100.0, 0))
            self.assertIsNotNone(old)
            route.requests[0] = old
            now[0] = 104.1
            fresh = route.session.submit(PCMFrame(bytes(3840), 48000, 2, 1, 104.0, 960))
            self.assertIsNotNone(fresh)
            route.requests[960] = fresh
            self.assertFalse(route.session.is_current(old))
            late = PCMFrame(bytes(960), 24000, 1, 0, 100.0, 0)
            self.assertFalse(endpoint.receive_audio(AudioPacket("incoming", epoch, late, True, 959)))
            self.assertNotIn(0, route.requests)
            current = PCMFrame(bytes(960), 24000, 1, 0, 104.0, 960)
            with self.assertRaises(ValueError):
                endpoint.receive_audio(AudioPacket("incoming", epoch, current, True, 959))
            self.assertTrue(endpoint.receive_audio(AudioPacket("incoming", epoch, current, True, 960)))
            self.assertEqual(route.session.pop_playback().request_id, fresh.request_id)
            self.assertEqual(route.session.epoch, epoch)
        finally:
            endpoint.stop()
            endpoint.join()


if __name__ == "__main__":
    unittest.main()
