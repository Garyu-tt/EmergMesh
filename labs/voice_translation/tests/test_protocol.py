import unittest

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.protocol import AudioPacket, HEADER, decode_control, decode_packet, encode_packet, validate_config


class ProtocolTests(unittest.TestCase):
    def frame(self):
        return PCMFrame(bytes(1920), 48000, 1, 7, 12.5, 9600, 12.505)

    def test_roundtrip_preserves_origin_clock_and_pcm(self):
        packet = AudioPacket("outgoing", 19, self.frame(), True, 32000)
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_emv2_fixed_network_order_fixture(self):
        # Independent literal wire fixture: do not use HEADER to build the oracle.
        pcm = bytes.fromhex("0180ff7f")
        frame = PCMFrame(pcm, 48000, 2, 0x05060708, 1.5,
                         0x0102030405060708, 2.0)
        packet = AudioPacket("outgoing", 0x01020304, frame, True, 0x010203)
        wire = bytes.fromhex(
            "454d5632 01 01 0002 0000bb80 01020304 05060708 "
            "0102030405060708 0000000000010203 "
            "3ff8000000000000 4000000000000000 0180ff7f"
        )
        self.assertEqual(encode_packet(packet), wire)
        self.assertEqual(decode_packet(wire), packet)

    def test_emv2_fixed_capture_fixture_and_invalid_header_fields(self):
        # Literal capture fixture: absent onset is exactly IEEE-754 -1.0.
        wire = bytes.fromhex(
            "454d5632 00 00 0001 00001f40 ffffffff ffffffff "
            "0000000000000000 0000000000000000 "
            "0000000000000000 bff0000000000000 0080"
        )
        packet = AudioPacket("incoming", 0xffffffff,
                             PCMFrame(bytes.fromhex("0080"), 8000, 1,
                                      0xffffffff, 0.0))
        self.assertEqual(encode_packet(packet), wire)
        self.assertEqual(decode_packet(wire), packet)
        # Header offsets are defined by the wire contract, not HEADER.pack.
        for offset, replacement in (
            (4, bytes.fromhex("02")), (5, bytes.fromhex("02")),
            (6, bytes.fromhex("0000")), (8, bytes.fromhex("00001f41")),
            (20, bytes.fromhex("8000000000000000")),
            (28, bytes.fromhex("000000000015f901")),
            (36, bytes.fromhex("7ff8000000000000")),
            (44, bytes.fromhex("bff0000000000001")),
        ):
            with self.subTest(offset=offset, replacement=replacement.hex()):
                malformed = wire[:offset] + replacement + wire[offset + len(replacement):]
                with self.assertRaises(ValueError):
                    decode_packet(malformed)

    def test_emv2_literal_stereo_prefix_and_alignment(self):
        # A packet carries no explicit PCM length. Complete stereo frames
        # remain valid, while a partial frame or header must be refused.
        header = bytes.fromhex(
            "454d5632 00 01 0002 0000bb80 00000002 00000003 "
            "0000000000000004 0000000000000000 "
            "0000000000000000 0000000000000000"
        )
        pcm = bytes.fromhex("0180ff7f 3412cced 00000100")
        wire = header + pcm
        for n in range(len(wire) + 1):
            with self.subTest(prefix=n):
                if n > len(header) and (n - len(header)) % 4 == 0:
                    packet = AudioPacket("outgoing", 2, PCMFrame(
                        pcm[:n - len(header)], 48000, 2, 3, 0.0, 4, 0.0))
                    self.assertEqual(decode_packet(wire[:n]), packet)
                    self.assertEqual(encode_packet(packet), wire[:n])
                else:
                    with self.assertRaises(ValueError):
                        decode_packet(wire[:n])
        for offset in range(4):
            with self.subTest(magic_byte=offset), self.assertRaises(ValueError):
                decode_packet(wire[:offset] + bytes([wire[offset] ^ 1]) +
                              wire[offset + 1:])
        for wrong_type in (bytearray(wire), memoryview(wire), None, wire.hex()):
            with self.subTest(type=type(wrong_type)), self.assertRaises(ValueError):
                decode_packet(wrong_type)

    def test_literal_wire_source_position_and_pcm_extent(self):
        # Two independently bounded extents: the explicit source duration
        # and the PCM frame count implied by the wire payload.
        header = bytes.fromhex(
            "454d5632 00 00 0002 0000bb80 00000001 00000002 "
            "7ffffffffffffffc 0000000000000003 "
            "3ff0000000000000 bff0000000000000"
        )
        pcm = bytes.fromhex("0180ff7f 3412cced 00000100")
        for start_delta in (0, 1, 2, 3):
            start = (2**63 - 4) + start_delta
            for frames in (1, 2, 3):
                for span in (0, 1, 2, 3, 4):
                    wire = (header[:20] + start.to_bytes(8, "big") +
                            span.to_bytes(8, "big") + header[36:] +
                            pcm[:frames * 4])
                    with self.subTest(start_delta=start_delta, frames=frames, span=span):
                        if start + max(frames, span) >= 2**63:
                            with self.assertRaises(ValueError):
                                decode_packet(wire)
                        else:
                            packet = AudioPacket("incoming", 1, PCMFrame(
                                pcm[:frames * 4], 48000, 2, 2, 1.0, start), False, span)
                            self.assertEqual(decode_packet(wire), packet)
                            self.assertEqual(encode_packet(packet), wire)

    def test_literal_clock_bit_patterns_and_onset_order(self):
        # Wire doubles are big-endian. Valid values are ordered here by
        # magnitude, independently of the production timestamp validator.
        import struct
        prefix = bytes.fromhex(
            "454d5632 00 00 0001 00001f40 00000001 00000002 "
            "0000000000000000 0000000000000000"
        )
        valid = ("0000000000000000", "8000000000000000",
                 "0000000000000001", "0010000000000000",
                 "3ff0000000000000", "3ff0000000000001",
                 "7fefffffffffffff")
        invalid = ("8000000000000001", "bfe0000000000000",
                   "7ff0000000000000", "fff0000000000000",
                   "7ff8000000000000", "7ff0000000000001")
        missing = "bff0000000000000"
        for captured in valid + invalid + (missing,):
            for onset in valid + invalid + (missing,):
                cap = struct.unpack("!d", bytes.fromhex(captured))[0]
                start = struct.unpack("!d", bytes.fromhex(onset))[0]
                wire = prefix + bytes.fromhex(captured + onset + "0180")
                # +0 and -0 are numerically equal; all remaining positive
                # bit patterns above are strictly ordered.
                accepted = (captured in valid and
                            (onset == missing or
                             (onset in valid and start >= cap)))
                with self.subTest(captured=captured, onset=onset):
                    if not accepted:
                        with self.assertRaises(ValueError):
                            decode_packet(wire)
                    else:
                        packet = AudioPacket("incoming", 1, PCMFrame(
                            bytes.fromhex("0180"), 8000, 1, 2, cap, 0,
                            None if onset == missing else start))
                        self.assertEqual(decode_packet(wire), packet)
                        # Also preserves the sign bit of an accepted zero.
                        self.assertEqual(encode_packet(packet), wire)
                        self.assertEqual(encode_packet(decode_packet(wire)), wire)

    def test_encoder_rejects_invalid_packet_and_frame_objects(self):
        for packet in (None, {}, object(), AudioPacket("incoming", 1, None),
                       AudioPacket("incoming", 1, {})):
            with self.subTest(packet=packet), self.assertRaises(ValueError):
                encode_packet(packet)
        packet = AudioPacket("incoming", 1, self.frame())
        self.assertEqual(decode_packet(encode_packet(packet)), packet)

    def test_rendered_kind_requires_boolean_before_encoding(self):
        for rendered in (0, 1, 2, -1, 0.5, "0", "1", None):
            with self.subTest(rendered=rendered), self.assertRaises(ValueError):
                encode_packet(AudioPacket("incoming", 1, self.frame(), rendered))
        for rendered in (False, True):
            packet = AudioPacket("incoming", 1, self.frame(), rendered)
            raw = encode_packet(packet)
            self.assertEqual(HEADER.unpack_from(raw)[1], int(rendered))
            self.assertEqual(decode_packet(raw), packet)

    def test_packet_source_span_must_fit_position_domain(self):
        from dataclasses import replace
        frame = replace(self.frame(), source_start_frame=2**63 - 2000)
        for rendered in (False, True):
            good = AudioPacket("incoming", 1, frame, rendered, 1999)
            raw = encode_packet(good)
            self.assertEqual(decode_packet(raw), good)
            for span in (2000, 2001):
                with self.subTest(rendered=rendered, span=span, operation="encode"):
                    with self.assertRaises(ValueError):
                        encode_packet(replace(good, source_frames=span))
                with self.subTest(rendered=rendered, span=span, operation="decode"):
                    fields = list(HEADER.unpack_from(raw))
                    fields[8] = span
                    with self.assertRaises(ValueError):
                        decode_packet(HEADER.pack(*fields) + frame.pcm)

    def test_wire_duration_and_sequence_limits_across_formats(self):
        for rate in (8000, 16000, 22050, 24000, 32000, 44100, 48000):
            for channels in (1, 2):
                with self.subTest(rate=rate, channels=channels):
                    frames = rate * 120 // 1000
                    pcm = bytes(frames * channels * 2)
                    frame = PCMFrame(pcm, rate, channels, 2**32 - 1, 0.0)
                    packet = AudioPacket("incoming", 2**32 - 1, frame)
                    raw = encode_packet(packet)
                    self.assertEqual(decode_packet(raw), packet)
                    self.assertEqual(HEADER.unpack_from(raw)[10], -1.0)
                    with self.assertRaises(ValueError):
                        decode_packet(raw + bytes(channels * 2))
                    too_long = PCMFrame(pcm + bytes(channels * 2), rate,
                                        channels, 0, 0.0)
                    with self.assertRaises(ValueError):
                        encode_packet(AudioPacket("incoming", 0, too_long))
                    over_sequence = PCMFrame(pcm, rate, channels, 2**32, 0.0)
                    with self.assertRaises(ValueError):
                        encode_packet(AudioPacket("incoming", 0, over_sequence))
                    fields = list(HEADER.unpack_from(raw))
                    for bad in (-0.5, float("nan"), float("inf")):
                        fields[10] = bad
                        with self.assertRaises(ValueError):
                            decode_packet(HEADER.pack(*fields) + pcm)
                    fields[10] = 0.0
                    self.assertEqual(decode_packet(HEADER.pack(*fields) + pcm)
                                     .frame.speech_onset_monotonic, 0.0)

    def test_binary_header_fields_and_source_duration_boundaries(self):
        from dataclasses import replace
        frame = self.frame()
        for direction_code, direction in enumerate(("incoming", "outgoing")):
            for rendered in (False, True):
                for span in (0, 1, 48_000 * 30):
                    packet = AudioPacket(direction, 2**32 - 1, frame, rendered, span)
                    raw = encode_packet(packet)
                    self.assertEqual(HEADER.unpack_from(raw),
                                     (b"EMV2", int(rendered), direction_code, 1,
                                      48000, 2**32 - 1, 7, 9600, span, 12.5, 12.505))
                    self.assertEqual(decode_packet(raw), packet)
                for span in (-1, 48_000 * 30 + 1, True, 1.0):
                    with self.subTest(direction=direction, rendered=rendered, span=span):
                        with self.assertRaises(ValueError):
                            encode_packet(replace(packet, source_frames=span))
        raw = encode_packet(AudioPacket("incoming", 1, frame))
        malformed = {
            1: (2, 255), 2: (2, 255), 3: (0, 3, 65535),
            4: (0, 7999, 48001, 2**32 - 1),
            7: (2**63, 2**64 - 1),
            8: (48_000 * 30 + 1, 2**64 - 1),
            9: (-1., float("nan"), float("inf"), -float("inf")),
            10: (-2., -0.5, 12.499, float("nan"), float("inf")),
        }
        for field, values in malformed.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    fields = list(HEADER.unpack_from(raw))
                    fields[field] = value
                    with self.assertRaises(ValueError):
                        decode_packet(HEADER.pack(*fields) + frame.pcm)

    def test_bad_magic_truncation_and_unaligned_pcm_rejected(self):
        raw = encode_packet(AudioPacket("incoming", 0, self.frame()))
        for bad in (b"", raw[:HEADER.size], b"bad!"+raw[4:], raw[:-1]):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                decode_packet(bad)

    def test_control_utf8_budget_and_escaped_key_identity(self):
        import json
        for char in ("a", chr(0xe9), chr(0x1f600)):
            size = len(char.encode("utf-8"))
            prefix = '{"x":"'
            suffix = '"}'
            count, remainder = divmod(8192 - len(prefix + suffix), size)
            value = char * count + "a" * remainder
            raw = prefix + value + suffix
            self.assertEqual(len(raw.encode("utf-8")), 8192)
            self.assertEqual(decode_control(raw), {"x": value})
            with self.assertRaises(ValueError):
                decode_control(prefix + value + "a" + suffix)
        for raw in (r'{"x":1,"\u0078":2}', r'{"a":[{"x":1,"\u0078":2}]}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                decode_control(raw)
        self.assertEqual(decode_control(r'{"x":1,"a":{"\u0078":2}}'),
                         {"x": 1, "a": {"x": 2}})
        value = {"x": chr(0xe9), "a": {"x": "e" + chr(0x301)}}
        self.assertEqual(decode_control(json.dumps(value)), value)

    def test_control_rejects_overflowing_json_numbers_at_any_depth(self):
        for raw in ('{"x":1e999}', '{"x":-1e999}', '{"x":[{"y":1e309}]}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                decode_control(raw)
        self.assertEqual(decode_control('{"x":[1e308,-1.25,0,2]}'),
                         {"x": [1e308, -1.25, 0, 2]})

    def test_control_rejects_excessive_nesting_as_invalid_input(self):
        # Within the wire byte limit, but beyond the explicit control depth limit.
        raw = '{"x":' + '[' * 3000 + '0' + ']' * 3000 + '}'
        self.assertLess(len(raw.encode("utf-8")), 8192)
        with self.assertRaises(ValueError):
            decode_control(raw)
        self.assertEqual(decode_control('{"x":[{"y":1}]}'), {"x": [{"y": 1}]})
        self.assertIsInstance(decode_control('{"x":' + '[' * 63 + '0' + ']' * 63 + '}'), dict)
        for opening, closing in (('[', ']'), ('{"y":', '}')):
            with self.subTest(opening=opening), self.assertRaises(ValueError):
                decode_control('{"x":' + opening * 64 + '0' + closing * 64 + '}')

    def test_mixed_control_depth_and_astral_key_identity(self):
        import json
        for depth in (63, 64, 65):
            value = 7
            for index in range(depth - 1):
                value = [value] if index % 2 == 0 else {"nested": value}
            obj = {"root": value, "sibling": [{"ok": True}]}
            raw = json.dumps(obj)
            with self.subTest(depth=depth):
                if depth <= 64:
                    self.assertEqual(decode_control(raw), obj)
                else:
                    with self.assertRaises(ValueError):
                        decode_control(raw)
        key = chr(0x1f600)
        escaped = json.dumps(key)
        literal = json.dumps(key, ensure_ascii=False)
        for a, b in ((escaped, literal), (literal, escaped)):
            with self.assertRaises(ValueError):
                decode_control('{"outer":[{' + a + ':1,' + b + ':2}]}')
        self.assertEqual(decode_control('{' + escaped + ':1,"nested":{' +
                                        literal + ':2}}'),
                         {key: 1, "nested": {key: 2}})

    def test_control_strings_must_be_unicode_scalars(self):
        import json
        for value in ({"x": chr(0xd800)}, {chr(0xdfff): 1},
                      {"x": [{"y": chr(0xdc00)}]}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                decode_control(json.dumps(value))
        value = {"x": chr(0x1f600)}
        self.assertEqual(decode_control(json.dumps(value)), value)
        self.assertEqual(decode_control(json.dumps(value, ensure_ascii=False)), value)

    def test_config_requires_object_before_field_access(self):
        config = dict(type="configure", direction="incoming", epoch=1,
                      source_lang="en", target_lang="uk", enabled=True)
        for invalid in (None, 1, True, [], list(config), tuple(config),
                        set(config), [[key, value] for key, value in config.items()]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_config(invalid)
        self.assertEqual(validate_config(config), config)
        self.assertIsNot(validate_config(config), config)

    def test_config_wire_language_epoch_and_field_matrix(self):
        import json
        from itertools import product

        for direction, source, target, epoch, enabled in product(
                ("incoming", "outgoing"), ("auto", "ru", "uk", "en"),
                ("ru", "uk", "en"), (0, 2**32 - 1), (False, True)):
            config = dict(type="configure", direction=direction, epoch=epoch,
                          source_lang=source, target_lang=target, enabled=enabled)
            with self.subTest(config=config):
                decoded = decode_control(json.dumps(config))
                accepted = validate_config(decoded)
                self.assertEqual(accepted, config)
                self.assertIsNot(accepted, decoded)

        config = dict(type="configure", direction="incoming", epoch=0,
                      source_lang="auto", target_lang="uk", enabled=False)
        invalid_values = {
            "type": ("Configure", None, []),
            "direction": ("Incoming", "", None, []),
            "epoch": (-1, 2**32, True, False, 0.0, "0", None),
            "source_lang": ("EN", "de", None, []),
            "target_lang": ("auto", "UK", "de", None, []),
            "enabled": (0, 1, "false", None, []),
        }
        for key, values in invalid_values.items():
            for value in values:
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    validate_config(decode_control(json.dumps({**config, key: value})))
            with self.subTest(missing=key), self.assertRaises(ValueError):
                validate_config(decode_control(json.dumps(
                    {k: v for k, v in config.items() if k != key})))
        with self.assertRaises(ValueError):
            validate_config(decode_control(json.dumps({**config, "extra": None})))
        self.assertEqual(validate_config(config), config)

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
