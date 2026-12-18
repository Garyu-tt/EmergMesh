"""Local synthetic codec tests; these do not verify the user's real audio path."""
import math
import os
from pathlib import Path
import runpy
import struct
import tempfile
import unittest
from unittest import mock

from labs.voice_translation import opus


def signal(frames, channels):
    values = []
    for i in range(frames * opus.FRAME_SAMPLES):
        t = i / opus.SAMPLE_RATE
        for channel in range(channels):
            frequency = 430 if channel == 0 else 1090
            sample = 9500 * math.sin(2 * math.pi * frequency * t)
            sample += 1800 * math.sin(2 * math.pi * (frequency * 2.3) * t)
            values.append(round(sample))
    return struct.pack(f"<{len(values)}h", *values)


class OptionalCodecTests(unittest.TestCase):
    def test_explicit_native_library_requires_an_absolute_existing_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "explicit-opus-library.dll"
            path.write_bytes(b"mock-only; never loaded")
            library = mock.Mock()
            with mock.patch.dict(os.environ, {"EMERGMESH_OPUS_LIBRARY": str(path)}), \
                    mock.patch.object(opus, "find_library") as find, \
                    mock.patch.object(opus.C, "CDLL", return_value=library) as load:
                self.assertIs(opus._load_library(), library)
                load.assert_called_once_with(str(path.resolve()))
                find.assert_not_called()
            for value in ("relative/opus.dll", str(Path(tmp) / "missing.dll"), tmp):
                with self.subTest(path=value), \
                        mock.patch.dict(os.environ, {"EMERGMESH_OPUS_LIBRARY": value}), \
                        mock.patch.object(opus.C, "CDLL") as load:
                    with self.assertRaises(opus.OpusUnavailable):
                        opus._load_library()
                    load.assert_not_called()

    def test_import_neither_loads_nor_searches_for_native_library(self):
        with mock.patch("ctypes.CDLL") as load, mock.patch("ctypes.util.find_library") as find:
            runpy.run_path(str(Path(opus.__file__).resolve()), run_name="opus_import_test")
        load.assert_not_called()
        find.assert_not_called()

    def test_missing_library_is_explicit_and_never_installs_or_falls_back(self):
        with mock.patch.object(opus, "find_library", return_value=None):
            self.assertFalse(opus.probe()["available"])
            with self.assertRaises(opus.OpusUnavailable):
                opus.OpusEncoder()
            with self.assertRaises(opus.OpusUnavailable):
                opus.OpusDecoder()

    def test_invalid_configuration_rejected_before_native_load(self):
        with mock.patch.object(opus, "_load_library") as load:
            for value in (0, 3, -1, True, 1.0, "1"):
                with self.subTest(channels=value):
                    with self.assertRaises(ValueError):
                        opus.OpusEncoder(channels=value)
                    with self.assertRaises(ValueError):
                        opus.OpusDecoder(channels=value)
            for value in (0, 64000, 128000.0, True, "128000"):
                with self.subTest(bitrate=value), self.assertRaises(ValueError):
                    opus.OpusEncoder(bitrate=value)
        load.assert_not_called()


class RealLibopusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.capability = opus.probe()
        if not cls.capability["available"]:
            raise unittest.SkipTest(cls.capability["error"])

    def test_real_mono_stereo_roundtrip_preserves_signal_and_channel_separation(self):
        for channels in (1, 2):
            with self.subTest(channels=channels):
                source = signal(35, channels)
                with opus.OpusEncoder(channels) as encoder, opus.OpusDecoder(channels) as decoder:
                    self.assertEqual(encoder.bitrate, {1: 128000, 2: 192000}[channels])
                    self.assertGreaterEqual(encoder.lookahead_samples, 0)
                    self.assertLess(encoder.lookahead_samples, opus.FRAME_SAMPLES * 2)
                    self.assertEqual(encoder.algorithmic_delay_ms,
                                     encoder.lookahead_samples / opus.SAMPLE_RATE * 1000)
                    packets, decoded = [], []
                    for start in range(0, len(source), encoder.pcm_bytes):
                        packet = encoder.encode(source[start:start + encoder.pcm_bytes])
                        self.assertTrue(0 < len(packet) <= opus.MAX_PACKET_BYTES)
                        packets.append(packet)
                        pcm = decoder.decode(packet)
                        self.assertEqual(len(pcm), encoder.pcm_bytes)
                        decoded.append(pcm)
                    self.assertLess(sum(map(len, packets)), len(source) // 3)
                    rendered = b"".join(decoded)
                    self.assertNotEqual(rendered, source)  # Actual lossy codec, not passthrough.
                    original = struct.unpack(f"<{len(source) // 2}h", source)
                    recovered = struct.unpack(f"<{len(rendered) // 2}h", rendered)
                    delay = encoder.lookahead_samples
                    for channel in range(channels):
                        # Query delay; do not hard-code it or mistake packetization
                        # for zero latency. Skip two startup frames for this tone check.
                        positions = range(2 * opus.FRAME_SAMPLES,
                                          len(original) // channels - delay)
                        pairs = [(original[i * channels + channel],
                                  recovered[(i + delay) * channels + channel]) for i in positions]
                        energy = sum(x * x for x, _ in pairs)
                        error = sum((x - y) ** 2 for x, y in pairs)
                        self.assertLess(error / energy, 0.02,
                                        "high-quality encode/decode signal unexpectedly degraded")

    def test_encoder_bounded_pcm_and_closed_lifecycle(self):
        encoder = opus.OpusEncoder()
        try:
            for payload in (b"", b"\0" * 1918, b"\0" * 1922, bytearray(1920), None):
                with self.subTest(payload_type=type(payload)), self.assertRaises(ValueError):
                    encoder.encode(payload)
            self.assertTrue(encoder.encode(b"\0" * encoder.pcm_bytes))
        finally:
            encoder.close()
        encoder.close()
        self.assertTrue(encoder.closed)
        with self.assertRaisesRegex(opus.OpusError, "closed"):
            encoder.encode(b"\0" * encoder.pcm_bytes)
        with self.assertRaisesRegex(opus.OpusError, "closed"):
            encoder.reset()

    def test_inbound_size_and_duration_checked_before_decode(self):
        with opus.OpusEncoder() as encoder, opus.OpusDecoder() as decoder:
            packet = encoder.encode(signal(1, 1))
            # Opus packet code 1 describes two equal frames: 40 ms here.
            forty_ms = bytes([(packet[0] & 0xFC) | 1]) + packet[1:]
            with mock.patch.object(decoder._lib, "opus_decode") as native_decode:
                for payload in (b"", b"\xff", b"\0" * (opus.MAX_PACKET_BYTES + 1),
                                forty_ms, bytearray(packet), None):
                    with self.subTest(payload_type=type(payload)), self.assertRaises(opus.InvalidOpusPacket):
                        decoder.decode(payload)
                native_decode.assert_not_called()
            self.assertEqual(len(decoder.decode(packet)), 1920)

    def test_reset_restores_history_without_recreating_stream_for_each_frame(self):
        frame = signal(1, 2)
        with opus.OpusEncoder(2) as encoder, opus.OpusDecoder(2) as decoder:
            first = encoder.encode(frame)
            first_pcm = decoder.decode(first)
            for _ in range(5):
                decoder.decode(encoder.encode(frame))
            encoder.reset()
            decoder.reset()
            self.assertEqual(encoder.encode(frame), first)
            self.assertEqual(decoder.decode(first), first_pcm)

    def test_closed_decoder_does_not_call_native_state(self):
        with opus.OpusEncoder() as encoder:
            packet = encoder.encode(signal(1, 1))
        decoder = opus.OpusDecoder()
        decoder.close()
        decoder.close()
        self.assertTrue(decoder.closed)
        with self.assertRaisesRegex(opus.OpusError, "closed"):
            decoder.decode(packet)
        with self.assertRaisesRegex(opus.OpusError, "closed"):
            decoder.reset()


if __name__ == "__main__":
    unittest.main()
