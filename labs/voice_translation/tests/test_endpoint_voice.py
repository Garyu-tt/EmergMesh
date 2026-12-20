"""Synthetic consent/control ordering tests; no human voice or device opened."""
import asyncio
import unittest

from labs.voice_translation.endpoint import Endpoint, EndpointConfig
from labs.voice_translation.protocol import AudioPacket
from labs.voice_translation.transport_codec import WireCodec
from labs.voice_translation.tests.test_endpoint import FakeDevices, config, raw_samples


CAPS = {"voice_identity": {
    "version": 1, "enabled": True, "languages": ["ru", "en"],
    "identity_required": True, "attribution": "operator_configured_single_speaker",
    "speakers": [{"id": "participant-a", "directions": ["incoming"]}],
    "enrollment_target_seconds": 6.0, "min_voiced_seconds": 3.0,
    "identity_quality_validated": False,
}}


def identity_config():
    return EndpointConfig.from_dict({"url": "ws://127.0.0.1:8766/v2/stream", "routes": [{
        "direction": "incoming", "source_id": "source-a", "sink_id": "sink-a",
        "source_lang": "ru", "target_lang": "en", "mode": "Translated",
        "identity_required": True, "speaker_id": "participant-a"}]})


class EndpointVoiceTests(unittest.TestCase):
    def setUp(self):
        self.endpoint = Endpoint(identity_config(), backend=FakeDevices(), clock=lambda: 100.9)
        self.endpoint.network_ready(capabilities=CAPS)

    def tearDown(self):
        self.endpoint.stop()
        self.endpoint.join()

    @property
    def route(self):
        return self.endpoint.routes["incoming"]

    def grant(self):
        self.endpoint.grant_voice("incoming", "participant-a", single_speaker_confirmed=True)
        return self.route.session.epoch

    def status(self, state, *, epoch=None, speaker="participant-a"):
        self.endpoint.receive_control({"type": "voice_status", "direction": "incoming",
            "epoch": self.route.session.epoch if epoch is None else epoch, "speaker_id": speaker,
            "state": state, "buffered_seconds": 6.0, "voiced_seconds": 3.1})

    def test_malformed_capabilities_preserve_active_connection(self):
        epoch = self.grant()
        self.status("ready")
        binding = dict(self.route.voice_binding)
        before = self.endpoint.voice_capabilities
        malformed = [[], [1], False, True, 0, 1, "", "voice"]
        malformed += [{"voice_identity": dict(CAPS["voice_identity"], version=v)}
                      for v in (True, False, 1.0, "1", None, 2)]
        for caps in malformed:
            with self.subTest(caps=caps):
                with self.assertRaises(ValueError):
                    self.endpoint.network_ready(capabilities=caps)
                self.assertIs(self.endpoint.voice_capabilities, before)
                self.assertEqual(self.route.session.epoch, epoch)
                self.assertEqual(self.route.voice_binding, binding)
                self.assertEqual(self.route.voice_status["state"], "ready")

    def test_out_of_range_enrollment_duration_keeps_voice_state(self):
        epoch = self.grant()
        self.status("ready")
        before = dict(self.route.voice_status)
        for field in ("buffered_seconds", "voiced_seconds"):
            for bad in (10**400, -(10**400), float("inf"), float("nan"), True, 16):
                with self.subTest(field=field, bad=bad):
                    message = dict(type="voice_status", direction="incoming",
                                   epoch=epoch, speaker_id="participant-a",
                                   state="enrolling", buffered_seconds=6.0,
                                   voiced_seconds=3.0)
                    message[field] = bad
                    with self.assertRaises(ValueError):
                        self.endpoint.receive_control(message)
                    self.assertEqual(self.route.voice_status, before)
                    self.assertEqual(self.route.session.epoch, epoch)
        self.status("ready")
        self.assertEqual(self.route.voice_status, before)

    def test_connection_does_not_grant_or_accept_default_voice(self):
        self.assertIsNone(self.endpoint.pending_voice_grant("incoming", self.route.session.epoch))
        self.assertEqual(self.route.voice_status["state"], "awaiting_consent")
        self.endpoint.captured("incoming", raw_samples(), 100., self.route.session.epoch)
        self.endpoint.receive_control({"type": "segment", "direction": "incoming",
                                       "epoch": self.route.session.epoch})
        self.assertEqual(self.route.requests, {})
        packet = self.endpoint.outbound.get_nowait()
        self.assertFalse(self.endpoint.receive_audio(AudioPacket("incoming", packet.epoch,
                                                                packet.frame, True, 960)))

    def test_explicit_scope_and_single_speaker_are_required(self):
        with self.assertRaises(ValueError):
            self.endpoint.grant_voice("incoming", "participant-a")
        with self.assertRaises(ValueError):
            self.endpoint.grant_voice("incoming", "unknown", single_speaker_confirmed=True)
        self.assertIsNone(self.route.voice_binding)

    def test_grant_resets_source_epoch_before_enrollment(self):
        old_epoch = self.route.session.epoch
        self.endpoint.captured("incoming", raw_samples(), 100., old_epoch)
        epoch = self.grant()
        grant = self.endpoint.pending_voice_grant("incoming", epoch)
        self.assertGreater(epoch, old_epoch)
        self.assertEqual(grant["source_start_frame"], 0)
        self.assertEqual((grant["sample_rate"], grant["channels"], grant["version"]), (48000, 2, 1))
        self.assertEqual(self.route.history.total_frames, 0)
        self.assertFalse(self.endpoint.captured("incoming", raw_samples(), 100.02, old_epoch))
        self.assertFalse(any(key in grant for key in ("permission_ref", "evidence_sha256", "voice_path")))
        self.status("ready", speaker="another-person")
        self.assertEqual(self.route.voice_status["state"], "enrolling")
        self.status("ready")
        self.assertEqual(self.route.voice_status["state"], "ready")

    def test_revoke_flushes_now_and_survives_reconnect_until_ack(self):
        epoch = self.grant()
        self.status("ready")
        self.endpoint.revoke_voice("incoming")
        self.assertEqual(self.route.session.mode, "Muted")
        self.assertEqual(self.route.history.total_frames, 0)
        self.assertIsNone(self.route.voice_binding)
        self.assertEqual(self.endpoint.pending_voice_revocations()[0]["epoch"], epoch)
        self.endpoint.network_lost("synthetic outage")
        self.endpoint.network_ready(capabilities=CAPS)
        self.assertEqual(len(self.endpoint.pending_voice_revocations()), 1)
        self.assertIsNone(self.route.voice_pending)
        with self.assertRaises(RuntimeError):
            self.grant()
        self.status("revoked", epoch=epoch)
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.assertTrue(self.route.permission_revoked)

    def test_malformed_revocation_ack_preserves_pending_withdrawal(self):
        epoch = self.grant()
        self.status("ready")
        self.endpoint.revoke_voice("incoming")
        pending = self.endpoint.pending_voice_revocations()
        self.assertEqual(len(pending), 1)
        for speaker in ([], {}, ["participant-a"], {"id": "participant-a"},
                        None, True, 1):
            with self.subTest(speaker=speaker):
                self.status("revoked", epoch=epoch, speaker=speaker)
                self.assertEqual(self.endpoint.pending_voice_revocations(), pending)
                self.assertEqual(self.route.session.mode, "Muted")
        self.status("revoked", epoch=epoch)
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.assertTrue(self.route.permission_revoked)

    def test_mute_only_resets_profile_and_expiry_fences_output(self):
        self.grant()
        self.status("ready")
        self.endpoint.set_mode("incoming", "Muted")
        self.assertFalse(self.route.permission_revoked)
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.grant()
        self.status("expired")
        self.assertEqual(self.route.session.mode, "Muted")
        self.assertEqual(self.route.voice_status["state"], "expired")

    def test_server_requirement_cannot_be_disabled_by_endpoint_baseline(self):
        endpoint = Endpoint(config(), backend=FakeDevices())
        try:
            endpoint.network_ready(capabilities=CAPS)
            self.assertTrue(endpoint.routes["incoming"].voice_required)
            self.assertIsNone(endpoint.routes["incoming"].voice_pending)
        finally:
            endpoint.stop()

    def test_authority_failure_stops_output_without_claiming_human_withdrawal(self):
        epoch = self.grant()
        self.status("ready")
        self.endpoint.receive_control({"type": "voice_status", "direction": "incoming",
            "epoch": epoch, "speaker_id": "participant-a", "state": "expired",
            "reason": "permission_authority_unavailable"})
        self.assertEqual(self.route.session.mode, "Muted")
        self.assertFalse(self.route.permission_revoked)
        self.assertEqual(self.endpoint.pending_voice_revocations(), ())
        self.assertEqual(self.route.voice_status["reason"], "permission_authority_unavailable")

    def test_piper_or_unsupported_language_cannot_be_given_a_live_profile(self):
        caps = {"voice_identity": dict(CAPS["voice_identity"], enabled=False, languages=[])}
        self.endpoint.network_ready(capabilities=caps)
        with self.assertRaises(ValueError):
            self.grant()
        self.assertIsNone(self.route.voice_binding)


