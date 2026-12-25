"""Synthetic PE header regressions; no native executable is run."""
import hashlib
import struct
import tempfile
import unittest
from pathlib import Path

from verify_pe import PEVerificationError, _PE, verify_native_pe, verify_release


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

    def test_pe_header_alignment(self):
        for offset in range(0x80, 0x91):
            with self.subTest(offset=offset), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x100, 0x1000, 0x200, 0x200)])
                header = bytes(data[0x80:0x80 + 24 + 0xF0 + 40])
                data[0x80:0x200] = bytes(0x180)
                data[offset:offset + len(header)] = header
                struct.pack_into("<I", data, 0x3C, offset)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if offset % 8:
                    with self.assertRaisesRegex(PEVerificationError, "unaligned PE header"):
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

    def test_payload_must_not_overlap_named_resource_string(self):
        for address in (0x109e, 0x10a0, 0x10a2, 0x10a4, 0x1100):
            with self.subTest(address=address), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHIIII", data, base + 12, 1, 1,
                                 0x800000a0, 0x80000080, 10, 0x80000040)
                struct.pack_into("<HH", data, base + 0xa0, 1, ord("A"))
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0xb0)
                struct.pack_into("<IIII", data, base + 0xb0, address, 4, 0, 0)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if address < 0x10a4:
                    with self.assertRaisesRegex(PEVerificationError, "payload overlaps resource metadata"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(len(_PE(path).rcdata(101)[0][1]), 4)

    def test_named_resource_string_must_not_overlap_directory(self):
        for offset in (0x04, 0xa0):
            with self.subTest(offset=offset), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHIIII", data, base + 12, 1, 1,
                                 0x80000000 | offset, 0x80000080, 10, 0x80000040)
                struct.pack_into("<HH", data, base + offset, 1, ord("A"))
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, 0x1100, 4, 0, 0)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if offset == 4:
                    with self.assertRaisesRegex(PEVerificationError, "resource name overlaps resource metadata"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(len(_PE(path).rcdata(101)[0][1]), 4)

    def test_named_resource_strings_must_not_partially_overlap(self):
        for second in (0xa2, 0xa8):
            with self.subTest(second=second), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHIIIIII", data, base + 12, 2, 1,
                                 0x800000a0, 0x80000080, 0x80000000 | second,
                                 0x80000080, 10, 0x80000040)
                # First name starts with code unit 1. A second record at
                # +2 reuses that code unit as its length, then reads "B".
                struct.pack_into("<HHHH", data, base + 0xa0, 3, 1, ord("B"), ord("C"))
                if second == 0xa8:
                    struct.pack_into("<HH", data, base + second, 1, ord("B"))
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, 0x1100, 4, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if second == 0xa2:
                    with self.assertRaisesRegex(PEVerificationError, "overlapping resource names"):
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

    def test_resource_leaf_must_not_overlap_directory(self):
        for leaf in (0x64, 0x90):
            with self.subTest(leaf=leaf), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 0, leaf)
                # At +4 the directory timestamp, versions, count and
                # language ID can masquerade as a valid data entry.
                struct.pack_into("<II", data, base + leaf, 0x1100, 4)
                if leaf == 0x90:
                    struct.pack_into("<II", data, base + leaf + 8, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if leaf == 0x64:
                    with self.assertRaisesRegex(PEVerificationError, "overlapping resource metadata"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(_PE(path).rcdata(101), [(0, b"test")])

    def test_resource_leaf_records_must_not_partially_overlap(self):
        for second in (0x90, 0x94, 0xa0):
            with self.subTest(second=second), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x3000, 0x1000, 0x3000, 0x200)])
                data.extend(bytes(0x3200 - len(data)))
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHIIII", data, base + 0x60 + 12, 0, 2, 0, 0x90, 1033, second)
                struct.pack_into("<IIII", data, base + 0x90, 0x1100, 0x1104, 4, 0)
                if second != 0x90:
                    struct.pack_into("<IIII", data, base + second, 0x1104, 4, 0, 0)
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if second == 0x94:
                    with self.assertRaisesRegex(PEVerificationError, "overlapping resource metadata"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(len(_PE(path).rcdata(101)), 2)

    def test_resource_payload_must_not_overlap_metadata(self):
        for address in (0x1000, 0x1040, 0x1060, 0x1090, 0x109e, 0x10a0, 0x1100):
            with self.subTest(address=address), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, address, 4, 0, 0)
                if address >= 0x10a0:
                    data[base + address - 0x1000:base + address - 0x1000 + 4] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if address < 0x10a0:
                    with self.assertRaisesRegex(PEVerificationError, "payload overlaps resource metadata"):
                        _PE(path).rcdata(101)
                else:
                    self.assertEqual(_PE(path).rcdata(101), [(1033, b"test")])

    def test_resource_payload_must_not_overlap_sibling_metadata(self):
        for address in (0x1080, 0x10c0, 0x1100):
            for order in ((101, 102), (102, 101)):
                with self.subTest(address=address, order=order), tempfile.TemporaryDirectory() as tmp:
                    data = image([(0x600, 0x1000, 0x600, 0x200)])
                    struct.pack_into("<I", data, 0x98 + 108, 3)
                    struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                    base = 0x200
                    struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                    struct.pack_into("<HHIIII", data, base + 0x40 + 12,
                                     0, 2, 101, 0x80000060, 102, 0x80000080)
                    struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0xa0)
                    struct.pack_into("<HHII", data, base + 0x80 + 12, 0, 1, 1033, 0xc0)
                    struct.pack_into("<IIII", data, base + 0xa0, address, 4, 0, 0)
                    struct.pack_into("<IIII", data, base + 0xc0, 0x1104, 4, 0, 0)
                    data[base + 0x100:base + 0x108] = b"testgood"
                    path = Path(tmp) / "fixture.exe"
                    path.write_bytes(data)
                    pe = _PE(path)
                    pe.rcdata(order[0])
                    if address == 0x1100:
                        pe.rcdata(order[1])
                    else:
                        with self.assertRaisesRegex(PEVerificationError, "payload overlaps resource metadata"):
                            pe.rcdata(order[1])

    def test_resource_metadata_must_not_partially_overlap_across_ids(self):
        for second in (0xa0, 0xa4, 0xb0):
            for order in ((101, 102), (102, 101)):
                with self.subTest(second=second, order=order), tempfile.TemporaryDirectory() as tmp:
                    data = image([(0x3000, 0x1000, 0x3000, 0x200)])
                    data.extend(bytes(0x3200 - len(data)))
                    struct.pack_into("<I", data, 0x98 + 108, 3)
                    struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                    base = 0x200
                    struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                    struct.pack_into("<HHIIII", data, base + 0x40 + 12,
                                     0, 2, 101, 0x80000060, 102, 0x80000080)
                    struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0xa0)
                    struct.pack_into("<HHII", data, base + 0x80 + 12, 0, 1, 1033, second)
                    struct.pack_into("<IIII", data, base + 0xa0, 0x1100, 0x1104, 4, 0)
                    if second != 0xa0:
                        struct.pack_into("<IIII", data, base + second, 0x1104, 4, 0, 0)
                    path = Path(tmp) / "fixture.exe"
                    path.write_bytes(data)
                    pe = _PE(path)
                    pe.rcdata(order[0])
                    if second == 0xa4:
                        with self.assertRaisesRegex(PEVerificationError, "overlapping resource metadata"):
                            pe.rcdata(order[1])
                    else:
                        self.assertEqual(len(pe.rcdata(order[1])), 1)

    def test_resource_payload_requires_nonzero_rva(self):
        for address in (0, 0x40, 0x1100):
            with self.subTest(address=address), tempfile.TemporaryDirectory() as tmp:
                data = image([(0x600, 0x1000, 0x600, 0x200)])
                struct.pack_into("<I", data, 0x98 + 108, 3)
                struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x100)
                base = 0x200
                struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
                struct.pack_into("<HHII", data, base + 0x40 + 12, 0, 1, 101, 0x80000060)
                struct.pack_into("<HHII", data, base + 0x60 + 12, 0, 1, 1033, 0x90)
                struct.pack_into("<IIII", data, base + 0x90, address, 4, 0, 0)
                data[base + 0x100:base + 0x104] = b"test"
                path = Path(tmp) / "fixture.exe"
                path.write_bytes(data)
                if address == 0:
                    with self.assertRaisesRegex(PEVerificationError, "invalid resource RVA/size"):
                        _PE(path).rcdata(101)
                elif address == 0x40:
                    with self.assertRaisesRegex(PEVerificationError, "resource RVA overlaps headers"):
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


