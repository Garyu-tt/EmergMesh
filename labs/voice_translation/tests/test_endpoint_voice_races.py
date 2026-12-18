"""Consent/control races across actual asyncio suspension points.

These are deterministic transport doubles. They open no devices, sockets or
human recordings and cannot establish Windows playback or voice similarity.
"""
import asyncio
import unittest

from labs.voice_translation.endpoint import Endpoint
from labs.voice_translation.transport_codec import WireCodec
from labs.voice_translation.tests.test_endpoint import FakeDevices, raw_samples
from labs.voice_translation.tests.test_endpoint_voice import CAPS, identity_config


class SuspendedConfigureSocket:
    """Suspend exactly the first configure while the operator acts elsewhere."""

    def __init__(self, *, close_on_disabled=False):
        self.closed = False
        self.sent = []
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.finished = asyncio.Event()
        self.first = True
        self.close_on_disabled = close_on_disabled
        self.decoder = WireCodec("pcm_s16le")

    async def send_json(self, value):
        self.sent.append(dict(value))
        if value["type"] == "configure" and self.first:
            self.first = False
            self.entered.set()
            await self.release.wait()
        elif value["type"] == "configure" and self.close_on_disabled and not value["enabled"]:
            self.closed = True
            self.finished.set()

    async def send_bytes(self, data):
        packet = self.decoder.decode(data)
        self.sent.append({"type": "pcm", "epoch": packet.epoch,
                          "source_start_frame": packet.frame.source_start_frame,
                          "frames": packet.frame.frames,
                          "pcm": packet.frame.pcm})
        self.closed = True
        self.finished.set()

    def close(self):
        self.closed = True
        self.release.set()
        self.decoder.close()


class EndpointVoiceRaceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.endpoint = Endpoint(identity_config(), backend=FakeDevices(), clock=lambda: 100.9)
        self.endpoint.network_ready(capabilities=CAPS)
        self.codec = WireCodec("pcm_s16le")
        self.sender = None
        self.socket = None

    async def asyncTearDown(self):
        self.endpoint.stop()
        if self.socket is not None:
            self.socket.close()
        if self.sender is not None:
            self.sender.cancel()
            await asyncio.gather(self.sender, return_exceptions=True)
        self.codec.close()
        self.endpoint.join()

    async def suspend_initial_configure(self, *, close_on_disabled=False):
        self.socket = SuspendedConfigureSocket(close_on_disabled=close_on_disabled)
        self.sender = asyncio.create_task(self.endpoint.network._sender(self.socket, self.codec))
        await asyncio.wait_for(self.socket.entered.wait(), 1)

    async def test_grant_during_await_configure_preserves_first_current_epoch_pcm(self):
        route = self.endpoint.routes["incoming"]
        previous_epoch = route.session.epoch
        await self.suspend_initial_configure()

        # A GUI/capture owner may change the generation during socket backpressure.
        self.endpoint.grant_voice("incoming", "participant-a", single_speaker_confirmed=True)
        epoch = route.session.epoch
        self.assertGreater(epoch, previous_epoch)
        self.assertTrue(self.endpoint.captured("incoming", raw_samples(), 100., epoch))
        expected_pcm = route.history.extract(0, 960, epoch=epoch, sequence=0, onset=100.).pcm
        self.socket.release.set()

        await asyncio.wait_for(self.socket.finished.wait(), 1)
        await asyncio.wait_for(self.sender, 1)
        self.assertEqual([(row["type"], row["epoch"]) for row in self.socket.sent],
                         [("configure", previous_epoch), ("configure", epoch),
                          ("voice_grant", epoch), ("pcm", epoch)])
        packet = self.socket.sent[-1]
        self.assertEqual((packet["source_start_frame"], packet["frames"]), (0, 960))
        self.assertEqual(packet["pcm"], expected_pcm)
        self.assertTrue(self.endpoint.outbound.empty())

    async def test_revoke_during_await_configure_fences_pcm_and_precedes_new_configure(self):
        route = self.endpoint.routes["incoming"]
        self.endpoint.grant_voice("incoming", "participant-a", single_speaker_confirmed=True)
        granted_epoch = route.session.epoch
        self.assertTrue(self.endpoint.captured("incoming", raw_samples(), 100., granted_epoch))
        await self.suspend_initial_configure(close_on_disabled=True)

        self.endpoint.revoke_voice("incoming")
        muted_epoch = route.session.epoch
        self.assertEqual(route.session.mode, "Muted")
        self.assertGreater(muted_epoch, granted_epoch)
        self.assertEqual(route.history.total_frames, 0)
        self.socket.release.set()

        await asyncio.wait_for(self.socket.finished.wait(), 1)
        await asyncio.wait_for(self.sender, 1)
        self.assertEqual([(row["type"], row["epoch"]) for row in self.socket.sent],
                         [("configure", granted_epoch), ("voice_revoke", granted_epoch),
                          ("configure", muted_epoch)])
        self.assertFalse(any(row["type"] in ("pcm", "voice_grant") for row in self.socket.sent))
        pending = self.endpoint.pending_voice_revocations()
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["epoch"], granted_epoch)
        # Sending a withdrawal is not an authenticated acknowledgement.
        self.assertTrue(route.permission_revoked)


if __name__ == "__main__":
    unittest.main()
