"""Synthetic PE header regressions; no native executable is run."""
import struct
import tempfile
import unittest
from pathlib import Path

from verify_pe import PEVerificationError, _PE, verify_native_pe


def image(sections):
    data = bytearray(0x800)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HH", data, 0x84, 0x8664, len(sections))
    struct.pack_into("<HH", data, 0x94, 0xF0, 0x0002)
    optional = 0x98
    struct.pack_into("<H", data, optional, 0x20B)
    struct.pack_into("<I", data, optional + 56, 0x4000)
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

    def test_resource_directory_requires_complete_pair(self):
        for address, size in ((0, 0), (0x1000, 0x100), (0, 0x100), (0x1000, 0)):
            with self.subTest(address=address, size=size), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x100, 0x1000, 0x200, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, address, size)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if bool(address) != bool(size):
                    with self.assertRaisesRegex(PEVerificationError, "incomplete resource data directory"):
                        verify_native_pe(path)
                else:
                    self.assertEqual(verify_native_pe(path)["bytes"], 0x800)

    def test_resource_directory_must_be_file_backed(self):
        for address, size in ((0x1000, 0x100), (0x2000, 0x100), (0x11f0, 0x20), (0x1000, 0x201)):
            with self.subTest(address=address, size=size), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x400, 0x1000, 0x200, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, address, size)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if (address, size) == (0x1000, 0x100):
                    self.assertEqual(verify_native_pe(path)["bytes"], 0x800)
                else:
                    with self.assertRaises(PEVerificationError):
                        verify_native_pe(path)

    def test_pe_header_must_follow_dos_header(self):
        for offset in (0x10, 0x20, 0x40):
            with self.subTest(offset=offset), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x100, 0x1000, 0x200, 0x200)])
                header = bytes(data[0x80:0x80 + 24 + 0xF0 + 40])
                data[offset:offset + len(header)] = header
                struct.pack_into("<I", data, 0x3C, offset)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if offset < 64:
                    with self.assertRaisesRegex(PEVerificationError, "overlaps DOS header"):
                        verify_native_pe(path)
                else:
                    self.assertEqual(verify_native_pe(path)["bytes"], 0x800)

    def test_image_extent_includes_headers_and_zero_fill(self):
        for size in (0, 0x100, 0x1200, 0x12ff, 0x1300):
            with self.subTest(size=size), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x300, 0x1000, 0x200, 0x200)])
                struct.pack_into("<I", data, 0x98 + 56, size)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if size < 0x1300:
                    with self.assertRaisesRegex(PEVerificationError, "SizeOfImage"):
                        verify_native_pe(path)
                else:
                    self.assertEqual(verify_native_pe(path)["bytes"], 0x800)

    def test_resource_directory_rva_alignment(self):
        for address in (0x1000, 0x1001, 0x1002, 0x1003, 0x1004):
            with self.subTest(address=address), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x100, 0x1000, 0x200, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, address, 0x20)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if address % 4:
                    with self.assertRaisesRegex(PEVerificationError, "unaligned resource directory RVA"):
                        verify_native_pe(path)
                else:
                    self.assertEqual(verify_native_pe(path)["bytes"], 0x800)

    def test_resource_directory_contains_root_header(self):
        for size in (1, 15, 16):
            with self.subTest(size=size), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x100, 0x1000, 0x200, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, size)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if size < 16:
                    with self.assertRaisesRegex(PEVerificationError, "resource directory header"):
                        verify_native_pe(path)
                else:
                    self.assertEqual(verify_native_pe(path)["bytes"], 0x800)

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



