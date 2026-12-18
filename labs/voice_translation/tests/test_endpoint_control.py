"""Exercise the new control adapter against the real, unmodified Endpoint.

Only device inventory is injected. No capture/player/network thread is started.
"""
import json
import unittest

from labs.voice_translation.endpoint import Endpoint, EndpointConfig
from labs.voice_translation.endpoint_control import ControlError, EndpointController, MAX_RESULTS, MAX_VIEWS
from labs.voice_translation.tests.test_endpoint import FakeDevices, raw_samples


class Clock:
    value = 1000.
    def __call__(self):
        return self.value


CAPS = {"voice_identity": {
    "version": 1, "enabled": True, "languages": ["ru", "en"], "identity_required": False,
    "attribution": "operator_configured_single_speaker",
    "speakers": [{"id": "participant-a", "directions": ["incoming"]},
                 {"id": "participant-b", "directions": ["outgoing"]}],
}}


class EndpointControlTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        config = EndpointConfig.from_dict({"url": "ws://127.0.0.1:8766/v2/stream",
            "token_env": "SYNTHETIC_PRIVATE_TOKEN_ENV", "routes": [
                {"direction": "incoming", "source_id": "source-a", "sink_id": "sink-a",
                 "source_lang": "ru", "target_lang": "en", "mode": "Muted", "identity_required": True},
                {"direction": "outgoing", "source_id": "source-b", "sink_id": "sink-b",
                 "source_lang": "en", "target_lang": "ru", "mode": "Original"}]})
        self.endpoint = Endpoint(config, backend=FakeDevices(), clock=self.clock)
        self.endpoint.network_ready(capabilities=CAPS)
        self.controller = EndpointController(self.endpoint, clock=self.clock)
        self.serial = 0

    def tearDown(self):
        self.endpoint.stop()
        self.endpoint.join()

    def command(self, operation="set_mode", *, view=None, direction="incoming", **fields):
        self.serial += 1
        view = view or self.controller.view()
        return {"version": 1, "controller_id": view["controller_id"], "command_id": f"{self.serial:032x}",
                "view_id": view["view_id"], "expected_epoch": view["routes"][direction]["epoch"],
                "direction": direction, "operation": operation, **fields}

    def grant(self):
        return self.controller.apply(self.command("grant_voice", speaker_id="participant-a",
                                                 single_speaker_confirmed=True))

    def test_real_mode_controls_preserve_other_direction_and_native_flush(self):
        other = self.endpoint.routes["outgoing"]
        unchanged = other.session.epoch
        before = self.endpoint.routes["incoming"].flush_generation
        response = self.controller.apply(self.command(mode="Original"))
        self.assertEqual(self.endpoint.routes["incoming"].session.mode, "Original")
        self.assertGreater(self.endpoint.routes["incoming"].flush_generation, before)
        self.assertEqual((other.session.mode, other.session.epoch), ("Original", unchanged))
        self.assertEqual(response["result"], "applied_locally")
        self.assertFalse(response["remote_completion_confirmed"])
        self.assertFalse(self.endpoint.started)
        self.assertEqual(self.endpoint.threads, [])

    def test_grant_reuses_native_boundary_and_does_not_repeat_on_retry(self):
        route = self.endpoint.routes["incoming"]
        self.endpoint.set_mode("incoming", "Translated")
        self.endpoint.captured("incoming", raw_samples(), self.clock(), route.session.epoch)
        previous_epoch = route.session.epoch
        command = self.command("grant_voice", speaker_id="participant-a", single_speaker_confirmed=True)
        first = self.controller.apply(command)
        self.assertGreater(route.session.epoch, previous_epoch)
        self.assertEqual(route.history.total_frames, 0)
        grant_id, epoch = route.voice_binding["grant_id"], route.session.epoch
        self.clock.value += 10  # Accepted-command retry remains inert after view expiry.
        second = self.controller.apply(command)
        self.assertTrue(second["replayed"])
        self.assertEqual((route.voice_binding["grant_id"], route.session.epoch), (grant_id, epoch))
        self.assertFalse(first["remote_completion_confirmed"])
        self.assertEqual(first["state"]["routes"]["incoming"]["voice_state"], "enrolling")

    def test_permission_and_single_speaker_confirmation_cannot_be_supplied_as_evidence(self):
        with self.assertRaises(ControlError):
            self.controller.apply(self.command("grant_voice", speaker_id="participant-a", single_speaker_confirmed=False))
        for field in ("token", "permission_file", "voice_path", "proof", "url"):
            command = self.command("grant_voice", speaker_id="participant-a", single_speaker_confirmed=True)
            command[field] = "PRIVATE_SYNTHETIC_VALUE"
            with self.subTest(field=field), self.assertRaises(ControlError):
                self.controller.apply(command)
        with self.assertRaises(ControlError):
            self.controller.apply(self.command("grant_voice", speaker_id="participant-b", single_speaker_confirmed=True))
        self.assertIsNone(self.endpoint.routes["incoming"].voice_binding)

    def test_stale_epoch_or_expired_view_cannot_activate_a_route(self):
        view = self.controller.view()
        self.endpoint.network_lost("synthetic reconnect")
        self.endpoint.network_ready(capabilities=CAPS)
        with self.assertRaises(ControlError) as error:
            self.controller.apply(self.command(view=view, mode="Translated"))
        self.assertEqual(error.exception.code, "stale_endpoint_view")
        view = self.controller.view()
        self.clock.value += 3.01
        with self.assertRaises(ControlError):
            self.controller.apply(self.command(view=view, mode="Original"))
        self.assertEqual(self.endpoint.routes["incoming"].session.mode, "Muted")

    def test_explicit_mute_and_withdrawal_work_without_fresh_view_on_same_instance(self):
        self.grant()
        previous = self.controller.view()
        self.clock.value += 30
        muted = self.controller.apply(self.command(view=previous, mode="Muted"))
        self.assertEqual(muted["state"]["routes"]["incoming"]["mode"], "Muted")
        self.assertFalse(self.endpoint.routes["incoming"].permission_revoked)
        revoked = self.controller.apply(self.command("revoke_voice", view=previous, speaker_id="participant-a"))
        self.assertTrue(self.endpoint.routes["incoming"].permission_revoked)
        self.assertEqual(revoked["state"]["routes"]["incoming"]["withdrawal_status"], "pending_server_ack")
        self.assertEqual(revoked["state"]["routes"]["outgoing"]["mode"], "Original")

    def test_withdrawal_ack_is_per_direction_and_not_claimed_at_button_press(self):
        self.grant()
        response = self.controller.apply(self.command("revoke_voice", speaker_id="participant-a"))
        self.assertFalse(response["remote_completion_confirmed"])
        pending = self.endpoint.pending_voice_revocations()[0]
        self.endpoint.receive_control({"type": "voice_status", "state": "revoked", "direction": "incoming",
            "epoch": pending["epoch"], "speaker_id": "participant-a"})
        # A separate pending withdrawal must not change incoming's observed ACK.
        self.endpoint.revoke_voice("outgoing", "participant-b")
        rows = self.controller.view()["routes"]
        self.assertEqual(rows["incoming"]["withdrawal_status"], "server_confirmed_or_reported")
        self.assertEqual(rows["outgoing"]["withdrawal_status"], "pending_server_ack")

    def test_same_command_id_cannot_be_rebound_to_another_payload_or_instance(self):
        command = self.command(mode="Original")
        self.controller.apply(command)
        with self.assertRaises(ControlError):
            self.controller.apply({**command, "mode": "Translated"})
        other = EndpointController(self.endpoint, clock=self.clock)
        with self.assertRaises(ControlError):
            other.apply(command)

    def test_view_contains_no_device_identifiers_credentials_paths_events_or_audio(self):
        self.endpoint.report("synthetic_private_detail", token="SECRET_FIXTURE", transcript="PRIVATE_TRANSCRIPT")
        snapshot = self.controller.view()
        serialized = json.dumps(snapshot)
        for forbidden in ("source-a", "sink-b", "SYNTHETIC_PRIVATE_TOKEN_ENV", "SECRET_FIXTURE", "PRIVATE_TRANSCRIPT",
                          "ws://", "voice_path", "events", "metrics"):
            self.assertNotIn(forbidden, serialized)
        self.assertIsNone(snapshot["actual_end_to_end_latency_ms"])
        self.assertFalse(snapshot["voice_similarity_validated"])

    def test_malformed_control_fields_fail_as_fixed_codes_and_caches_are_bounded(self):
        valid = self.command(mode="Muted")
        for key, value in (("direction", []), ("operation", {}), ("mode", []), ("view_id", ["x"] * 10),
                           ("expected_epoch", True), ("expected_epoch", 2**80)):
            with self.subTest(key=key), self.assertRaises(ControlError):
                self.controller.apply({**valid, key: value})
        for _ in range(100):
            self.controller.apply(self.command(mode="Muted"))
        self.assertLessEqual(len(self.controller._views), MAX_VIEWS)
        self.assertLessEqual(len(self.controller._results), MAX_RESULTS)


if __name__ == "__main__":
    unittest.main()
