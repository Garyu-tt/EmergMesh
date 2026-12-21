import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, MAX_CONTROL_DEPTH, decode_control, decode_packet, encode_packet, validate_config


class ProtocolTests(unittest.TestCase):
    def frame(self):
        return PCMFrame(bytes(1920), 48000, 1, 7, 12.5, 9600, 12.505)

    def test_roundtrip_preserves_origin_clock_and_pcm(self):
        packet = AudioPacket("outgoing", 19, self.frame(), True, 32000)
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_rendered_role_requires_explicit_boolean(self):
        for invalid in (0, 1, -1, 2, 0.0, 1.0, "0", "1", "false", None, b"1"):
            with self.subTest(value=invalid), self.assertRaises(ValueError):
                encode_packet(AudioPacket("incoming", 0, self.frame(), invalid))
        for role in (False, True):
            with self.subTest(role=role):
                packet = AudioPacket("incoming", 0, self.frame(), role)
                self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_bad_magic_truncation_and_unaligned_pcm_rejected(self):
        raw = encode_packet(AudioPacket("incoming", 0, self.frame()))
        for bad in (b"", raw[:HEADER.size], b"bad!"+raw[4:], raw[:-1]):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                decode_packet(bad)

    def test_control_rejects_exponent_overflow_at_any_depth(self):
        for raw in ('{"x":1e309}', '{"x":-1e309}',
                    '{"x":[1, {"y":1E+999}]}', '{"x":{"y":-1E999}}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                decode_control(raw)
        self.assertEqual(decode_control('{"x":[1e308,-1e308,1e-999,0.5]}'),
                         {"x": [1e308, -1e308, 0.0, 0.5]})

    def test_control_rejects_excessive_json_nesting_as_protocol_error(self):
        for opening, closing in (('[', ']'), ('{"a":', '}')):
            depth = 3000 if opening == '[' else 1100
            raw = '{"x":' + opening * depth + '0' + closing * depth + '}'
            with self.subTest(opening=opening), self.assertRaises(ValueError):
                decode_control(raw)
        for opening, closing in (('[', ']'), ('{"a":', '}')):
            for depth in (MAX_CONTROL_DEPTH - 1, MAX_CONTROL_DEPTH):
                raw = '{"x":' + opening * depth + '0' + closing * depth + '}'
                with self.subTest(opening=opening, depth=depth):
                    if depth == MAX_CONTROL_DEPTH:
                        with self.assertRaises(ValueError):
                            decode_control(raw)
                    else:
                        self.assertIn("x", decode_control(raw))
        self.assertEqual(decode_control('{"x":[{"a":[0]}]}'), {"x": [{"a": [0]}]})

    def test_control_requires_unicode_scalar_strings(self):
        for raw in (r'{"x":"\ud800"}', r'{"x":"\udfff"}',
                    r'{"\ud800":1}', r'{"x":[{"y":"\udc00"}]}',
                    r'{"x":{"\udfff":0}}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                decode_control(raw)
        self.assertEqual(decode_control(r'{"\ud83d\ude00":["\ud83d\ude03","Україна"]}'),
                         {"😀": ["😃", "Україна"]})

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
