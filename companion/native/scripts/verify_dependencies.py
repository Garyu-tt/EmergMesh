#!/usr/bin/env python3
"""Verify the same pinned tool archives used by Exoboot Companion."""
import hashlib
import json
import os
import pathlib
import sys
import urllib.parse

# Match the executables selected by build_server.sh and windows-x64.cmake.
REQUIRED_TOOLS = {
    "llvm_mingw": ("bin/x86_64-w64-mingw32-clang",
                   "bin/x86_64-w64-mingw32-clang++",
                   "bin/x86_64-w64-mingw32-windres", "bin/llvm-strip"),
    "cmake": ("bin/cmake",),
    "ninja": ("ninja",),
}

project = pathlib.Path(__file__).resolve().parents[1]
deps = pathlib.Path(sys.argv[1]).resolve()
pins = json.loads((project / "DEPENDENCIES.lock.json").read_text())
for name, record in pins.items():
    archive = deps / pathlib.Path(urllib.parse.urlsplit(record["url"]).path).name
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != record["sha256"]:
        raise SystemExit(f"Dependency digest mismatch: {name}")
    extracted = deps / record["directory"]
    if not extracted.is_dir() or not extracted.resolve().is_relative_to(deps):
        raise SystemExit(f"Extracted dependency missing: {name}")
    for relative in REQUIRED_TOOLS.get(name, ()):
        tool = extracted / relative
        if (not tool.is_file() or not tool.resolve().is_relative_to(extracted.resolve())
                or not os.access(tool, os.X_OK)):
            raise SystemExit(f"Extracted executable missing or not executable: {name}/{relative}")
    print(f"Verified {name} {record['version']}")
