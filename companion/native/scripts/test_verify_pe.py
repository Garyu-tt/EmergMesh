"""Synthetic PE header regressions; no native executable is run."""
import struct
import tempfile
import unittest
from pathlib import Path

from verify_pe import PEVerificationError, verify_native_pe


def image(sections):
    data = bytearray(0x800)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HH", data, 0x84, 0x8664, len(sections))
    struct.pack_into("<HH", data, 0x94, 0xF0, 0x0002)
    optional = 0x98
    struct.pack_into("<H", data, optional, 0x20B)
    struct.pack_into("<I", data, optional + 60, 0x200)
    for i, section in enumerate(sections):
        struct.pack_into("<IIII", data, optional + 0xF0 + i * 40 + 8, *section)
    return data


class SectionLayoutTests(unittest.TestCase):
    def verify(self, sections):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fixture.exe"
            path.write_bytes(image(sections))
            return verify_native_pe(path)

    def test_disjoint_sections(self):
        self.assertEqual(self.verify([(0x100, 0x1000, 0x200, 0x200),
                                      (0x100, 0x2000, 0x200, 0x400)])["bytes"], 0x800)
        self.verify([(0x100, 0x1000, 0, 0), (0x100, 0x2000, 0x200, 0x200)])

    def test_reject_overlapping_sections(self):
        cases = [
            [(0x100, 0x1000, 0x200, 0x100)],
            [(0x100, 0x100, 0x200, 0x200)],
            [(0x100, 0x1000, 0x200, 0x200), (0x100, 0x2000, 0x200, 0x300)],
            [(0x300, 0x1000, 0x200, 0x200), (0x100, 0x1200, 0x200, 0x400)],
        ]
        for sections in cases:
            with self.subTest(sections=sections), self.assertRaises(PEVerificationError):
                self.verify(sections)


if __name__ == "__main__":
    unittest.main()
