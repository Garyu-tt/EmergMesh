#!/usr/bin/env python3
"""Verify published media bytes and screenshot dimensions, not live UI provenance."""
import hashlib
import json
from pathlib import Path
import struct
import sys


def verify(root):
    root = root.resolve()
    seen = set()
    errors = []
    count = 0
    manifests = (
        ("docs/assets/screenshots/PROVENANCE.json", "files", True),
        ("design/public-identity/manifest.json", "assets", False),
    )
    for name, key, screenshot in manifests:
        try:
            entries = json.loads((root / name).read_text(encoding="utf-8"))[key]
            if not isinstance(entries, list) or not entries:
                raise ValueError("empty or invalid manifest")
            for entry in entries:
                try:
                    relative = Path(entry["file" if screenshot else "path"])
                    if screenshot and len(relative.parts) != 1:
                        raise ValueError("expected screenshot basename")
                    if relative.is_absolute() or ".." in relative.parts:
                        raise ValueError("unsafe asset path")
                    path = (root / ("docs/assets/screenshots" if screenshot else "") / relative).resolve()
                    if not path.is_relative_to(root) or path in seen:
                        raise ValueError("external or duplicate asset path")
                    seen.add(path)
                    data = path.read_bytes()
                    if hashlib.sha256(data).hexdigest() != entry["sha256"]:
                        raise ValueError("SHA-256 mismatch")
                    if screenshot:
                        if len(data) != entry["bytes"]:
                            raise ValueError("byte count mismatch")
                        if (len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n"
                                or data[8:16] != b"\x00\x00\x00\x0dIHDR"
                                or struct.unpack(">II", data[16:24]) != (entry["width"], entry["height"])):
                            raise ValueError("PNG dimensions/header mismatch")
                    count += 1
                except (OSError, KeyError, TypeError, ValueError, RuntimeError) as exc:
                    errors.append(f"{name}: {entry!r}: {exc}")
        except (OSError, KeyError, TypeError, ValueError) as exc:
            errors.append(f"{name}: {exc}")
    return count, errors


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    count, errors = verify(root)
    for error in errors:
        print(error, file=sys.stderr)
    print(f"{count} assets verified; {len(errors)} errors")
    sys.exit(bool(errors))
