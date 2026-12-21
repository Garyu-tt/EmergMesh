import unittest

from labs.voice_translation.audio import PCMFrame, SAMPLE_RATES
from labs.voice_translation.protocol import AudioPacket, HEADER, MAX_JSON, MAX_CONTROL_DEPTH, decode_control, decode_packet, encode_packet, validate_config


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

    def test_wire_duration_boundary_all_native_formats(self):
        for rate in sorted(SAMPLE_RATES):
            for channels in (1, 2):
                for rendered in (False, True):
                    with self.subTest(rate=rate, channels=channels, rendered=rendered):
                        frames = rate * 120 // 1000
                        sample = b"\x01\x80" * channels
                        start = 2**63 - 2 - frames
                        pcm = PCMFrame(sample * frames, rate, channels, 2**32-1,
                                       12.5, start, 12.5)
                        packet = AudioPacket("incoming", 2**32-1, pcm, rendered, frames)
                        raw = encode_packet(packet)
                        self.assertEqual(decode_packet(raw), packet)
                        longer = PCMFrame(sample * (frames + 1), rate, channels,
                                          2**32-1, 12.5, start, 12.5)
                        with self.assertRaisesRegex(ValueError, "120 ms"):
                            encode_packet(AudioPacket("incoming", 2**32-1, longer,
                                                      rendered, frames))
                        with self.assertRaisesRegex(ValueError, "frame duration"):
                            decode_packet(raw + sample)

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

    def test_control_requires_unicode_scalar_strings_and_keys(self):
        for raw in (r'{"x":"\ud800"}', r'{"x":"\udfff"}',
                    r'{"x":[{"\ud800":0}]}', r'{"\udfff":0}',
                    r'{"x":"\ud800A"}', r'{"x":"\udfff\ud800"}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "Unicode"):
                decode_control(raw)
        valid = {"😀": ["Київ", "😀", "\\ud800"]}
        import json
        for ascii_only in (False, True):
            self.assertEqual(decode_control(json.dumps(valid, ensure_ascii=ascii_only)), valid)

    def test_control_duplicate_keys_after_unicode_unescaping(self):
        for raw in (r'{"x":1,"\u0078":2}',
                    r'{"nested":[{"😀":1,"\ud83d\ude00":2}]}',
                    r'{"nested":{"К":1,"\u041a":2}}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "duplicate"):
                decode_control(raw)
        self.assertEqual(decode_control(r'{"x":1,"nested":{"\u0078":2}}'),
                         {"x": 1, "nested": {"x": 2}})

    def test_control_utf8_byte_limit_not_character_limit(self):
        for char in ("a", "К", "😀"):
            unit = len(char.encode("utf-8"))
            remaining = MAX_JSON - len('{"x":""}')
            payload = char * (remaining // unit) + "a" * (remaining % unit)
            raw = '{"x":"' + payload + '"}'
            with self.subTest(char=char):
                self.assertEqual(len(raw.encode("utf-8")), MAX_JSON)
                self.assertEqual(decode_control(raw), {"x": payload})
                too_large = '{"x":"' + payload + 'a"}'
                self.assertEqual(len(too_large.encode("utf-8")), MAX_JSON + 1)
                with self.assertRaisesRegex(ValueError, "oversized"):
                    decode_control(too_large)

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
