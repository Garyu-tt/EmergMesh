import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, decode_control, decode_packet, encode_packet, validate_config


class ProtocolTests(unittest.TestCase):
    def frame(self):
        return PCMFrame(bytes(1920), 48000, 1, 7, 12.5, 9600, 12.505)

    def test_roundtrip_preserves_origin_clock_and_pcm(self):
        packet = AudioPacket("outgoing", 19, self.frame(), True, 32000)
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_rendered_flag_requires_boolean(self):
        for invalid in (0, 1, 2, -1, "1", None, 1.5):
            with self.subTest(flag=invalid), self.assertRaisesRegex(ValueError, "rendered"):
                encode_packet(AudioPacket("incoming", 0, self.frame(), invalid))
        for flag in (False, True):
            packet = AudioPacket("incoming", 0, self.frame(), flag)
            self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_bad_magic_truncation_and_unaligned_pcm_rejected(self):
        raw = encode_packet(AudioPacket("incoming", 0, self.frame()))
        for bad in (b"", raw[:HEADER.size], b"bad!"+raw[4:], raw[:-1]):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                decode_packet(bad)

    def test_deeply_nested_control_is_protocol_error(self):
        # Within the wire byte limit, but above the JSON parser recursion limit.
        raw = '{"nested":' + '[' * 2000 + '0' + ']' * 2000 + '}'
        with self.assertRaises(ValueError):
            decode_control(raw)
        self.assertEqual(decode_control('{"nested":[[0]]}'), {"nested": [[0]]})
        # Count containers, not scalar values or bracket characters in strings.
        self.assertIn("nested", decode_control('{"nested":' + '[' * 63 + '0' + ']' * 63 + '}'))
        with self.assertRaisesRegex(ValueError, "nesting"):
            decode_control('{"nested":' + '[' * 64 + '0' + ']' * 64 + '}')
        self.assertEqual(decode_control('{"text":"' + '[' * 100 + '"}')["text"], '[' * 100)

    def test_control_rejects_float_overflow_at_any_depth(self):
        for raw in ('{"x":1e999}', '{"x":-1e999}', '{"x":[{"y":1e999}]}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "nonfinite JSON"):
                decode_control(raw)
        self.assertEqual(decode_control('{"x":1e308,"y":-1.25,"z":0.0}'),
                         {"x":1e308,"y":-1.25,"z":0.0})

    def test_control_rejects_unpaired_unicode_surrogates(self):
        for raw in (r'{"x":"\ud800"}', r'{"x":["\udfff"]}',
                    r'{"\ud800":1}', r'{"x":{"\udfff":null}}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "Unicode"):
                decode_control(raw)
        self.assertEqual(decode_control(r'{"x":"\ud83d\ude00","y":"Привіт"}'),
                         {"x": "😀", "y": "Привіт"})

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
