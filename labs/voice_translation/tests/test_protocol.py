import dataclasses
import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, decode_control, decode_packet, encode_packet, validate_config


class ProtocolTests(unittest.TestCase):
    def frame(self):
        return PCMFrame(bytes(1920), 48000, 1, 7, 12.5, 9600, 12.505)

    def test_roundtrip_preserves_origin_clock_and_pcm(self):
        packet = AudioPacket("outgoing", 19, self.frame(), True, 32000)
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_wire_sequence_epoch_and_source_span_limits_are_independent(self):
        # EMV2 has 32-bit epoch/sequence, but a signed-63-bit source span.
        wire_limit = 2**32 - 1
        source_limit = 2**63 - 1
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    pcm = b"\x01\x80" * (3 * channels)
                    frame = PCMFrame(pcm, rate, channels, wire_limit, 12.5,
                                     source_limit - 3, 12.5)
                    packet = AudioPacket("outgoing", wire_limit, frame, True, 48_000 * 30)
                    raw = encode_packet(packet)
                    self.assertEqual(decode_packet(raw), packet)
                    for invalid in (
                        dataclasses.replace(packet, epoch=wire_limit + 1),
                        dataclasses.replace(packet, frame=dataclasses.replace(
                            frame, sequence=wire_limit + 1)),
                        dataclasses.replace(packet, source_frames=48_000 * 30 + 1),
                    ):
                        with self.assertRaises(ValueError):
                            encode_packet(invalid)
                    # Forge only the relevant header field; retain valid PCM.
                    for field, value in ((7, source_limit - 2),
                                         (8, 48_000 * 30 + 1)):
                        header = list(HEADER.unpack_from(raw))
                        header[field] = value
                        with self.assertRaises(ValueError):
                            decode_packet(HEADER.pack(*header) + pcm)
                    self.assertEqual(decode_packet(raw), packet)

    def test_bad_magic_truncation_and_unaligned_pcm_rejected(self):
        raw = encode_packet(AudioPacket("incoming", 0, self.frame()))
        for bad in (b"", raw[:HEADER.size], b"bad!"+raw[4:], raw[:-1]):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                decode_packet(bad)

    def test_control_rejects_nonfinite_duplicate_and_bool_epoch(self):
        for raw in ('{"epoch":1,"epoch":2}', '{"x":NaN}', '[1]'):
            with self.assertRaises(ValueError):
                decode_control(raw)
        config = dict(type="configure", direction="incoming", epoch=True,
                      source_lang="en", target_lang="uk", enabled=True)
        with self.assertRaises(ValueError):
            validate_config(config)


if __name__ == "__main__":
    unittest.main()
