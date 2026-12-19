"""Control-plane epoch identity; no network stack or audio devices required."""
import unittest

from labs.voice_translation.endpoint import Endpoint, EndpointConfig


class InventoryOnly:
    def inventory(self):
        return {"inputs": [{"id": "mic", "channels": 2, "is_loopback": False}],
                "outputs": [{"id": "sink", "channels": 2}]}


class ControlEpochTests(unittest.TestCase):
    def setUp(self):
        config = EndpointConfig.from_dict({
            "url": "ws://127.0.0.1:8766/v2/stream",
            "routes": [{"direction": "incoming", "source_id": "mic",
                        "sink_id": "sink", "source_lang": "ru", "target_lang": "en",
                        "mode": "Translated", "identity_required": True,
                        "speaker_id": "participant-a"}]})
        self.endpoint = Endpoint(config, backend=InventoryOnly(), clock=lambda: 100.9)
        self.addCleanup(self.endpoint.stop)
        self.endpoint.network_ready(capabilities={"voice_identity": {
            "version": 1, "enabled": True, "languages": ["ru", "en"],
            "identity_required": True, "attribution": "operator_configured_single_speaker",
            "speakers": [{"id": "participant-a", "directions": ["incoming"]}]}})
        self.endpoint.grant_voice("incoming", "participant-a", single_speaker_confirmed=True)
        self.route = self.endpoint.routes["incoming"]
        self.epoch = self.route.session.epoch

    def status(self, state, epoch):
        self.endpoint.receive_control(dict(type="voice_status", direction="incoming",
            state=state, epoch=epoch, speaker_id="participant-a",
            buffered_seconds=6.0, voiced_seconds=3.1))

    def test_numeric_alias_cannot_mark_voice_ready(self):
        self.status("ready", float(self.epoch))
        self.assertEqual(self.route.voice_status["state"], "enrolling")
        self.status("ready", self.epoch)
        self.assertEqual(self.route.voice_status["state"], "ready")

    def test_numeric_alias_cannot_acknowledge_withdrawal(self):
        self.endpoint.revoke_voice("incoming")
        pending = self.endpoint.pending_voice_revocations()
        self.assertEqual(pending[0]["epoch"], self.epoch)
        self.status("revoked", float(self.epoch))
        self.assertEqual(self.endpoint.pending_voice_revocations(), pending)
        self.assertTrue(self.route.permission_revoked)
        self.status("revoked", self.epoch)
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.assertTrue(self.route.permission_revoked)

    def test_unhashable_control_identity_is_ignored(self):
        self.endpoint.revoke_voice("incoming")
        pending = self.endpoint.pending_voice_revocations()
        for bad in ([], {}, ["incoming"]):
            with self.subTest(direction=bad):
                self.endpoint.receive_control(dict(type="voice_status", direction=bad,
                    state="revoked", epoch=self.epoch, speaker_id="participant-a"))
                self.assertEqual(self.endpoint.pending_voice_revocations(), pending)
            with self.subTest(speaker=bad):
                self.endpoint.receive_control(dict(type="voice_status", direction="incoming",
                    state="revoked", epoch=self.epoch, speaker_id=bad))
                self.assertEqual(self.endpoint.pending_voice_revocations(), pending)
        self.status("revoked", self.epoch)
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
