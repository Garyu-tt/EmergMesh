import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, MAX_CONTROL_DEPTH, decode_control, decode_packet, encode_packet, validate_config


class ProtocolTests(unittest.TestCase):
    def frame(self):
        return PCMFrame(bytes(1920), 48000, 1, 7, 12.5, 9600, 12.505)

    def test_roundtrip_preserves_origin_clock_and_pcm(self):
        packet = AudioPacket("outgoing", 19, self.frame(), True, 32000)
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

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

    def test_control_rejects_overflowed_json_numbers_at_any_depth(self):
        for raw in ('{"x":1e999}', '{"x":-1e999}',
                    '{"x":[{"value":1e309}]}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "nonfinite JSON"):
                decode_control(raw)
        self.assertEqual(decode_control('{"x":1e308,"y":-1e308,"z":1e-999}'),
                         {"x": 1e308, "y": -1e308, "z": 0.0})

    def test_control_refuses_excessive_nesting_as_protocol_error(self):
        raw = '{"x":' + '[' * 1500 + '0' + ']' * 1500 + '}'
        with self.assertRaises(ValueError):
            decode_control(raw)
        self.assertEqual(decode_control('{"x":[[0]]}'), {"x": [[0]]})
        for arrays, accepted in ((MAX_CONTROL_DEPTH - 1, True), (MAX_CONTROL_DEPTH, False)):
            raw = '{"x":' + '[' * arrays + '0' + ']' * arrays + '}'
            if accepted:
                self.assertIsInstance(decode_control(raw), dict)
            else:
                with self.assertRaisesRegex(ValueError, "nesting"):
                    decode_control(raw)


if __name__ == "__main__":
    unittest.main()
