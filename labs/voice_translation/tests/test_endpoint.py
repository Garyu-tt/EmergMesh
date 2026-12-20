"""Synthetic endpoint/device faults and real local WS; never hardware evidence."""
import asyncio
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import numpy as np
from aiohttp import WSMsgType, web
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.backends import AudioPart
from labs.voice_translation.endpoint import (
    CaptureHistory, Endpoint, EndpointConfig, RouteConfig, validate_routes, validate_url,
)
from labs.voice_translation.protocol import AudioPacket
from labs.voice_translation.transport_codec import WireCodec
from labs.voice_translation.worker import create_app


TOKEN = "synthetic-test-token-never-a-real-secret-0000"


class FakeDevices:
    """Only tests inject this backend; production uses SoundcardBackend."""
    def __init__(self):
        self.opens, self.closes, self.audio = [], [], []
        self.played = threading.Event()
        self.closed = threading.Event()
        self.block_play = None
        self.realtime_play = False

    def inventory(self):
        return {"inputs": [
            {"id": "source-a", "name": "Synthetic microphone", "channels": 2, "is_loopback": False},
            {"id": "source-b", "name": "Synthetic microphone B", "channels": 2, "is_loopback": False},
            {"id": "loop-a", "name": "Synthetic loopback", "channels": 2, "is_loopback": True}],
            "outputs": [
            {"id": "sink-a", "name": "Synthetic output", "channels": 2},
            {"id": "sink-b", "name": "Synthetic output B", "channels": 2},
            {"id": "loop-a", "name": "Synthetic loopback source", "channels": 2}]}

    @contextmanager
    def player(self, sink_id, rate):
        owner = threading.get_ident()
        self.opens.append((sink_id, rate, owner))
        parent = self
        class Player:
            def play(self, samples):
                if threading.get_ident() != owner:
                    raise AssertionError("player used on a different thread")
                parent.audio.append(np.array(samples, copy=True))
                parent.played.set()
                if parent.block_play is not None:
                    parent.block_play.wait(2)
                if parent.realtime_play:
                    time.sleep(len(samples) / rate)
        try:
            yield Player()
        finally:
            self.closes.append((sink_id, rate, threading.get_ident()))
            self.closed.set()

    @contextmanager
    def recorder(self, source_id):
        raise AssertionError("these tests never invoke hardware capture")
        yield  # pragma: no cover


def config(mode="Translated", *, url="ws://127.0.0.1:8766/v2/stream", attempts=2, codec="pcm_s16le", ca_file=None):
    return EndpointConfig.from_dict({"url": url, "reconnect_attempts": attempts, "codec": codec, "ca_file": ca_file,
                                    "routes": [{"direction": "incoming", "source_id": "source-a",
                                                "sink_id": "sink-a", "source_lang": "ru",
                                                "target_lang": "en", "mode": mode}]})


