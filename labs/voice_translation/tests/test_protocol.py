import unittest

from labs.voice_translation.audio import PCMFrame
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

    def test_wire_source_span_and_capture_clock_boundaries(self):
        from dataclasses import replace
        limit = 48000 * 30
        for direction in ("incoming", "outgoing"):
            for rendered in (False, True):
                for span in (0, 1, limit):
                    with self.subTest(direction=direction, rendered=rendered, span=span):
                        frame = replace(self.frame(), capture_monotonic=0.0,
                                        speech_onset_monotonic=None)
                        packet = AudioPacket(direction, 2**32-1, frame, rendered, span)
                        raw = encode_packet(packet)
                        self.assertEqual(decode_packet(raw), packet)
                        self.assertEqual(HEADER.unpack_from(raw)[-1], -1.0)
                        fields = list(HEADER.unpack_from(raw))
                        for field, bad in ((8, limit+1), (9, -0.5), (9, float("inf")),
                                           (9, float("nan")), (10, -0.5),
                                           (10, -2.0), (10, float("nan")),
                                           (10, float("inf"))):
                            invalid = fields.copy()
                            invalid[field] = bad
                            with self.subTest(field=field, bad=bad), self.assertRaises(ValueError):
                                decode_packet(HEADER.pack(*invalid) + raw[HEADER.size:])
                        for bad in (-1, limit+1, True, 1.0):
                            with self.assertRaisesRegex(ValueError, "source duration"):
                                encode_packet(replace(packet, source_frames=bad))
                        self.assertEqual(decode_packet(raw), packet)

    def test_wire_duration_and_terminal_source_position_at_every_native_rate(self):
        from dataclasses import replace
        from labs.voice_translation.audio import SAMPLE_RATES
        for rate in sorted(SAMPLE_RATES):
            for channels in (1, 2):
                count = rate * 120 // 1000
                width = channels * 2
                pcm = bytes(range(width)) * count
                start = 2**63 - 1 - count
                frame = PCMFrame(pcm, rate, channels, 2**32-1, 0.0, start)
                packet = AudioPacket("incoming", 2**32-1, frame)
                with self.subTest(rate=rate, channels=channels):
                    raw = encode_packet(packet)
                    self.assertEqual(decode_packet(raw), packet)
                    self.assertEqual(len(raw), HEADER.size + count * width)
                    # Test duration alone: move away from the terminal position.
                    ordinary = replace(frame, source_start_frame=0)
                    too_long = PCMFrame(pcm + bytes(width), rate, channels,
                                        ordinary.sequence, ordinary.capture_monotonic)
                    with self.assertRaisesRegex(ValueError, "120 ms"):
                        encode_packet(replace(packet, frame=too_long))
                    ordinary_wire = encode_packet(replace(packet, frame=ordinary))
                    with self.assertRaisesRegex(ValueError, "frame duration"):
                        decode_packet(ordinary_wire + bytes(width))
                    fields = list(HEADER.unpack_from(raw))
                    fields[7] += 1
                    with self.assertRaisesRegex(ValueError, "source sample span"):
                        decode_packet(HEADER.pack(*fields) + pcm)

    def test_wire_epoch_and_sequence_boundaries_are_independent(self):
        from dataclasses import replace
        limit = 2**32 - 1
        for direction in ("incoming", "outgoing"):
            for epoch in (0, limit):
                for sequence in (0, limit):
                    with self.subTest(direction=direction, epoch=epoch, sequence=sequence):
                        frame = replace(self.frame(), sequence=sequence)
                        packet = AudioPacket(direction, epoch, frame)
                        raw = encode_packet(packet)
                        self.assertEqual(HEADER.unpack_from(raw)[5:7], (epoch, sequence))
                        self.assertEqual(decode_packet(raw), packet)
                        for invalid in (-1, limit + 1, True, 1.0, "1", None):
                            with self.assertRaisesRegex(ValueError, "epoch"):
                                encode_packet(replace(packet, epoch=invalid))
                        with self.assertRaisesRegex(ValueError, "sequence"):
                            encode_packet(replace(packet, frame=replace(frame, sequence=limit+1)))
                        for field, invalid in ((1, 2), (2, 2), (3, 0), (3, 3), (4, 7999)):
                            fields = list(HEADER.unpack_from(raw))
                            fields[field] = invalid
                            with self.subTest(field=field, invalid=invalid), self.assertRaises(ValueError):
                                decode_packet(HEADER.pack(*fields) + raw[HEADER.size:])
                        self.assertEqual(decode_packet(raw), packet)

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
