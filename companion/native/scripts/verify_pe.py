#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Verify native x64 PE files and the installer's exact embedded release inputs.

CLI: verify_pe.py SETUP APP SOURCE_ROOT
SOURCE_ROOT is companion/native. Public API: verify_release(setup, app, root)
returns a JSON-serializable receipt or raises PEVerificationError. Files are read
only; no Windows API, process execution, third-party module or network is used.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import struct
import sys

MAX_IMAGE_BYTES = 256 * 1024 * 1024
MAX_NOTICE_BYTES = 8 * 1024 * 1024
MAX_SECTIONS = 96
MAX_DIRECTORY_ENTRIES = 4096
MAX_LANGUAGES = 32


class PEVerificationError(ValueError):
    """The image or embedded installer payload is invalid or does not match."""


def _read(path: Path, limit: int) -> bytes:
    try:
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
    except OSError as error:
        raise PEVerificationError(f"Cannot read {path}: {error}") from error
    if not data or len(data) > limit:
        raise PEVerificationError(f"{path}: expected a nonempty file of at most {limit} bytes")
    return data


def _sha(data: bytes | memoryview) -> str:
    return hashlib.sha256(data).hexdigest()


class _PE:
    """Only PE32+ headers, section mapping and the three-level resource tree."""

    def __init__(self, path: Path):
        self.path = path
        self.data = _read(path, MAX_IMAGE_BYTES)
        data = self.data
        self._bounds(data, 0, 64, "DOS header")
        if data[:2] != b"MZ":
            self._fail("missing DOS MZ signature")
        pe = self._u32(data, 0x3C, "PE header offset")
        if pe < 64:
            self._fail("PE header overlaps DOS header")
        if pe % 8:
            self._fail("unaligned PE header")
        self._bounds(data, pe, 24, "PE/COFF header")
        if data[pe:pe + 4] != b"PE\0\0":
            self._fail("missing PE signature")
        machine, section_count = struct.unpack_from("<HH", data, pe + 4)
        optional_size, characteristics = struct.unpack_from("<HH", data, pe + 20)
        if machine != 0x8664:
            self._fail(f"expected AMD64 machine 0x8664, got 0x{machine:04x}")
        if not characteristics & 0x0002 or characteristics & 0x2000:
            self._fail("expected an executable image, not a DLL")
        if not 1 <= section_count <= MAX_SECTIONS:
            self._fail("invalid or excessive section count")
        optional = pe + 24
        self._bounds(data, optional, optional_size, "optional header")
        if optional_size < 112 or self._u16(data, optional, "PE magic") != 0x20B:
            self._fail("expected a PE32+ optional header")
        directory_count = self._u32(data, optional + 108, "data-directory count")
        if directory_count > 16 or 112 + directory_count * 8 > optional_size:
            self._fail("invalid data-directory table")
        self.headers_size = self._u32(data, optional + 60, "header size")
        if not self.headers_size or self.headers_size > len(data):
            self._fail("invalid SizeOfHeaders")
        image_size = self._u32(data, optional + 56, "image size")
        if image_size < self.headers_size:
            self._fail("SizeOfImage does not contain headers")
        self.sections = []
        section_table = optional + optional_size
        self._bounds(data, section_table, section_count * 40, "section table")
        if section_table + section_count * 40 > self.headers_size:
            self._fail("section table extends beyond SizeOfHeaders")
        for index in range(section_count):
            offset = section_table + index * 40
            virtual_size, address, raw_size, raw_offset = struct.unpack_from("<IIII", data, offset + 8)
            if address + max(virtual_size, raw_size) > 0x100000000:
                self._fail("section RVA range overflows")
            extent = max(virtual_size, raw_size)
            if extent and address + extent > image_size:
                self._fail("section RVA exceeds SizeOfImage")
            if extent and address < self.headers_size:
                self._fail("section RVA overlaps headers")
            if raw_size:
                self._bounds(data, raw_offset, raw_size, "section raw data")
                if raw_offset < self.headers_size:
                    self._fail("section raw data overlaps headers")
            for other_address, other_extent, other_raw, other_size in self.sections:
                if extent and other_extent and address < other_address + other_extent and other_address < address + extent:
                    self._fail("overlapping section RVA ranges")
                if raw_size and other_size and raw_offset < other_raw + other_size and other_raw < raw_offset + raw_size:
                    self._fail("overlapping section raw data")
            self.sections.append((address, extent, raw_offset, raw_size))
        self.resource_rva = self.resource_size = 0
        if directory_count >= 3:
            self.resource_rva, self.resource_size = struct.unpack_from("<II", data, optional + 112 + 2 * 8)
        if bool(self.resource_rva) != bool(self.resource_size):
            self._fail("incomplete resource data directory")
        if self.resource_rva:
            if self.resource_rva % 4:
                self._fail("unaligned resource directory RVA")
            if self.resource_size < 16:
                self._fail("resource directory header is truncated")
            self._rva(self.resource_rva, self.resource_size)
        self.resource: memoryview | None = None
        # Accumulate spans of successfully inspected RCDATA paths so a
        # payload cannot masquerade as metadata of a different required ID.
        self._resource_metadata_spans: set[tuple[int, int]] = set()
        self._resource_name_spans: set[tuple[int, int]] = set()
        self._resource_payload_spans: set[tuple[int, int]] = set()

    def _fail(self, message: str):
        raise PEVerificationError(f"{self.path}: {message}")

    def _bounds(self, data, offset: int, size: int, what: str):
        if offset < 0 or size < 0 or offset > len(data) or size > len(data) - offset:
            self._fail(f"{what} is outside the file/resource bounds")

    def _u16(self, data, offset: int, what: str) -> int:
        self._bounds(data, offset, 2, what)
        return struct.unpack_from("<H", data, offset)[0]

    def _u32(self, data, offset: int, what: str) -> int:
        self._bounds(data, offset, 4, what)
        return struct.unpack_from("<I", data, offset)[0]

    def _rva(self, address: int, size: int) -> int:
        if not address or not size or address + size > 0x100000000:
            self._fail("invalid resource RVA/size")
        candidates = []
        # Release resources must be backed by a section, not DOS/PE headers.
        if address < self.headers_size:
            self._fail("resource RVA overlaps headers")
        for virtual, extent, raw, raw_size in self.sections:
            delta = address - virtual
            if 0 <= delta < extent and size <= extent - delta:
                if delta > raw_size or size > raw_size - delta:
                    self._fail("resource points into uninitialized section bytes")
                candidates.append(raw + delta)
        if len(candidates) != 1:
            self._fail("resource RVA is unmapped or ambiguously mapped")
        self._bounds(self.data, candidates[0], size, "resource data")
        return candidates[0]

    def _directory(self, offset: int, name_spans: set[tuple[int, int]] | None = None) -> list[tuple[int | None, bool, int]]:
        data = self.resource
        assert data is not None
        if offset % 4:
            self._fail("unaligned resource directory")
        self._bounds(data, offset, 16, "resource directory")
        if self._u32(data, offset, "resource directory characteristics"):
            self._fail("reserved resource directory flags are nonzero")
        named, numeric = struct.unpack_from("<HH", data, offset + 12)
        count = named + numeric
        if count > MAX_DIRECTORY_ENTRIES:
            self._fail("excessive resource directory entry count")
        self._bounds(data, offset + 16, count * 8, "resource directory entries")
        entries = []
        previous_id = -1
        previous_name: bytes | None = None
        for index in range(count):
            name, destination = struct.unpack_from("<II", data, offset + 16 + index * 8)
            is_named = bool(name & 0x80000000)
            if is_named != (index < named):
                self._fail("resource name/ID ordering is malformed")
            if is_named:
                string_offset = name & 0x7FFFFFFF
                if string_offset % 2:
                    self._fail("unaligned resource name")
                length = self._u16(data, string_offset, "resource name length")
                self._bounds(data, string_offset + 2, length * 2, "resource name")
                if name_spans is not None:
                    name_spans.add((string_offset, string_offset + 2 + length * 2))
                # Compare UTF-16 code units in numeric order, not the
                # little-endian byte representation or locale collation.
                name = bytes(data[string_offset + 2:string_offset + 2 + length * 2])
                sort_key = name.decode("utf-16-le", errors="surrogatepass").encode(
                    "utf-16-be", errors="surrogatepass")
                if previous_name is not None:
                    if sort_key == previous_name:
                        self._fail("duplicate named resource entry")
                    if sort_key < previous_name:
                        self._fail("invalid resource name ordering")
                previous_name = sort_key
                ordinal = None
            else:
                ordinal = name
                if ordinal > 0xFFFF or ordinal <= previous_id:
                    self._fail("invalid numeric resource ID ordering or duplicate")
                previous_id = ordinal
            entries.append((ordinal, bool(destination & 0x80000000), destination & 0x7FFFFFFF))
        return entries

    def _child(self, offset: int, ordinal: int, label: str, name_spans: set[tuple[int, int]]) -> int:
        for identity, directory, destination in self._directory(offset, name_spans):
            if identity == ordinal:
                if not directory:
                    self._fail(f"{label}: expected a child resource directory")
                return destination
        self._fail(f"missing {label}")

    def rcdata(self, ordinal: int) -> list[tuple[int, memoryview]]:
        if self.resource is None:
            if not self.resource_rva or not self.resource_size:
                self._fail("missing resource data directory")
            offset = self._rva(self.resource_rva, self.resource_size)
            self.resource = memoryview(self.data)[offset:offset + self.resource_size]
        name_spans: set[tuple[int, int]] = set()
        types = self._child(0, 10, "RCDATA type 10", name_spans)
        languages = self._child(types, ordinal, f"RCDATA {ordinal}", name_spans)
        if types == 0 or languages in (0, types):
            self._fail("cyclic RCDATA directory")
        entries = self._directory(languages, name_spans)
        # The selected directories and their leaf records must be disjoint.
        # Otherwise directory header bytes can double as a data entry.
        spans = []
        for directory_offset in (0, types, languages):
            named, numeric = struct.unpack_from("<HH", self.resource, directory_offset + 12)
            spans.append((directory_offset, directory_offset + 16 + 8 * (named + numeric)))
        if any(start < other_end and other_start < end
               for index, (start, end) in enumerate(spans)
               for other_start, other_end in spans[:index]):
            self._fail("overlapping resource metadata")
        if not 1 <= len(entries) <= MAX_LANGUAGES:
            self._fail(f"RCDATA {ordinal}: invalid or excessive language count")
        results = []
        leaf_offsets = set()
        payload_spans = []
        for language, directory, offset in entries:
            if language is None or directory:
                self._fail(f"RCDATA {ordinal}: expected a numeric language leaf")
            if offset % 4:
                self._fail("unaligned resource data entry")
            self._bounds(self.resource, offset, 16, "resource data entry")
            if any(offset < end and start < offset + 16 for start, end in spans):
                self._fail("overlapping resource metadata")
            # Exact aliases may share a leaf, but distinct records cannot
            # reinterpret overlapping bytes as independent data entries.
            if any(previous != offset and abs(previous - offset) < 16
                   for previous in leaf_offsets):
                self._fail("overlapping resource metadata")
            leaf_offsets.add(offset)
            address, size, _codepage, reserved = struct.unpack_from("<IIII", self.resource, offset)
            if reserved:
                self._fail("resource data entry reserved field is nonzero")
            location = self._rva(address, size)
            payload_spans.append((address - self.resource_rva, address - self.resource_rva + size))
            results.append((language, memoryview(self.data)[location:location + size]))
        metadata = set(spans) | {(offset, offset + 16) for offset in leaf_offsets}
        # Shared exact spans are valid; partially overlapping records from
        # separate resource IDs are not.
        if any((start, end) != (old_start, old_end)
               and start < old_end and old_start < end
               for start, end in metadata
               for old_start, old_end in self._resource_metadata_spans):
            self._fail("overlapping resource metadata")
        all_metadata = self._resource_metadata_spans | metadata
        all_names = self._resource_name_spans | name_spans
        # Exact shared strings are fine (the set deduplicates them), but
        # distinct name records cannot reinterpret each other's bytes.
        ordered_names = sorted(all_names)
        if any(end > next_start for (_, end), (next_start, _) in
               zip(ordered_names, ordered_names[1:])):
            self._fail("overlapping resource names")
        if any(start < meta_end and meta_start < end
               for start, end in all_names for meta_start, meta_end in all_metadata):
            self._fail("resource name overlaps resource metadata")
        all_payloads = self._resource_payload_spans | set(payload_spans)
        if any(start < meta_end and meta_start < end
               for start, end in all_payloads for meta_start, meta_end in all_metadata | all_names):
            self._fail("payload overlaps resource metadata")
        self._resource_metadata_spans = all_metadata
        self._resource_name_spans = all_names
        self._resource_payload_spans = all_payloads
        return results