class EndpointVoiceWireTests(unittest.IsolatedAsyncioTestCase):
    async def test_configure_then_grant_precedes_current_pcm(self):
        endpoint = Endpoint(identity_config(), backend=FakeDevices(), clock=lambda: 100.9)
        codec = WireCodec("pcm_s16le")
        class Socket:
            closed = False
            sent = []
            async def send_json(self, value):
                self.sent.append(value["type"])
            async def send_bytes(self, value):
                self.sent.append("pcm")
                self.closed = True
        socket = Socket()
        try:
            endpoint.network_ready(capabilities=CAPS)
            endpoint.grant_voice("incoming", "participant-a", single_speaker_confirmed=True)
            route = endpoint.routes["incoming"]
            endpoint.captured("incoming", raw_samples(), 100., route.session.epoch)
            await asyncio.wait_for(endpoint.network._sender(socket, codec), 2)
            self.assertEqual(socket.sent, ["configure", "voice_grant", "pcm"])
        finally:
            codec.close()
            endpoint.stop()

    async def test_revoke_precedes_new_config_and_is_not_removed_on_send(self):
        endpoint = Endpoint(identity_config(), backend=FakeDevices())
        codec = WireCodec("pcm_s16le")
        class Socket:
            closed = False
            sent = []
            async def send_json(self, value):
                self.sent.append(value["type"])
                if value["type"] == "configure":
                    self.closed = True
        socket = Socket()
        try:
            endpoint.network_ready(capabilities=CAPS)
            endpoint.grant_voice("incoming", "participant-a", single_speaker_confirmed=True)
            endpoint.revoke_voice("incoming")
            await asyncio.wait_for(endpoint.network._sender(socket, codec), 2)
            self.assertEqual(socket.sent, ["voice_revoke", "configure"])
            self.assertEqual(len(endpoint.pending_voice_revocations()), 1)
        finally:
            codec.close()
            endpoint.stop()


if __name__ == "__main__":
    unittest.main()
