import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, decode_control, decode_packet, encode_packet, validate_config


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

    def test_control_rejects_float_overflow_even_in_nested_values(self):
        for raw in ('{"x":1e999}', '{"x":-1e999}',
                    '{"x":[1,{"y":1e309}]}', '{"x":{"y":-1e309}}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "nonfinite JSON"):
                decode_control(raw)
        self.assertEqual(decode_control('{"x":[1.25,-1e308,1e308,0]}'),
                         {"x": [1.25, -1e308, 1e308, 0]})

    def test_control_rejects_excessive_json_nesting_as_value_error(self):
        for opening, closing in (('[', ']'), ('{"x":', '}')):
            depth = 1200
            raw = '{"x":' + opening * depth + '0' + closing * depth + '}'
            self.assertLess(len(raw.encode("utf-8")), 8192)
            with self.subTest(opening=opening), self.assertRaises(ValueError):
                decode_control(raw)
        self.assertEqual(decode_control('{"x":[{"y":0}]}'), {"x": [{"y": 0}]})
        for opening, closing in (('[', ']'), ('{"x":', '}')):
            accepted = '{"x":' + opening * 63 + '0' + closing * 63 + '}'
            decode_control(accepted)
            refused = '{"x":' + opening * 64 + '0' + closing * 64 + '}'
            with self.assertRaisesRegex(ValueError, "nesting"):
                decode_control(refused)
        self.assertEqual(decode_control('{"x":"[[[{{{"}'), {"x": "[[[{{{"})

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