class ResourceDirectoryTests(unittest.TestCase):
    def test_duplicate_named_resource_entries(self):
        # Different string offsets must not disguise identical names.
        for names in (("A", "B"), ("A", "A"), ("B", "A"), ("ÿ", "Ā"), ("Ā", "ÿ"), ("A", "a"), ("a", "A")):
            with self.subTest(names=names), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HH", data, base + 12, 2, 1)
                for i, name in enumerate(names):
                    offset = 0xA0 + 4*i
                    struct.pack_into("<II", data, base + 16 + 8*i,
                                     0x80000000 | offset, 0x80000080)
                    struct.pack_into("<H", data, base + offset, 1)
                    data[base + offset + 2:base + offset + 4] = name.encode("utf-16-le")
                struct.pack_into("<II", data, base + 32, 10, 0x80000040)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, 0x1100, 4, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if names[0] == names[1]:
                    with self.assertRaisesRegex(PEVerificationError, "duplicate named resource"):
                        _PE(path).rcdata(101)
                elif names[0] > names[1]:
                    with self.assertRaisesRegex(PEVerificationError, "resource name ordering"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(_PE(path).rcdata(101), [(1033, b"test")])

    def test_named_resource_strings_are_word_aligned(self):
        for offset in (0xA0, 0xA1):
            with self.subTest(offset=offset), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HH", data, base + 12, 1, 1)
                struct.pack_into("<II", data, base + 16,
                                 0x80000000 | offset, 0x80000080)
                struct.pack_into("<HH", data, base + offset, 1, ord("A"))
                struct.pack_into("<II", data, base + 24, 10, 0x80000040)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, 0x1100, 4, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if offset % 2:
                    with self.assertRaisesRegex(PEVerificationError, "unaligned resource name"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(_PE(path).rcdata(101), [(1033, b"test")])

    def test_resource_directory_reserved_flags(self):
        for directory in (0, 0x40, 0x60):
            for flags in (0, 1, 0xffffffff):
                with self.subTest(directory=directory, flags=flags), tempfile.TemporaryDirectory() as tmp:
                    data = image([(0x600, 0x1000, 0x600, 0x200)])
                    struct.pack_into("<I", data, 0x98 + 108, 3)
                    struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                    base = 0x200
                    struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                    struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                    struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                    struct.pack_into("<IIII", data, base + 0x90, 0x1100, 4, 0, 0)
                    struct.pack_into("<I", data, base + directory, flags)
                    data[base + 0x100:base + 0x104] = b"test"
                    path = Path(tmp) / "fixture.exe"
                    path.write_bytes(data)
                    if flags:
                        with self.assertRaisesRegex(PEVerificationError, "reserved resource directory flags"):
                            _PE(path).rcdata(101)
                    else:
                        self.assertEqual(_PE(path).rcdata(101), [(1033, b"test")])

    def test_resource_metadata_alignment(self):
        for types, languages, leaf in ((0x40, 0x60, 0x90), (0x41, 0x60, 0x90),
                                        (0x40, 0x62, 0x90), (0x40, 0x60, 0x91)):
            with self.subTest(types=types, languages=languages, leaf=leaf), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000000 | types)
                struct.pack_into("<HHII", data, base + types + 12, 0, 1, 101, 0x80000000 | languages)
                struct.pack_into("<HHII", data, base + languages + 12, 0, 1, 1033, leaf)
                struct.pack_into("<IIII", data, base + leaf, 0x1100, 4, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if any(offset % 4 for offset in (types, languages, leaf)):
                    with self.assertRaisesRegex(PEVerificationError, "unaligned resource"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(_PE(path).rcdata(101), [(1033, b"test")])

    def test_numeric_resource_ids_are_sorted(self):
        # Root has two numeric resource types; RCDATA points to a valid
        # one-ID/one-language tree with a four-byte payload.
        for ids in ((9, 10), (10, 9)):
            with self.subTest(ids=ids), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HH", data, base + 12, 0, 2)
                for i, ordinal in enumerate(ids):
                    struct.pack_into("<II", data, base + 16 + 8*i,
                                     ordinal, 0x80000040 if ordinal == 10 else 0x80000080)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, 0x1100, 4, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if ids == (9, 10):
                    self.assertEqual(_PE(path).rcdata(101), [(1033, b"test")])
                else:
                    with self.assertRaisesRegex(PEVerificationError, "resource ID ordering"):
                        _PE(path).rcdata(101)

if __name__ == "__main__":
    unittest.main()
