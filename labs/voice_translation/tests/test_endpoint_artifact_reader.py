"""Bounded recorded-WAV regression tests; no devices, speech or network."""
from __future__ import annotations

from pathlib import Path
import struct
import tempfile
import unittest
import wave

import numpy as np

from labs.voice_translation.audio import MAX_FRAME_SECONDS, PCMFrame, decode_pcm
from labs.voice_translation.endpoint_acceptance import MAX_PASS_SECONDS, RATE, read_wav_samples
from labs.voice_translation.protocol import AudioPacket, HEADER, decode_packet, encode_packet


class RecordedArtifactTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / 'synthetic_recording.wav'

    def write_wav(self, pcm, *, rate=RATE, channels=2, width=2):
        with wave.open(str(self.path), 'wb') as wav:
            wav.setnchannels(channels)
            wav.setsampwidth(width)
            wav.setframerate(rate)
            wav.writeframes(pcm)

    def test_recordings_over_thirty_seconds_through_sixty_preserve_every_sample(self):
        pattern = np.array([[-32768, 32767], [0, -1], [1, 12000], [-7000, 7]], dtype='<i2')
        for frames in (RATE * 30 + 1, round(RATE * 46.4), RATE * MAX_PASS_SECONDS):
            with self.subTest(frames=frames):
                samples = np.resize(pattern, (frames, 2))
                self.write_wav(samples.tobytes())
                decoded = read_wav_samples(self.path)
                self.assertEqual(decoded.shape, (frames, 2))
                self.assertEqual(decoded.dtype, np.float32)
                np.testing.assert_array_equal(decoded, samples.astype(np.float32) / 32768.0)
                # The late tail must survive; no crop at the old 30s boundary.
                np.testing.assert_array_equal(decoded[-2:], samples[-2:].astype(np.float32) / 32768.0)

    def test_short_recording_matches_the_unchanged_frame_decoder(self):
        pcm = np.arange(960 * 2, dtype='<i2').tobytes()
        self.write_wav(pcm)
        np.testing.assert_array_equal(read_wav_samples(self.path), decode_pcm(pcm, RATE, 2))

    def test_invalid_rate_channels_sample_width_and_empty_recording_are_rejected(self):
        for options in ({'rate': 16000}, {'channels': 1}, {'width': 1}, {'width': 3}, {'width': 4}):
            with self.subTest(options=options):
                self.write_wav(bytes(120), **options)
                with self.assertRaises(ValueError):
                    read_wav_samples(self.path)
        self.write_wav(b'')
        with self.assertRaises(ValueError):
            read_wav_samples(self.path)

    def test_non_pcm_format_and_truncated_header_are_rejected(self):
        self.write_wav(bytes(400))
        raw = bytearray(self.path.read_bytes())
        self.assertEqual(raw[12:16], b'fmt ')
        struct.pack_into('<H', raw, 20, 3)  # IEEE float is not this PCM16 artifact format.
        self.path.write_bytes(raw)
        with self.assertRaises(ValueError):
            read_wav_samples(self.path)
        self.path.write_bytes(bytes(raw[:20]))
        with self.assertRaises(ValueError):
            read_wav_samples(self.path)

    def test_truncated_pcm_is_not_accepted_as_a_shorter_recording(self):
        self.write_wav(bytes(48000 * 4))
        raw = self.path.read_bytes()
        for removed in (1, 4, 1920):
            with self.subTest(removed=removed):
                self.path.write_bytes(raw[:-removed])
                with self.assertRaises(ValueError):
                    read_wav_samples(self.path)

    def test_incomplete_frame_in_declared_data_chunk_is_rejected(self):
        self.write_wav(bytes(400))
        raw = bytearray(self.path.read_bytes())
        self.assertEqual(raw[36:40], b'data')
        struct.pack_into('<I', raw, 4, len(raw) - 8 + 1)
        struct.pack_into('<I', raw, 40, 401)
        raw.append(0)
        self.path.write_bytes(raw)
        with self.assertRaises(ValueError):
            read_wav_samples(self.path)

    def test_recording_over_sixty_seconds_is_rejected(self):
        self.write_wav(bytes((RATE * MAX_PASS_SECONDS + 1) * 4))
        with self.assertRaises(ValueError):
            read_wav_samples(self.path)

    def test_frame_and_wire_bounds_remain_unchanged(self):
        self.assertEqual(MAX_FRAME_SECONDS, 30)
        pcm = bytes((RATE * 30 + 1) * 4)
        with self.assertRaises(ValueError):
            decode_pcm(pcm, RATE, 2)
        with self.assertRaises(ValueError):
            PCMFrame(pcm, RATE, 2, 0, 100.)
        frame = PCMFrame(bytes(960 * 4), RATE, 2, 0, 100.)
        valid = encode_packet(AudioPacket('incoming', 1, frame, True, RATE * 30))
        self.assertEqual(decode_packet(valid).source_frames, RATE * 30)
        with self.assertRaises(ValueError):
            encode_packet(AudioPacket('incoming', 1, frame, True, RATE * 30 + 1))
        fields = list(HEADER.unpack_from(valid))
        fields[8] = RATE * 30 + 1
        oversized_span = HEADER.pack(*fields) + valid[HEADER.size:]
        with self.assertRaises(ValueError):
            decode_packet(oversized_span)
        with self.assertRaises(ValueError):
            encode_packet(AudioPacket('incoming', 1, PCMFrame(bytes(round(RATE * .14) * 4), RATE, 2, 0, 100.)))


if __name__ == '__main__':
    unittest.main()