def raw_samples():
    t = np.arange(960) / 48000
    return np.column_stack((0.1 * np.sin(2 * np.pi * 1000 * t), 0.1 * np.sin(2 * np.pi * 12000 * t)))


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.devices = FakeDevices()
        self.now = [100.9]
        self.endpoint = Endpoint(config(), backend=self.devices, clock=lambda: self.now[0])

    def tearDown(self):
        self.endpoint.stop()
        self.endpoint.join()

    def capture(self, packets=10):
        route = self.endpoint.routes["incoming"]
        epoch = route.session.epoch
        for i in range(packets):
            self.endpoint.captured("incoming", raw_samples(), 100 + i * 0.02, epoch)
        return epoch

    def segment(self, epoch, *, start=0, count=9600):
        self.endpoint.receive_control(dict(type="segment", direction="incoming", epoch=epoch,
                                           source_start_frame=start, source_frames=count,
                                           source_rate=48000, source_channels=2,
                                           capture_monotonic=100 + start / 48000,
                                           speech_onset_monotonic=100 + start / 48000))

    def output(self, epoch, *, seq=0, rate=24000):
        frame = PCMFrame(bytes(rate // 50 * 2), rate, 1, seq, 100.0, 0, 100.0)
        return AudioPacket("incoming", epoch, frame, True, 9600)

    def test_dropped_control_revokes_partial_output_but_end_preserves_it(self):
        self.endpoint.network_ready()
        route = self.endpoint.routes["incoming"]
        epoch = self.capture()
        self.segment(epoch, start=0, count=4800)
        self.segment(epoch, start=4800, count=4800)
        first = route.requests[0]
        second = route.requests[4800]
        frame = PCMFrame(bytes(960), 24000, 1, 0, 100.0, 0)
        self.assertTrue(route.session.accept_output(first, frame))
        detached = route.session.pop_playback()
        self.assertTrue(route.session.accept_output(first, PCMFrame(bytes(960), 24000, 1, 1, 100.0, 0)))
        self.assertTrue(route.session.accept_output(second, frame))
        self.endpoint.receive_control(dict(type="dropped", direction="incoming", epoch=epoch,
                                           source_start_frame=0, code="tts_frontend_rejected"))
        self.endpoint.receive_control(dict(type="segment_end", direction="incoming", epoch=epoch,
                                           source_start_frame=4800))
        self.assertFalse(route.session.permit_playback(detached))
        self.assertEqual(route.session.snapshot()["pending_requests"], 0)
        self.assertEqual(route.requests, {})
        playback = route.session.pop_playback()
        self.assertEqual(playback.request_id, second.request_id)
        self.assertTrue(route.session.permit_playback(playback))
        self.assertIsNone(route.session.pop_playback())

    def test_terminal_control_ignores_noninteger_epoch(self):
        self.endpoint.network_ready()
        route = self.endpoint.routes["incoming"]
        epoch = self.capture()
        self.segment(epoch)
        ticket = route.requests[0]
        self.assertTrue(self.endpoint.receive_audio(self.output(epoch)))
        for kind in ("dropped", "segment_end"):
            for invalid in (float(epoch), True, False, None, str(epoch), epoch - 1):
                with self.subTest(kind=kind, epoch=invalid):
                    self.endpoint.receive_control(dict(type=kind, direction="incoming",
                        epoch=invalid, source_start_frame=0))
                    self.assertIs(route.requests[0], ticket)
                    self.assertTrue(route.session.is_current(ticket))
        self.endpoint.receive_control(dict(type="segment_end", direction="incoming",
            epoch=epoch, source_start_frame=0))
        self.assertEqual(route.requests, {})
        self.assertTrue(route.session.permit_playback(route.session.pop_playback()))

    def test_terminal_control_requires_exact_source_index(self):
        self.endpoint.network_ready()
        route = self.endpoint.routes["incoming"]
        epoch = self.capture()
        self.segment(epoch)
        ticket = route.requests[0]
        self.assertTrue(self.endpoint.receive_audio(self.output(epoch)))
        for kind in ("dropped", "segment_end"):
            for invalid in (False, 0.0, [], {}, -1):
                with self.subTest(kind=kind, index=invalid):
                    with self.assertRaises(ValueError):
                        self.endpoint.receive_control(dict(type=kind, direction="incoming",
                            epoch=epoch, source_start_frame=invalid))
                    self.assertIs(route.requests[0], ticket)
                    self.assertTrue(route.session.is_current(ticket))
        self.endpoint.receive_control(dict(type="dropped", direction="incoming",
            epoch=epoch, source_start_frame=None))
        self.assertIs(route.requests[0], ticket)
        self.endpoint.receive_control(dict(type="segment_end", direction="incoming",
            epoch=epoch, source_start_frame=0))
        self.assertEqual(route.requests, {})
        self.assertTrue(route.session.permit_playback(route.session.pop_playback()))

    def test_exact_device_ids_and_loop_prevention(self):
        with self.assertRaises(ValueError):
            validate_routes((RouteConfig("incoming", "Synthetic microphone", "sink-a"),), self.devices.inventory())
        with self.assertRaises(ValueError):
            validate_routes((RouteConfig("incoming", "loop-a", "loop-a"),), self.devices.inventory())
        with self.assertRaises(ValueError):
            validate_routes((RouteConfig("incoming", "loop-a", "sink-a"),
                             RouteConfig("outgoing", "source-b", "loop-a")), self.devices.inventory())
        with self.assertRaises(ValueError):
            validate_routes((RouteConfig("incoming", "source-a", "sink-a"),
                             RouteConfig("outgoing", "source-b", "sink-a")), self.devices.inventory())

    def test_raw_capture_does_not_consume_request_capacity(self):
        self.endpoint.network_ready()
        self.capture(40)
        snapshot = self.endpoint.routes["incoming"].session.snapshot()
        self.assertEqual(snapshot["pending_requests"], 0)
        self.assertEqual(snapshot["request_drops"], 0)
        self.assertEqual(self.endpoint.outbound.qsize(), 40)

    def test_capture_clock_anchors_once_and_uses_sample_counter(self):
        self.endpoint.network_ready()
        route = self.endpoint.routes["incoming"]
        epoch = route.session.epoch
        for i in range(10):
            returned_estimate = 100.0 if i == 0 else 100 + i * .02 + (.004 if i % 2 else -.003)
            self.endpoint.captured("incoming", raw_samples(), returned_estimate, epoch)
        for i, frame in enumerate(route.history.frames):
            self.assertEqual(frame.capture_monotonic, 100 + i * 960 / 48000)
        self.segment(epoch)
        self.assertEqual(route.requests[0].frame.capture_monotonic, 100.0)

    def test_unhashable_control_direction_does_not_touch_pending_ticket(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        self.segment(epoch)
        route = self.endpoint.routes["incoming"]
        ticket = route.requests[0]
        for direction in ([], {}, ["incoming"], {"direction": "incoming"}):
            with self.subTest(direction=direction):
                self.endpoint.receive_control(dict(type="dropped", direction=direction,
                                                   epoch=epoch, source_start_frame=0))
                self.assertIs(route.requests[0], ticket)
                self.assertTrue(route.session.is_current(ticket))
        self.endpoint.receive_control(dict(type="segment_end", direction="incoming",
                                           epoch=epoch, source_start_frame=0))
        self.assertNotIn(0, route.requests)

    def test_segment_requires_integer_source_format(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        route = self.endpoint.routes["incoming"]
        event = dict(type="segment", direction="incoming", epoch=epoch,
                     source_start_frame=0, source_frames=9600,
                     source_rate=48000, source_channels=2,
                     capture_monotonic=100.0, speech_onset_monotonic=100.0)
        for field, invalid in (("source_rate", 48000.0), ("source_channels", 2.0)):
            with self.subTest(field=field):
                with self.assertRaises(ValueError):
                    self.endpoint.receive_control(dict(event, **{field: invalid}))
                self.assertEqual(route.requests, {})
                self.assertEqual(route.last_segment_start, -1)
                self.assertEqual(route.segment_sequence, 0)
        self.endpoint.receive_control(event)
        self.assertIn(0, route.requests)

    def test_segment_ticket_uses_retained_source_and_native_tts_rate(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        self.segment(epoch)
        route = self.endpoint.routes["incoming"]
        self.assertEqual(route.session.snapshot()["pending_requests"], 1)
        self.assertEqual(route.requests[0].frame.pcm, encode_pcm(raw_samples()) * 10)
        self.assertTrue(self.endpoint.receive_audio(self.output(epoch)))
        output = route.session.pop_playback()
        self.assertEqual(output.frame.sample_rate, 24000)
        self.assertEqual(output.frame.frames, 480)
        self.endpoint.receive_control(dict(type="segment_end", direction="incoming", epoch=epoch, source_start_frame=0))
        self.assertEqual(route.session.snapshot()["pending_requests"], 0)

    def test_forged_remote_span_or_timestamp_is_rejected(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        with self.assertRaises(ValueError):
            self.segment(epoch, count=9601)
        event = dict(type="segment", direction="incoming", epoch=epoch, source_start_frame=0,
                     source_frames=9600, source_rate=48000, source_channels=2,
                     capture_monotonic=900, speech_onset_monotonic=100)
        with self.assertRaises(ValueError):
            self.endpoint.receive_control(event)
        self.segment(epoch)
        with self.assertRaises(ValueError):
            self.segment(epoch)
        packet = self.output(epoch)
        with self.assertRaises(ValueError):
            self.endpoint.receive_audio(AudioPacket("incoming", epoch, packet.frame, True, 9599))

    def test_invalid_numeric_timestamps_do_not_consume_segment(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        route = self.endpoint.routes["incoming"]
        event = dict(type="segment", direction="incoming", epoch=epoch,
                     source_start_frame=0, source_frames=9600, source_rate=48000,
                     source_channels=2, capture_monotonic=100,
                     speech_onset_monotonic=100)
        for field in ("capture_monotonic", "speech_onset_monotonic"):
            for bad in (10**400, -(10**400), float("nan"), float("inf"), True):
                with self.subTest(field=field, bad=bad):
                    with self.assertRaises(ValueError):
                        self.endpoint.receive_control(dict(event, **{field: bad}))
                    self.assertEqual(route.requests, {})
                    self.assertEqual(route.last_segment_start, -1)
        self.endpoint.receive_control(event)
        self.assertIn(0, route.requests)

    def test_mode_change_cancels_old_output_and_history(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        self.segment(epoch)
        self.endpoint.set_mode("incoming", "Muted")
        self.assertFalse(self.endpoint.receive_audio(self.output(epoch)))
        route = self.endpoint.routes["incoming"]
        self.assertEqual(route.history.total_frames, 0)
        self.assertEqual(route.requests, {})
        self.assertIsNone(route.session.pop_playback())

    def test_original_continues_without_server_and_is_bit_exact(self):
        self.endpoint.set_mode("incoming", "Original")
        self.endpoint.network_lost("test-disconnect")
        route = self.endpoint.routes["incoming"]
        source = raw_samples()
        self.endpoint.captured("incoming", source, 100.8, route.session.epoch)
        output = route.session.pop_playback()
        self.assertEqual(output.frame.pcm, encode_pcm(source))
        self.assertEqual(output.frame.sample_rate, 48000)
        self.assertFalse(output.translated)
        self.assertTrue(self.endpoint.outbound.empty())
        self.endpoint.set_mode("incoming", "Translated")
        self.endpoint.captured("incoming", source, 100.82, route.session.epoch)
        self.assertIsNone(route.session.pop_playback())

    def test_output_thread_preserves_tts_rate_and_labels_only_estimate(self):
        self.endpoint.network_ready()
        epoch = self.capture()
        self.segment(epoch)
        self.endpoint.receive_audio(self.output(epoch))
        thread = threading.Thread(target=self.endpoint._play, args=("incoming",), daemon=True)
        self.endpoint.threads.append(thread)
        thread.start()
        self.assertTrue(self.devices.played.wait(1))
        self.endpoint.set_mode("incoming", "Muted")
        self.assertTrue(self.devices.closed.wait(1))
        self.assertEqual(self.devices.opens[0][1], 24000)
        self.assertEqual(self.devices.opens[0][2], self.devices.closes[0][2])
        self.assertEqual(self.devices.audio[0].shape, (480, 2))
        snapshot = self.endpoint.snapshot()
        self.assertFalse(snapshot["actual_dac_observed"])
        self.assertIsNone(snapshot["onset_to_playback_ms"])
        self.assertTrue(all(m["onset_to_playback_ms"] is None for m in snapshot["metrics"]))
        self.assertEqual(snapshot["routes"]["incoming"]["playback_acknowledgements"], 0)

    def test_mute_returns_while_device_call_is_blocked_then_owner_closes(self):
        self.devices.block_play = threading.Event()
        self.endpoint.set_mode("incoming", "Original")
        route = self.endpoint.routes["incoming"]
        self.endpoint.captured("incoming", raw_samples(), 100.8, route.session.epoch)
        thread = threading.Thread(target=self.endpoint._play, args=("incoming",), daemon=True)
        self.endpoint.threads.append(thread)
        thread.start()
        self.assertTrue(self.devices.played.wait(1))
        self.endpoint.set_mode("incoming", "Muted")
        self.assertEqual(route.session.mode, "Muted")
        self.assertFalse(self.devices.closed.is_set())
        self.devices.block_play.set()
        self.assertTrue(self.devices.closed.wait(1))
        self.assertEqual(self.devices.opens[0][2], self.devices.closes[0][2])

    def test_capture_queue_overflow_invalidates_without_replay(self):
        self.endpoint.network_ready()
        self.capture(51)
        route = self.endpoint.routes["incoming"]
        self.assertFalse(route.session.connected)
        self.assertEqual(route.history.total_frames, 0)
        self.assertTrue(self.endpoint.outbound.empty())
        self.assertTrue(self.endpoint.network.force_reconnect.is_set())

    def test_slow_asr_result_expires_without_disconnecting_other_direction(self):
        two_way = EndpointConfig.from_dict({"url": "ws://127.0.0.1:8766/v2/stream", "routes": [
            {"direction": "incoming", "source_id": "source-a", "sink_id": "sink-a", "mode": "Translated"},
            {"direction": "outgoing", "source_id": "source-b", "sink_id": "sink-b", "mode": "Original"}]})
        endpoint = Endpoint(two_way, backend=self.devices, clock=lambda: 107.0)
        try:
            endpoint.network_ready()
            route = endpoint.routes["incoming"]
            epoch = route.session.epoch
            other_epoch = endpoint.routes["outgoing"].session.epoch
            for i in range(351):
                endpoint.captured("incoming", raw_samples(), 100 + i * .02, epoch)
                endpoint.outbound.get_nowait()
            endpoint.receive_control(dict(type="segment", direction="incoming", epoch=epoch,
                                           source_start_frame=0, source_frames=48000, source_rate=48000,
                                           source_channels=2, capture_monotonic=100, speech_onset_monotonic=100))
            self.assertTrue(route.session.connected)
            self.assertEqual(route.session.epoch, epoch)
            self.assertEqual(endpoint.routes["outgoing"].session.epoch, other_epoch)
            self.assertEqual(endpoint.routes["outgoing"].session.mode, "Original")
            self.assertFalse(endpoint.network.force_reconnect.is_set())
            self.assertEqual(route.session.snapshot()["pending_requests"], 0)
            self.assertEqual(endpoint.snapshot()["events"][-1]["reason"], "source_history_expired")
            with self.assertRaises(ValueError):
                endpoint.receive_control(dict(type="segment", direction="incoming", epoch=epoch,
                                               source_start_frame=351 * 960, source_frames=960,
                                               source_rate=48000, source_channels=2,
                                               capture_monotonic=108, speech_onset_monotonic=108))
        finally:
            endpoint.stop()

    def test_missing_token_never_opens_audio_or_changes_selection(self):
        with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": ""}):
            asyncio.run(self.endpoint.network.run())
        self.assertEqual(self.endpoint.network.state, "missing_token")
        self.assertEqual(self.devices.opens, [])
        self.assertEqual(self.endpoint.routes["incoming"].session.mode, "Translated")


class HistoryAndConfigTests(unittest.TestCase):
    def test_six_second_history_prunes_and_rejects_old_spans(self):
        history = CaptureHistory()
        history.reset(9)
        pcm = encode_pcm(raw_samples())
        for i in range(301):
            history.append(PCMFrame(pcm, 48000, 2, i, 100 + i * .02, i * 960), 9)
        self.assertEqual(history.total_frames, 6 * 48000)
        with self.assertRaises(ValueError):
            history.extract(0, 960, epoch=9, sequence=0, onset=100)
        result = history.extract(960, 1000, epoch=9, sequence=0, onset=100.02)
        self.assertEqual(result.frames, 1000)
        self.assertEqual(result.pcm, pcm + pcm[:40 * 4])
        with self.assertRaises(ValueError):
            history.extract(960, 960, epoch=8, sequence=0, onset=100.02)

    def test_config_uses_token_environment_and_rejects_unsafe_urls(self):
        self.assertEqual(validate_url("ws://127.0.0.1:8766"), "ws://127.0.0.1:8766/v2/stream")
        self.assertEqual(validate_url("wss://worker.example/v2/stream"), "wss://worker.example/v2/stream")
        for url in ("ws://10.1.1.1:8766", "wss://user:password@worker.example", "wss://worker.example/?token=secret",
                    "wss://worker.example/#secret", "file:///tmp/worker", "wss://worker.example:70000"):
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    validate_url(url)
        with self.assertRaises(ValueError):
            EndpointConfig.from_dict({"url": "ws://localhost", "token": "secret", "routes": []})
        with self.assertRaises(ValueError):
            config("Mixed")

    def test_config_rejects_oversized_start_age(self):
        raw = {"url": "ws://localhost", "routes": [
            {"direction": "incoming", "source_id": "source-a", "sink_id": "sink-a"}]}
        for age in (10**400, -(10**400), float("nan"), float("inf"), True, 0, 7):
            with self.subTest(age=age), self.assertRaises(ValueError):
                EndpointConfig.from_dict(dict(raw, max_start_age_s=age))
        self.assertEqual(EndpointConfig.from_dict(dict(raw, max_start_age_s=6)).max_start_age_s, 6)

    def test_codec_selection_is_explicit_and_unambiguous(self):
        self.assertEqual(config().codec, "pcm_s16le")
        self.assertEqual(config(codec="opus").codec, "opus")
        selected = EndpointConfig.from_dict({"url": "ws://localhost?codec=opus", "routes": [
            {"direction": "incoming", "source_id": "source-a", "sink_id": "sink-a"}]})
        self.assertEqual(selected.codec, "opus")
        self.assertEqual(selected.url, "ws://localhost/v2/stream?codec=opus")
        with self.assertRaises(ValueError):
            config(url="ws://localhost?codec=opus", codec="pcm_s16le")
        with self.assertRaises(ValueError):
            config(codec="aac")
        for suffix in ("codec=opus&codec=pcm_s16le", "codec=opus&token=x", "codec=", "codec=aac"):
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                validate_url("ws://localhost?" + suffix)

    def test_ca_path_must_be_explicit_absolute_existing_file(self):
        self.assertIsNone(config().ca_file)
        for path in ("", "private-ca.pem", "/not/an/existing/r02-test-ca.pem", 17):
            with self.subTest(path=path), self.assertRaises(ValueError):
                config(ca_file=path)
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                config(ca_file=directory)
            ca = Path(directory) / "test-ca.pem"
            ca.write_text("invalid PEM is checked by the TLS loader", encoding="ascii")
            self.assertEqual(config(ca_file=str(ca)).ca_file, str(ca.resolve()))


class SyntheticPipeline:
    def capabilities(self):
        return {"tts": {"en": {"streaming": "synthetic-test-only"}}, "translation_pairs": ["ru:en"]}

    def prepare(self, frame, source, target):
        return {"source_text": "SYNTHETIC TEST", "translated_text": "SYNTHETIC TEST", "prosody": {}}

    def synthesize(self, prepared):
        yield AudioPart(bytes(960), 24000)


class SyntheticNativeRatePipeline(SyntheticPipeline):
    def synthesize(self, prepared):
        t = np.arange(480) / 24000
        yield AudioPart(encode_pcm(.12 * np.sin(2 * np.pi * 1000 * t)), 24000)


class SyntheticLongPipeline(SyntheticPipeline):
    def __init__(self):
        self.pcm = encode_pcm(.12 * np.sin(2 * np.pi * 1000 * np.arange(24000) / 24000))

    def synthesize(self, prepared):
        yield AudioPart(self.pcm, 24000)


class EndpointNetworkTests(unittest.IsolatedAsyncioTestCase):
    async def test_paced_burst_tts_plays_complete_beyond_client_queue_capacity(self):
        pipeline = SyntheticLongPipeline()
        server = TestServer(create_app(pipeline, TOKEN))
        await server.start_server()
        url = str(server.make_url("/v2/stream")).replace("http:", "ws:")
        devices = FakeDevices()
        devices.realtime_play = True
        endpoint = Endpoint(config(url=url), backend=devices, clock=lambda: 100.9)
        player = threading.Thread(target=endpoint._play, args=("incoming",), daemon=True)
        endpoint.threads.append(player)
        player.start()
        task = None
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                task = asyncio.create_task(endpoint.network.run())
                deadline = asyncio.get_running_loop().time() + 2
                while endpoint.network.state != "connected" and asyncio.get_running_loop().time() < deadline:
                    await asyncio.sleep(.01)
                self.assertEqual(endpoint.network.state, "connected")
                route = endpoint.routes["incoming"]
                epoch = route.session.epoch
                for i in range(60):
                    endpoint.captured("incoming", raw_samples(), 100 + i * .02, epoch)
                    await asyncio.sleep(.003)
                deadline = asyncio.get_running_loop().time() + 3
                while sum(len(chunk) for chunk in devices.audio) < 24000 and asyncio.get_running_loop().time() < deadline:
                    await asyncio.sleep(.01)
                self.assertEqual(sum(len(chunk) for chunk in devices.audio), 24000, endpoint.snapshot())
                self.assertEqual(encode_pcm(np.concatenate(devices.audio)[:, 0]), pipeline.pcm)
                self.assertEqual(route.session.snapshot()["playback_drops"], 0)
                self.assertEqual(route.session.epoch, epoch)
                self.assertEqual(len(devices.opens), 1)
                endpoint.stop()
                await asyncio.wait_for(task, 2)
        finally:
            endpoint.stop()
            endpoint.join()
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await server.close()

    async def test_invalid_ca_data_fails_closed_before_connecting(self):
        with tempfile.TemporaryDirectory() as directory:
            ca = Path(directory) / "invalid.pem"
            ca.write_text("not a CA certificate", encoding="ascii")
            endpoint = Endpoint(config(ca_file=str(ca)), backend=FakeDevices())
            try:
                with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                    await endpoint.network.run()
                self.assertEqual(endpoint.network.state, "invalid_tls_configuration")
                self.assertFalse(endpoint.routes["incoming"].session.connected)
                self.assertEqual(endpoint.backend.opens, [])
            finally:
                endpoint.stop()

    async def test_private_ca_wss_requires_trust_and_matching_server_identity(self):
        openssl = shutil.which("openssl")
        if openssl is None:
            self.skipTest("openssl is required only to generate an ephemeral test certificate")
        loop = asyncio.get_running_loop()
        previous_handler = loop.get_exception_handler()
        def expected_tls_reset(loop, context):
            # The two deliberately rejected certificates close the server's
            # handshake. Suppress only that expected test-fixture noise.
            if (context.get("message") == "Error on transport creation for incoming connection"
                    and isinstance(context.get("exception"), ConnectionResetError)):
                return
            if previous_handler is not None:
                previous_handler(loop, context)
            else:
                loop.default_exception_handler(context)
        loop.set_exception_handler(expected_tls_reset)
        self.addCleanup(loop.set_exception_handler, previous_handler)
        with tempfile.TemporaryDirectory() as directory:
            ca, key = Path(directory) / "test-ca.pem", Path(directory) / "test-key.pem"
            subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                "-keyout", str(key), "-out", str(ca), "-subj", "/CN=EmergMesh synthetic WSS test",
                "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE"],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=10)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(ca, key)
            server = TestServer(create_app(SyntheticPipeline(), TOKEN))
            await server.start_server(ssl=context)
            url = str(server.make_url("/v2/stream")).replace("https:", "wss:")
            try:
                with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                    # The self-signed private CA is neither in default trust nor
                    # valid for the DNS name localhost. Neither case may pass.
                    for target, selected_ca in ((url, None), (url.replace("127.0.0.1", "localhost"), str(ca))):
                        endpoint = Endpoint(config("Muted", url=target, ca_file=selected_ca, attempts=1), backend=FakeDevices())
                        try:
                            await asyncio.wait_for(endpoint.network.run(), 3)
                            self.assertEqual(endpoint.network.state, "retry_exhausted")
                            self.assertFalse(endpoint.routes["incoming"].session.connected)
                            self.assertTrue(any(e.get("error_type") == "ClientConnectorCertificateError"
                                                for e in endpoint.events), endpoint.snapshot())
                        finally:
                            endpoint.stop()
                    endpoint = Endpoint(config("Muted", url=url, ca_file=str(ca)), backend=FakeDevices())
                    task = asyncio.create_task(endpoint.network.run())
                    try:
                        deadline = asyncio.get_running_loop().time() + 2
                        while endpoint.network.state != "connected" and asyncio.get_running_loop().time() < deadline:
                            await asyncio.sleep(.01)
                        self.assertEqual(endpoint.network.state, "connected", endpoint.snapshot())
                        self.assertEqual(endpoint.routes["incoming"].session.mode, "Muted")
                        self.assertEqual(endpoint.backend.opens, [])
                        endpoint.stop()
                        await asyncio.wait_for(task, 2)
                    finally:
                        endpoint.stop()
                        if not task.done():
                            task.cancel()
                            await asyncio.gather(task, return_exceptions=True)
            finally:
                await server.close()

    def require_opus(self, native_rate=False):
        try:
            if native_rate:
                import soxr  # noqa: F401
            from labs.voice_translation.opus import OpusEncoder
            with OpusEncoder(2):
                pass
        except (ImportError, RuntimeError) as error:
            self.skipTest(f"optional libopus/soxr unavailable: {type(error).__name__}")

    async def test_old_opus_packets_after_mute_do_not_poison_new_epoch(self):
        self.require_opus()
        controls, stored = asyncio.Queue(), asyncio.Event()
        async def handler(request):
            self.assertEqual(request.query.get("codec"), "opus")
            ws = web.WebSocketResponse(compress=False)
            await ws.prepare(request)
            await ws.send_json(dict(type="ready", version=2, codec="opus"))
            stale, enabled = [], False
            with WireCodec("opus") as wire:
                async for message in ws:
                    if message.type == WSMsgType.TEXT:
                        value = json.loads(message.data)
                        epoch, enabled = value["epoch"], value["enabled"]
                        wire.reset("incoming", epoch)
                        if not enabled:
                            for data in stale:
                                await ws.send_bytes(data)
                        await controls.put((epoch, enabled))
                    elif message.type == WSMsgType.BINARY and enabled:
                        captured = wire.decode(message.data)
                        source = captured.frame
                        rendered = AudioPacket("incoming", captured.epoch,
                            PCMFrame(bytes(1920), 48000, 1, 0, source.capture_monotonic,
                                     source.source_start_frame, source.capture_monotonic), True, source.frames)
                        packets = wire.encode(rendered) + wire.flush("incoming", captured.epoch)
                        if not stored.is_set():
                            stale.extend(packets)
                            stored.set()
                        else:
                            await ws.send_json(dict(type="segment", direction="incoming", epoch=captured.epoch,
                                source_start_frame=source.source_start_frame, source_frames=source.frames,
                                source_rate=48000, source_channels=2, capture_monotonic=source.capture_monotonic,
                                speech_onset_monotonic=source.capture_monotonic))
                            for data in packets:
                                await ws.send_bytes(data)
                            await ws.send_json(dict(type="segment_end", direction="incoming", epoch=captured.epoch,
                                                   source_start_frame=source.source_start_frame))
            return ws
        app = web.Application()
        app.router.add_get("/v2/stream", handler)
        server = TestServer(app)
        await server.start_server()
        url = str(server.make_url("/v2/stream")).replace("http:", "ws:")
        endpoint = Endpoint(config(url=url, codec="opus"), backend=FakeDevices(), clock=lambda: 100.9)
        task = None
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                task = asyncio.create_task(endpoint.network.run())
                old_epoch, enabled = await asyncio.wait_for(controls.get(), 2)
                self.assertTrue(enabled)
                endpoint.captured("incoming", raw_samples(), 100, old_epoch)
                await asyncio.wait_for(stored.wait(), 2)
                endpoint.set_mode("incoming", "Muted")
                mute_epoch, enabled = await asyncio.wait_for(controls.get(), 2)
                self.assertFalse(enabled)
                self.assertGreater(mute_epoch, old_epoch)
                endpoint.set_mode("incoming", "Translated")
                new_epoch, enabled = await asyncio.wait_for(controls.get(), 2)
                self.assertTrue(enabled)
                self.assertGreater(new_epoch, mute_epoch)
                endpoint.captured("incoming", raw_samples(), 100, new_epoch)
                deadline = asyncio.get_running_loop().time() + 2
                while (not any(e["event"] == "segment_end" for e in endpoint.events)
                       and asyncio.get_running_loop().time() < deadline):
                    await asyncio.sleep(.01)
                route = endpoint.routes["incoming"]
                outputs = []
                while (output := route.session.pop_playback()) is not None:
                    outputs.append(output)
                self.assertEqual(sum(output.frame.frames for output in outputs), 960, endpoint.snapshot())
                self.assertEqual({output.epoch for output in outputs}, {new_epoch})
                self.assertEqual(route.session.epoch, new_epoch)
                self.assertFalse(any(e["event"] == "network_attempt_failed" for e in endpoint.events))
                endpoint.stop()
                await asyncio.wait_for(task, 2)
        finally:
            endpoint.stop()
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await server.close()

    async def test_real_opus_ws_repacketizes_capture_and_drains_native_rate_tts(self):
        # Optional codec integration test; no substitute codec and no models.
        self.require_opus(native_rate=True)
        # Pin the source-clock fixture to two 1.2 s windows. Production may
        # change its default segmentation without changing this invariant.
        server = TestServer(create_app(SyntheticNativeRatePipeline(), TOKEN, segment_ms=1200))
        await server.start_server()
        url = str(server.make_url("/v2/stream")).replace("http:", "ws:")
        endpoint = Endpoint(config(url=url, codec="opus"), backend=FakeDevices(), clock=lambda: 103.0)
        task = None
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                task = asyncio.create_task(endpoint.network.run())
                deadline = asyncio.get_running_loop().time() + 2
                while endpoint.network.state != "connected" and asyncio.get_running_loop().time() < deadline:
                    await asyncio.sleep(.01)
                self.assertEqual(endpoint.network.state, "connected")
                route = endpoint.routes["incoming"]
                epoch = route.session.epoch
                # Two complete segments reveal floating-point/source-clock
                # errors that one start-at-zero segment cannot expose.
                for i in range(130):
                    estimate = 100.0 if i == 0 else 100 + i * .02 + (.003 if i % 2 else -.002)
                    endpoint.captured("incoming", raw_samples(), estimate, epoch)
                    await asyncio.sleep(.003)
                deadline = asyncio.get_running_loop().time() + 2
                while (sum(e["event"] == "segment_end" for e in endpoint.events) < 2
                       and asyncio.get_running_loop().time() < deadline):
                    await asyncio.sleep(.01)
                self.assertEqual(sum(e["event"] == "segment_end" for e in endpoint.events), 2, endpoint.snapshot())
                outputs = []
                while (output := route.session.pop_playback()) is not None:
                    outputs.append(output)
                self.assertEqual(sum(output.frame.frames for output in outputs), 1920, endpoint.snapshot())
                self.assertEqual({output.frame.sample_rate for output in outputs}, {48000})
                self.assertEqual({output.frame.source_start_frame for output in outputs}, {0, 57600})
                self.assertTrue(any(np.max(np.abs(output.frame.samples())) > .01 for output in outputs))
                self.assertEqual(route.session.epoch, epoch)
                self.assertFalse(any(e["event"] == "network_attempt_failed" for e in endpoint.events))
                endpoint.set_mode("incoming", "Muted")
                self.assertTrue(all(not route.session.permit_playback(output) for output in outputs))
                endpoint.stop()
                await asyncio.wait_for(task, 2)
        finally:
            endpoint.stop()
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await server.close()

    async def test_stalled_http_upgrade_is_bounded(self):
        released = asyncio.Event()
        async def stalled(reader, writer):
            try:
                await reader.read(4096)
                await released.wait()
            finally:
                writer.close()
                await writer.wait_closed()
        server = await asyncio.start_server(stalled, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        endpoint = Endpoint(config(url=f"ws://127.0.0.1:{port}/v2/stream", attempts=1), backend=FakeDevices())
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}), \
                    patch("labs.voice_translation.endpoint.HANDSHAKE_TIMEOUT", .1):
                await asyncio.wait_for(endpoint.network.run(), 1.5)
            self.assertEqual(endpoint.network.state, "retry_exhausted")
        finally:
            endpoint.stop()
            released.set()
            server.close()
            await server.wait_closed()
            await asyncio.sleep(.02)

    async def test_real_ws_transport_with_synthetic_pipeline_and_capture(self):
        server = TestServer(create_app(SyntheticPipeline(), TOKEN))
        await server.start_server()
        url = str(server.make_url("/v2/stream")).replace("http:", "ws:")
        endpoint = Endpoint(config(url=url), backend=FakeDevices(), clock=lambda: 100.9)
        task = None
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                task = asyncio.create_task(endpoint.network.run())
                deadline = asyncio.get_running_loop().time() + 2
                while endpoint.network.state != "connected" and asyncio.get_running_loop().time() < deadline:
                    await asyncio.sleep(.01)
                self.assertEqual(endpoint.network.state, "connected")
                route = endpoint.routes["incoming"]
                epoch = route.session.epoch
                for i in range(60):
                    endpoint.captured("incoming", raw_samples(), 100 + i * .02, epoch)
                    # Let the real WS sender drain; this is a transport fixture,
                    # not a realtime or microphone latency measurement.
                    await asyncio.sleep(.003)
                deadline = asyncio.get_running_loop().time() + 2
                while route.session.snapshot()["playback_chunks"] == 0 and asyncio.get_running_loop().time() < deadline:
                    await asyncio.sleep(.01)
                output = route.session.pop_playback()
                self.assertIsNotNone(output, endpoint.snapshot())
                self.assertEqual(output.frame.sample_rate, 24000)
                self.assertEqual(output.frame.frames, 480)
                endpoint.set_mode("incoming", "Muted")
                self.assertFalse(route.session.permit_playback(output))
                endpoint.stop()
                await asyncio.wait_for(task, 2)
        finally:
            endpoint.stop()
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await server.close()

    async def test_auth_failure_has_bounded_retries_and_no_raw_fallback(self):
        attempts = []
        async def reject(request):
            attempts.append(True)
            raise web.HTTPUnauthorized()
        app = web.Application()
        app.router.add_get("/v2/stream", reject)
        server = TestServer(app)
        await server.start_server()
        url = str(server.make_url("/v2/stream")).replace("http:", "ws:")
        endpoint = Endpoint(config(url=url, attempts=1), backend=FakeDevices())
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                await asyncio.wait_for(endpoint.network.run(), 2)
            self.assertEqual(len(attempts), 1)
            self.assertEqual(endpoint.network.state, "retry_exhausted")
            self.assertEqual(endpoint.routes["incoming"].session.mode, "Translated")
            self.assertFalse(endpoint.routes["incoming"].session.connected)
        finally:
            endpoint.stop()
            await server.close()

    async def test_redirect_is_refused_before_following(self):
        followed = []
        async def redirect(request):
            raise web.HTTPFound("/other")
        async def other(request):
            followed.append(True)
            return web.Response(text="unexpected")
        app = web.Application()
        app.router.add_get("/v2/stream", redirect)
        app.router.add_get("/other", other)
        server = TestServer(app)
        await server.start_server()
        url = str(server.make_url("/v2/stream")).replace("http:", "ws:")
        endpoint = Endpoint(config(url=url, attempts=1), backend=FakeDevices())
        try:
            with patch.dict(os.environ, {"EMERGMESH_VOICE_TOKEN": TOKEN}):
                await asyncio.wait_for(endpoint.network.run(), 2)
            self.assertEqual(followed, [])
            self.assertEqual(endpoint.network.state, "retry_exhausted")
        finally:
            endpoint.stop()
            await server.close()


if __name__ == "__main__":
    unittest.main()