class ReleasePayloadTests(unittest.TestCase):
    def test_every_language_and_notice_matches(self):
        # Real PE fixture: five required resource IDs, two language variants
        # each, and independent payload regions so only one can be corrupted.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "LICENSES").mkdir()
            (root / "LICENSES/original.txt").write_text("original license")
            app = root / "app.exe"
            app.write_bytes(image([(0x100, 0x1000, 0x200, 0x200)]))
            inputs = [app, root / "LICENSES/GPL-2.0-only.txt", root / "NOTICE.md",
                      root / "LICENSES/Exoboot-artwork-LICENSES.md",
                      root / "LICENSES/LLVM-MinGW-runtime.txt"]
            for i, path in enumerate(inputs[1:], 1):
                path.write_bytes(f"notice {i}".encode())
            data = image([(0x3000, 0x1000, 0x3000, 0x200)])
            data.extend(bytes(0x3200 - len(data)))
            struct.pack_into("<I", data, 0x98 + 108, 3)
            struct.pack_into("<II", data, 0x98 + 112 + 16, 0x1000, 0x300)
            base = 0x200
            struct.pack_into("<HHII", data, base + 12, 0, 1, 10, 0x80000040)
            struct.pack_into("<HH", data, base + 0x40 + 12, 0, 5)
            locations = []
            leaves = []
            cursor = 0x300
            for i, path in enumerate(inputs):
                directory = 0x80 + 0x20 * i
                struct.pack_into("<II", data, base + 0x50 + 8*i, 101+i,
                                 0x80000000 | directory)
                struct.pack_into("<HH", data, base + directory + 12, 0, 2)
                payload = path.read_bytes()
                for j, language in enumerate((0, 1033)):
                    leaf = 0x140 + 0x10 * (2*i+j)
                    struct.pack_into("<II", data, base + directory + 16 + 8*j,
                                     language, leaf)
                    struct.pack_into("<IIII", data, base + leaf,
                                     0x1000 + cursor, len(payload), 0, 0)
                    data[base+cursor:base+cursor+len(payload)] = payload
                    locations.append((101+i, language, base+cursor))
                    leaves.append((101+i, language, base+leaf))
                    cursor += len(payload)
            setup = root / "setup.exe"
            setup.write_bytes(data)
            receipt = verify_release(setup, app, root)
            self.assertTrue(receipt["verified"])
            self.assertEqual(set(receipt["resources"]), {str(i) for i in range(101,106)})
            for i, path in enumerate(inputs):
                variants = receipt["resources"][str(101+i)]["variants"]
                expected = {"bytes": len(path.read_bytes()),
                            "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                self.assertEqual(variants, [dict(expected, language="0x0000"),
                                            dict(expected, language="0x0409")])
            for ordinal, language, offset in locations:
                with self.subTest(ordinal=ordinal, language=language):
                    broken = bytearray(data)
                    broken[offset] ^= 1
                    setup.write_bytes(broken)
                    with self.assertRaisesRegex(PEVerificationError,
                            f"RCDATA {ordinal}, language 0x{language:04x}"):
                        verify_release(setup, app, root)
            # A structurally invalid leaf must fail even when all payload hashes match.
            for ordinal, language, leaf in leaves:
                for reserved in (1, 0xffffffff):
                    with self.subTest(ordinal=ordinal, language=language, reserved=reserved):
                        broken = bytearray(data)
                        struct.pack_into("<I", broken, leaf + 12, reserved)
                        setup.write_bytes(broken)
                        with self.assertRaisesRegex(PEVerificationError, "resource data entry reserved"):
                            verify_release(setup, app, root)
            setup.write_bytes(data)
            self.assertEqual(verify_release(setup, app, root), receipt)

