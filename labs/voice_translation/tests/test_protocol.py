import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, MAX_JSON, decode_control, decode_packet, encode_packet, validate_config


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

    def test_control_utf8_byte_limit_and_escaped_duplicate_keys(self):
        # The limit is bytes on the wire, not Python characters.
        for char in ("a", "é", "€", "😀"):
            with self.subTest(char=char):
                width = len(char.encode("utf-8"))
                count, pad = divmod(MAX_JSON - len('{"x":""}'), width)
                payload = char * count + "a" * pad
                raw = '{"x":"' + payload + '"}'
                self.assertEqual(len(raw.encode("utf-8")), MAX_JSON)
                self.assertEqual(decode_control(raw), {"x": payload})
                with self.assertRaisesRegex(ValueError, "oversized control"):
                    decode_control(raw + " ")
        for raw in (r'{"x":1,"\u0078":2}',
                    r'{"x":[{"y":1,"\u0079":2}]}',
                    r'{"😀":1,"\ud83d\ude00":2}'):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "duplicate control key"):
                decode_control(raw)
        self.assertEqual(decode_control(r'{"x":{"y":1},"y":2}'),
                         {"x": {"y": 1}, "y": 2})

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
