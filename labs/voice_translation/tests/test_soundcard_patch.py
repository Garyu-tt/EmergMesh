"""Exercise the exact installed SoundCard 0.4.6 method against bounded buffers.

No Windows device is opened. The retained upstream source and its license are
test data. Only its hash-verified _Player.play method is executed.
"""
from collections import deque
from pathlib import Path
import unittest

import numpy as np

from labs.voice_translation.patch_soundcard_wasapi import (
    ORIGINAL_SHA256, PATCHED_SHA256, check_render_contract, patched_source,
    player_method, sha256,
)


SOURCE = Path(__file__).with_name("fixtures") / "soundcard_0_4_6_mediafoundation.py.txt"


class SoundCardBufferContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original = SOURCE.read_bytes()
        cls.patched = patched_source(cls.original)

    def test_original_negative_control_releases_frames_it_never_copied(self):
        result = check_render_contract(self.original)
        self.assertEqual(result["copied_frames"], [960])
        self.assertEqual(result["released_frames"], [1440])
        self.assertFalse(result["exact_frame_count_and_bytes"])

    def test_single_expression_patch_has_expected_source_hash(self):
        self.assertEqual(sha256(self.original), ORIGINAL_SHA256)
        self.assertEqual(sha256(self.patched), PATCHED_SHA256)
        self.assertTrue(check_render_contract(self.patched)["exact_frame_count_and_bytes"])
        for altered in (self.original + b"\n", self.patched, b"unrelated package source"):
            with self.subTest(altered_hash=sha256(altered)), self.assertRaises(ValueError):
                patched_source(altered)

    def test_arbitrary_source_cannot_be_executed_by_contract_checker(self):
        with self.assertRaises(ValueError):
            player_method(b"raise RuntimeError('must never execute')")

    def test_partial_free_buffers_short_native_rate_tail_and_remapping(self):
        cases = [
            (960, [1440], [0, 1], 2),
            (960, [0, 240, 240, 2000], [0, 1], 2),
            (441, [800], [0, 1], 2),  # native 22.05 kHz 20 ms packet
            (17, [10000], [0, 1], 2),  # final short synthesis packet
            (31, [7, 9, 100], [1, 0], 2),
            (31, [7, 9, 100], [0, 1], 1),
        ]
        for frames, availability, channelmap, channels in cases:
            with self.subTest(frames=frames, availability=availability, channelmap=channelmap, channels=channels):
                free = deque(availability)
                writes, releases, returned = [], [], []

                class FFI:
                    @staticmethod
                    def memmove(destination, data, count):
                        self.assertEqual(count, len(destination))
                        writes.append(count // 8)
                        destination[:count] = data[:count]

                class Clock:
                    @staticmethod
                    def sleep(seconds):
                        self.assertEqual(seconds, .001)

                class Driver:
                    def _render_available_frames(self):
                        return free.popleft() if free else 4096

                    def _render_buffer(self, count):
                        self.buffer = bytearray(b"\x5a" * (count * 8))
                        return [self.buffer]

                    def _render_release(self, count):
                        releases.append(count)
                        returned.append(bytes(self.buffer))

                driver = Driver()
                driver.channelmap = channelmap
                namespace = {"numpy": np, "time": Clock(), "_ffi": FFI()}
                exec(player_method(self.patched), namespace)
                samples = np.arange(frames * channels, dtype=np.float32).reshape(frames, channels) / 5000
                namespace["play"](driver, samples)
                expected = samples if channels == 2 else np.repeat(samples, 2, axis=1)
                expected = expected[:, sorted(range(len(channelmap)), key=lambda index: channelmap[index])]
                self.assertEqual(releases, writes)
                self.assertEqual(sum(releases), frames)
                self.assertEqual(b"".join(returned), expected.tobytes())


if __name__ == "__main__":
    unittest.main()