class PackageSnapshotTests(unittest.TestCase):
    def test_published_executables_are_verified_snapshots(self):
        import contextlib
        import io
        import json
        import runpy
        import shutil
        import sys
        import zipfile
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            root = repo / "companion/native"
            scripts = root / "scripts"
            scripts.mkdir(parents=True)
            (root / "LICENSES").mkdir()
            (root / "LICENSES/original.txt").write_text("original license")
            (repo / ".github/workflows").mkdir(parents=True)
            for path in (repo / "README.md", root / "README.md", root / "NOTICE.md",
                         repo / ".github/workflows/companion-native.yml"):
                path.write_text("fixture")
            shutil.copyfile(Path(__file__).with_name("package.py"), scripts / "package.py")
            build, out = root / "custom-build", root / "custom-out"
            build.mkdir()
            names = ("EmergMeshCompanion.exe", "EmergMeshSetup.exe",
                     "EmergMeshCoreTests.exe", "EmergMeshLayoutTests.exe",
                     "EmergMeshPlatformTests.exe")
            (build / "generated-only.txt").write_text("generated, not source")
            stale_stage = root / ".emergmesh-package-stale"
            stale_stage.mkdir()
            (stale_stage / "previous-artifact.exe").write_bytes(b"stale staged output")
            originals = {name: name.encode() for name in names}
            for name, content in originals.items():
                (build / name).write_bytes(content)
            verified = {}
            def verify_native(path):
                verified[path.name] = path.read_bytes()
            def verify_installer(setup, app, source):
                self.assertEqual(setup.read_bytes(), originals[setup.name])
                self.assertEqual(app.read_bytes(), originals[app.name])
                self.assertEqual((source / "NOTICE.md").read_text(), "fixture")
                # Simulate a concurrent build replacing the original inputs.
                for name in names:
                    (build / name).write_bytes(b"unverified replacement")
                (root / "NOTICE.md").write_text("unverified replacement")
                (root / "LICENSES/original.txt").unlink()
                (root / "LICENSES/new.txt").write_text("unverified license")
                return {"verified": True}
            # Resolving the output path must not hide a final symlink.
            import os
            if os.name != "nt":
                target = repo / "unrelated-output"
                target.mkdir()
                alias = repo / "output-alias"
                alias.symlink_to(target, target_is_directory=True)
                try:
                    with patch("verify_pe.verify_release", return_value={}) as release, \
                         patch("verify_pe.verify_native_pe"), \
                         patch.object(sys, "argv", ["package.py", str(build), str(alias)]), \
                         contextlib.redirect_stdout(io.StringIO()), \
                         self.assertRaisesRegex(SystemExit, "output directory.*symlink"):
                        runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                    release.assert_not_called()
                    self.assertEqual(list(target.iterdir()), [])
                finally:
                    alias.unlink()
                    shutil.rmtree(target)
            # A concurrent writer must not turn a dedicated output directory
            # into an unrelated directory between preflight and publication.
            def create_unexpected_output(*args):
                out.mkdir()
                (out / "unrelated.txt").write_text("keep")
                return {}
            with patch("verify_pe.verify_release", side_effect=create_unexpected_output), \
                 patch("verify_pe.verify_native_pe"), \
                 patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                 contextlib.redirect_stdout(io.StringIO()), \
                 self.assertRaisesRegex(SystemExit, "unexpected entries"):
                runpy.run_path(str(scripts / "package.py"), run_name="__main__")
            self.assertEqual(sorted(p.name for p in out.iterdir()), ["unrelated.txt"])
            self.assertEqual((out / "unrelated.txt").read_text(), "keep")
            shutil.rmtree(out)
            # A directory can be swapped without changing its resolved path.
            out.mkdir()
            displaced = root / "displaced-output"
            def swap_output_directory(*args):
                out.rename(displaced)
                out.mkdir()
                (out / names[0]).write_bytes(b"unrelated executable")
                return {}
            try:
                with patch("verify_pe.verify_release", side_effect=swap_output_directory), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "output directory.*changed"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertEqual((out / names[0]).read_bytes(), b"unrelated executable")
                self.assertEqual(list(displaced.iterdir()), [])
            finally:
                shutil.rmtree(out)
                shutil.rmtree(displaced)
            # A replacement between individual publications must not receive
            # any remaining artifacts or metadata.
            out.mkdir()
            displaced = root / "mid-publication-output"
            real_replace = os.replace
            def redirect_after_first(source, destination):
                result = real_replace(source, destination)
                if Path(destination) == out / names[0]:
                    out.rename(displaced)
                    out.mkdir()
                    (out / names[0]).write_bytes(b"foreign executable")
                return result
            try:
                with patch("os.replace", side_effect=redirect_after_first), \
                     patch("verify_pe.verify_release", return_value={}), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "output directory.*changed"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertEqual(sorted(p.name for p in out.iterdir()), [names[0]])
                self.assertEqual((out / names[0]).read_bytes(), b"foreign executable")
                self.assertEqual(sorted(p.name for p in displaced.iterdir()), [names[0]])
            finally:
                shutil.rmtree(out)
                if displaced.exists():
                    shutil.rmtree(displaced)
            # Unexpected entries introduced during publication must stop later writes.
            out.mkdir()
            def insert_foreign_entry(source, destination):
                result = real_replace(source, destination)
                if Path(destination) == out / names[0]:
                    (out / "foreign.txt").write_text("preserve")
                return result
            try:
                with patch("os.replace", side_effect=insert_foreign_entry), \
                     patch("verify_pe.verify_release", return_value={}), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "unexpected entries"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertEqual(sorted(p.name for p in out.iterdir()), sorted([names[0], "foreign.txt"]))
                self.assertEqual((out / "foreign.txt").read_text(), "preserve")
            finally:
                shutil.rmtree(out)
            # Changing an ancestor alias must not silently publish at the
            # old resolved destination while the requested path points elsewhere.
            if os.name != "nt":
                old_parent = repo / "original-destination"
                new_parent = repo / "replacement-destination"
                old_parent.mkdir()
                new_parent.mkdir()
                alias = repo / "destination-alias"
                alias.symlink_to(old_parent, target_is_directory=True)
                def redirect_output(*args):
                    alias.unlink()
                    alias.symlink_to(new_parent, target_is_directory=True)
                    return {}
                with patch("verify_pe.verify_release", side_effect=redirect_output), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(alias / "release")]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "output directory.*changed"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertFalse((old_parent / "release").exists())
                self.assertFalse((new_parent / "release").exists())
                alias.unlink()
            # Refuse at the first unexpected entry, without exhausting a
            # potentially enormous output directory.
            out.mkdir()
            (out / "foreign.txt").write_text("preserve")
            original_scandir = os.scandir
            @contextlib.contextmanager
            def bounded_output_scan(path):
                with original_scandir(path) as entries:
                    if Path(path) != out:
                        yield entries
                    else:
                        def unexpected_then_fail():
                            yield next(entries)
                            raise AssertionError("enumerated after unexpected entry")
                        yield unexpected_then_fail()
            try:
                with patch("os.scandir", side_effect=bounded_output_scan), \
                     patch("verify_pe.verify_release") as release, \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     self.assertRaisesRegex(SystemExit, "unexpected entries"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                release.assert_not_called()
                self.assertEqual((out / "foreign.txt").read_text(), "preserve")
            finally:
                shutil.rmtree(out)
            # Generated trees must not even be enumerated.
            import os
            real_scandir = os.scandir
            output_checks = []
            def guarded_scandir(path):
                if not isinstance(path, int) and Path(path) in (build, stale_stage):
                    raise AssertionError("enumerated excluded source tree")
                if not isinstance(path, int) and Path(path) == out:
                    output_checks.append(path)
                return real_scandir(path)
            with patch("os.scandir", side_effect=guarded_scandir), \
                 patch("verify_pe.verify_release", return_value={}), \
                 patch("verify_pe.verify_native_pe"), \
                 patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                 contextlib.redirect_stdout(io.StringIO()):
                runpy.run_path(str(scripts / "package.py"), run_name="__main__")
            self.assertEqual(len(output_checks), 8)  # initial publication and seven renames
            shutil.rmtree(out)
            # A source symlink must not disclose an unrelated file in the source ZIP.
            external = repo / "external.txt"
            external.write_text("not part of the source tree")
            link = root / "outside.txt"
            link.symlink_to(external)
            try:
                with patch("verify_pe.verify_release", return_value={"verified": True}), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source symlink"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertFalse(out.exists())
            finally:
                link.unlink()
            # A queued source directory can become a symlink after its parent
            # has been enumerated. Even an empty foreign target must be rejected.
            if os.name != "nt":
                queued = root / "queued-source"
                saved = repo / "saved-source"
                foreign = repo / "foreign-empty"
                queued.mkdir()
                foreign.mkdir()
                @contextlib.contextmanager
                def swap_after_scan(path):
                    with real_scandir(path) as entries:
                        yield entries
                    if not isinstance(path, int) and Path(path) == root and not saved.exists():
                        queued.rename(saved)
                        queued.symlink_to(foreign, target_is_directory=True)
                try:
                    with patch("os.scandir", side_effect=swap_after_scan), \
                         patch("verify_pe.verify_release", return_value={}) as release, \
                         patch("verify_pe.verify_native_pe"), \
                         patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                         contextlib.redirect_stdout(io.StringIO()), \
                         self.assertRaisesRegex(SystemExit, "source symlink"):
                        runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                    release.assert_not_called()
                    self.assertFalse(out.exists())
                finally:
                    if queued.is_symlink():
                        queued.unlink()
                        saved.rename(queued)
                    queued.rmdir()
                    foreign.rmdir()
            # A queued directory can also be replaced by a different ordinary
            # directory without ever introducing a symlink.
            queued = root / "queued-regular"
            saved = repo / "saved-regular"
            queued.mkdir()
            @contextlib.contextmanager
            def swap_regular_after_scan(path):
                with real_scandir(path) as entries:
                    yield entries
                if not isinstance(path, int) and Path(path) == root and not saved.exists():
                    queued.rename(saved)
                    queued.mkdir()
                    (queued / "foreign.txt").write_text("not original source")
            try:
                with patch("os.scandir", side_effect=swap_regular_after_scan), \
                     patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source directory changed"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                shutil.rmtree(queued)
                if saved.exists():
                    shutil.rmtree(saved)
                if out.exists():
                    shutil.rmtree(out)
            # A special file is not a source artifact and must not silently
            # disappear from the source distribution.
            import os
            if hasattr(os, "mkfifo"):
                special = root / "unexpected.fifo"
                os.mkfifo(special)
                try:
                    with patch("verify_pe.verify_release", return_value={}) as release, \
                         patch("verify_pe.verify_native_pe"), \
                         patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                         contextlib.redirect_stdout(io.StringIO()), \
                         self.assertRaisesRegex(SystemExit, "non-regular source"):
                        runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                    release.assert_not_called()
                    self.assertFalse(out.exists())
                finally:
                    special.unlink()
            # Build artifacts must not follow a link to an unrelated executable.
            candidate = build / names[0]
            external_exe = repo / "unrelated.exe"
            external_exe.write_bytes(b"unrelated")
            candidate.unlink()
            candidate.symlink_to(external_exe)
            try:
                with patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "non-regular snapshot"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                candidate.unlink()
                candidate.write_bytes(originals[names[0]])
            # Replacing a regular file between stat and open must not silently
            # change the snapshot identity, even without symlinks.
            candidate = build / names[0]
            replacement = build / "replacement.exe"
            replacement.write_bytes(b"replacement regular file")
            real_open = os.open
            def replace_at_open(path, *args, **kwargs):
                if path == candidate:
                    os.replace(replacement, candidate)
                return real_open(path, *args, **kwargs)
            try:
                with patch("os.open", side_effect=replace_at_open), \
                     patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source changed before open"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                candidate.write_bytes(originals[names[0]])
                replacement.unlink(missing_ok=True)
            # Mutating an open build artifact during the copy must not create
            # a snapshot that never existed as a stable input.
            import contextlib
            real_fdopen = os.fdopen
            @contextlib.contextmanager
            def mutate_during_copy(fd, *args, **kwargs):
                with real_fdopen(fd, *args, **kwargs) as stream:
                    if os.fstat(fd).st_ino == candidate.stat().st_ino:
                        with candidate.open("ab") as writer:
                            writer.write(b"concurrent append")
                    yield stream
            try:
                with patch("os.fdopen", side_effect=mutate_during_copy), \
                     patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source changed during read"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                candidate.write_bytes(originals[names[0]])
            # A direct legal-file snapshot must not follow a parent symlink
            # introduced after enumeration, even if restored before packaging.
            if os.name != "nt":
                legal_dir = root / "LICENSES"
                saved_legal = repo / "saved-licenses"
                foreign_legal = repo / "foreign-licenses"
                foreign_legal.mkdir()
                (foreign_legal / "original.txt").write_text("foreign license")
                def swap_legal_parent(path, *args, **kwargs):
                    if path == candidate and not saved_legal.exists():
                        legal_dir.rename(saved_legal)
                        legal_dir.symlink_to(foreign_legal, target_is_directory=True)
                    return real_open(path, *args, **kwargs)
                def restore_legal_parent(*args):
                    legal_dir.unlink()
                    saved_legal.rename(legal_dir)
                    return {}
                try:
                    with patch("os.open", side_effect=swap_legal_parent), \
                         patch("verify_pe.verify_release", side_effect=restore_legal_parent) as release, \
                         patch("verify_pe.verify_native_pe"), \
                         patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                         contextlib.redirect_stdout(io.StringIO()), \
                         self.assertRaisesRegex(SystemExit, "source symlink"):
                        runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                    release.assert_not_called()
                    self.assertFalse(out.exists())
                finally:
                    if legal_dir.is_symlink():
                        legal_dir.unlink()
                        saved_legal.rename(legal_dir)
                    if out.exists():
                        shutil.rmtree(out)
                    shutil.rmtree(foreign_legal)
            # Preserve the file identity established by legal ancestry validation.
            notice = root / "NOTICE.md"
            substitute = build / "substitute-notice"
            substitute.write_text("unrelated notice")
            real_lstat = Path.lstat
            notice_checks = 0
            def replace_after_legal_check(path, *args, **kwargs):
                nonlocal notice_checks
                metadata = real_lstat(path, *args, **kwargs)
                if path == notice:
                    notice_checks += 1
                    if notice_checks == 2:
                        os.replace(substitute, notice)
                return metadata
            try:
                with patch.object(Path, "lstat", replace_after_legal_check), \
                     patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source changed before open"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                notice.write_text("fixture")
                substitute.unlink(missing_ok=True)
                if out.exists():
                    shutil.rmtree(out)
            # A required repository file can be replaced after preflight.
            workflow = repo / ".github/workflows/companion-native.yml"
            def replace_workflow(*args):
                workflow.unlink()
                workflow.symlink_to(external)
                return {"verified": True}
            try:
                with patch("verify_pe.verify_release", side_effect=replace_workflow), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source symlink"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertFalse(out.exists())
            finally:
                workflow.unlink()
                workflow.write_text("fixture")
            # Also reject a regular-file replacement during ordinary source reads.
            replacement = repo / "replacement-workflow.yml"
            replacement.write_text("unrelated workflow")
            def replace_workflow_at_open(path, *args, **kwargs):
                if path == workflow:
                    os.replace(replacement, workflow)
                return real_open(path, *args, **kwargs)
            try:
                with patch("os.open", side_effect=replace_workflow_at_open), \
                     patch("verify_pe.verify_release", return_value={}), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source changed before open"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertFalse(out.exists())
            finally:
                workflow.write_text("fixture")
                replacement.unlink(missing_ok=True)
            # Windows ZIP extraction must not alias distinct case variants.
            first, second = root / "CaseProbe.txt", root / "caseprobe.txt"
            first.write_text("first")
            if not second.exists():
                second.write_text("second")
                try:
                    with patch("verify_pe.verify_release", return_value={}), \
                         patch("verify_pe.verify_native_pe"), \
                         patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                         contextlib.redirect_stdout(io.StringIO()), \
                         self.assertRaisesRegex(SystemExit, "case-insensitive archive collision"):
                        runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                    self.assertFalse(out.exists())
                finally:
                    second.unlink()
            first.unlink()
            # Windows cannot faithfully extract these POSIX member names.
            if os.name != "nt":
                invalid_names = ["trailing.", "trailing ", "NUL.txt", "stream:alt", "back\\slash"]
                undecodable = os.fsdecode(b"invalid-\xff.txt")
                if any(0xD800 <= ord(c) <= 0xDFFF for c in undecodable):
                    invalid_names.append(undecodable)
                for invalid in invalid_names:
                    path = root / invalid
                    path.write_text("invalid name")
                    try:
                        with patch("verify_pe.verify_release", return_value={}), \
                             patch("verify_pe.verify_native_pe"), \
                             patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                             contextlib.redirect_stdout(io.StringIO()), \
                             self.assertRaisesRegex(SystemExit, "invalid Windows archive component"):
                            runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                        self.assertFalse(out.exists())
                    finally:
                        path.unlink()
            # A sparse oversized ordinary source must not be buffered or published.
            oversized = root / "oversized-source.txt"
            with oversized.open("wb") as stream:
                stream.truncate(16 * 1024 * 1024 + 1)
            try:
                with patch("verify_pe.verify_release", return_value={}), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source size"):
                    runpy.run_path(str(scripts / "package.py"), run_name="__main__")
                self.assertFalse(out.exists())
            finally:
                oversized.unlink()
            # Even empty files consume ZIP metadata and memory. Limit the
            # number of source entries before any build snapshot is made.
            package_script = scripts / "package.py"
            original_script = package_script.read_text()
            package_script.write_text(original_script.replace(
                "MAX_SOURCE_FILES = 10000", "MAX_SOURCE_FILES = 1"))
            try:
                with patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "source file count"):
                    runpy.run_path(str(package_script), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                package_script.write_text(original_script)
            # Multiple individually valid source files must obey a total budget.
            package_script = scripts / "package.py"
            original_script = package_script.read_text()
            package_script.write_text(original_script.replace(
                "MAX_SOURCE_TOTAL_BYTES = 64 * 1024 * 1024", "MAX_SOURCE_TOTAL_BYTES = 32"))
            try:
                with patch("verify_pe.verify_release", return_value={}), \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "total source size"):
                    runpy.run_path(str(package_script), run_name="__main__")
                self.assertFalse(out.exists())
            finally:
                package_script.write_text(original_script)
            # Bound the aggregate legal snapshot before verification, not only
            # when assembling the final source ZIP.
            extra = root / "LICENSES/extra.txt"
            extra.write_bytes(b"x" * 24)
            package_script.write_text(original_script.replace(
                "MAX_SOURCE_TOTAL_BYTES = 64 * 1024 * 1024", "MAX_SOURCE_TOTAL_BYTES = 32"))
            try:
                with patch("verify_pe.verify_release", return_value={}) as release, \
                     patch("verify_pe.verify_native_pe"), \
                     patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                     contextlib.redirect_stdout(io.StringIO()), \
                     self.assertRaisesRegex(SystemExit, "legal snapshot budget"):
                    runpy.run_path(str(package_script), run_name="__main__")
                release.assert_not_called()
                self.assertFalse(out.exists())
            finally:
                extra.unlink()
                package_script.write_text(original_script)
            # A file above the verifier's cap must be refused before verification
            # or publication, not copied in full to the staging directory.
            with patch("verify_pe.MAX_IMAGE_BYTES", 8), \
                 patch("verify_pe.verify_release") as release, \
                 patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                 self.assertRaisesRegex(SystemExit, "snapshot size"):
                runpy.run_path(str(scripts / "package.py"), run_name="__main__")
            release.assert_not_called()
            self.assertFalse(out.exists())
            # Mutate documentation after writing the portable ZIP, before source packaging.
            original_zip = zipfile.ZipFile
            def mutate_docs(path, mode="r", *args, **kwargs):
                if mode == "w" and str(path).endswith("-Windows-x64-Portable.zip"):
                    (root / "README.md").write_text("changed between archives")
                return original_zip(path, mode, *args, **kwargs)
            with patch("zipfile.ZipFile", side_effect=mutate_docs), \
                 patch("verify_pe.verify_release", return_value={}), \
                 patch("verify_pe.verify_native_pe"), \
                 patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                 contextlib.redirect_stdout(io.StringIO()):
                runpy.run_path(str(package_script), run_name="__main__")
            with original_zip(out / "EmergMesh-Companion-0.4.0-Windows-x64-Portable.zip") as z:
                portable_doc = z.read("README.md")
            with original_zip(out / "EmergMesh-Companion-0.4.0-Source.zip") as z:
                self.assertEqual(z.read("EmergMesh-Companion-0.4.0/companion/native/README.md"), portable_doc)
            self.assertEqual(portable_doc, b"fixture")
            (root / "README.md").write_text("fixture")
            shutil.rmtree(out)
            with patch("verify_pe.verify_release", side_effect=verify_installer), \
                 patch("verify_pe.verify_native_pe", side_effect=verify_native), \
                 patch.object(sys, "argv", ["package.py", str(build), str(out)]), \
                 contextlib.redirect_stdout(io.StringIO()):
                runpy.run_path(str(scripts / "package.py"), run_name="__main__")
            self.assertEqual((out / names[0]).read_bytes(), originals[names[0]])
            self.assertEqual((out / "EmergMesh-Companion-0.4.0-Setup-x64.exe").read_bytes(),
                             originals[names[1]])
            with zipfile.ZipFile(out / "EmergMesh-Companion-0.4.0-Windows-x64-Portable.zip") as z:
                self.assertEqual(z.read(names[0]), originals[names[0]])
                self.assertEqual(z.read("NOTICE.md"), b"fixture")
            with zipfile.ZipFile(out / "EmergMesh-Companion-0.4.0-Windows-x64-Tests.zip") as z:
                self.assertEqual(z.read("NOTICE.md"), b"fixture")
                for name in names[2:]:
                    self.assertEqual(z.read(name), originals[name])
                    self.assertEqual(verified[name], originals[name])
            with zipfile.ZipFile(out / "EmergMesh-Companion-0.4.0-Source.zip") as z:
                self.assertEqual(z.read("EmergMesh-Companion-0.4.0/companion/native/NOTICE.md"),
                                 b"fixture")
                prefix = "EmergMesh-Companion-0.4.0/companion/native/LICENSES/"
                self.assertEqual(z.read(prefix + "original.txt"), b"original license")
                self.assertNotIn(prefix + "new.txt", z.namelist())
                self.assertFalse(any("/custom-build/" in name or "/custom-out/" in name or "/.emergmesh-package-" in name for name in z.namelist()))
            manifest = json.loads((out / "build-artifacts.json").read_text())
            self.assertTrue(manifest["embedded_resources"]["verified"])


if __name__ == "__main__":
    unittest.main()
