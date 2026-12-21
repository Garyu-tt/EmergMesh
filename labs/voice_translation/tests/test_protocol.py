import json
import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, MAX_CONTROL_DEPTH, MAX_JSON, decode_control, decode_packet, encode_packet, validate_config


class ProtocolTests(unittest.TestCase):
    def frame(self):
        return PCMFrame(bytes(1920), 48000, 1, 7, 12.5, 9600, 12.505)

    def test_roundtrip_preserves_origin_clock_and_pcm(self):
        packet = AudioPacket("outgoing", 19, self.frame(), True, 32000)
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_encode_packet_requires_boolean_rendered_flag(self):
        for flag in (0, 1, 2, -1, 0.5, "1", None):
            with self.subTest(flag=flag), self.assertRaisesRegex(ValueError, "rendered"):
                encode_packet(AudioPacket("incoming", 0, self.frame(), flag))
        for flag in (False, True):
            with self.subTest(flag=flag):
                packet = AudioPacket("incoming", 0, self.frame(), flag)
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

    def test_control_rejects_excessive_nesting_as_value_error(self):
        for opening, closing in (("[", "]"), ('{"x":', "}")):
            for depth in (MAX_CONTROL_DEPTH, 1010):
                raw = '{"x":' + opening * depth + '0' + closing * depth + '}'
                with self.subTest(opening=opening, depth=depth):
                    self.assertLess(len(raw.encode("utf-8")), 8192)
                    with self.assertRaisesRegex(ValueError, "nesting"):
                        decode_control(raw)
            depth = MAX_CONTROL_DEPTH - 1
            raw = '{"x":' + opening * depth + '0' + closing * depth + '}'
            self.assertIn("x", decode_control(raw))
        self.assertEqual(decode_control('{"x":"[[[{{"}'), {"x": "[[[{{"})

    def test_mixed_control_depth_and_utf8_byte_limit(self):
        # Count both kinds of containers, including empty leaves, on each path.
        # Strings that look like structural tokens do not contribute to depth.
        for leaf in ([], {}, 'quote" slash\\ brackets[]{} українська'):
            for depth in (MAX_CONTROL_DEPTH, MAX_CONTROL_DEPTH + 1):
                child = leaf
                containers = int(isinstance(leaf, (list, dict)))
                for index in range(depth - 1 - containers):
                    child = [child] if index % 2 else {"nested": child}
                value = {"shallow": [1, 2], "deep": child}
                raw = json.dumps(value, ensure_ascii=False)
                with self.subTest(leaf=leaf, depth=depth):
                    if depth > MAX_CONTROL_DEPTH:
                        with self.assertRaisesRegex(ValueError, "nesting"):
                            decode_control(raw)
                    else:
                        self.assertEqual(decode_control(raw), value)
                        padding = MAX_JSON - len(raw.encode("utf-8"))
                        self.assertGreater(padding, 0)
                        self.assertEqual(decode_control(raw + " " * padding), value)
                        with self.assertRaisesRegex(ValueError, "oversized"):
                            decode_control(raw + " " * (padding + 1))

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