def verify_native_pe(path: str | Path) -> dict:
    """Validate PE32+ AMD64 executable headers and return its size/hash."""
    image = _PE(Path(path))
    return {"bytes": len(image.data), "sha256": _sha(image.data), "format": "PE32+ AMD64 executable"}


def verify_release(setup: str | Path, app: str | Path, source_root: str | Path) -> dict:
    """Require every installer RCDATA 101..105 language to match release bytes."""
    installer, application = _PE(Path(setup)), _PE(Path(app))
    root = Path(source_root)
    expected = {
        101: ("application", application.data),
        102: ("LICENSES/GPL-2.0-only.txt", _read(root / "LICENSES/GPL-2.0-only.txt", MAX_NOTICE_BYTES)),
        103: ("NOTICE.md", _read(root / "NOTICE.md", MAX_NOTICE_BYTES)),
        104: ("LICENSES/Exoboot-artwork-LICENSES.md", _read(root / "LICENSES/Exoboot-artwork-LICENSES.md", MAX_NOTICE_BYTES)),
        105: ("LICENSES/LLVM-MinGW-runtime.txt", _read(root / "LICENSES/LLVM-MinGW-runtime.txt", MAX_NOTICE_BYTES)),
    }
    resources = {}
    for ordinal, (label, wanted) in expected.items():
        variants = []
        wanted_sha = _sha(wanted)
        for language, actual in installer.rcdata(ordinal):
            actual_sha = _sha(actual)
            if actual != wanted:
                raise PEVerificationError(
                    f"RCDATA {ordinal}, language 0x{language:04x}: embedded {len(actual)} bytes "
                    f"SHA-256 {actual_sha} differs from {label} ({len(wanted)} bytes, SHA-256 {wanted_sha}). "
                    "Rebuild installer resources from the final payload and notices.")
            variants.append({"language": f"0x{language:04x}", "bytes": len(actual), "sha256": actual_sha})
        resources[str(ordinal)] = {"input": label, "variants": variants}
    return {"verified": True, "format": "PE32+ AMD64 executable",
            "setup": {"bytes": len(installer.data), "sha256": _sha(installer.data)},
            "application": {"bytes": len(application.data), "sha256": _sha(application.data)},
            "resources": resources}


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 3:
        print("Usage: verify_pe.py SETUP APP SOURCE_ROOT", file=sys.stderr)
        return 2
    try:
        print(json.dumps(verify_release(*args), ensure_ascii=False, indent=2))
    except PEVerificationError as error:
        print("PE verification failed: " + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
