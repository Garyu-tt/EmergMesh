#!/usr/bin/env python3
"""Verify the same pinned tool archives used by Exoboot Companion."""
import argparse
import hashlib
import json
import os
import pathlib
import stat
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
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("deps", type=pathlib.Path)
parser.add_argument("--build-layout", nargs=3, metavar=("LLVM_MINGW", "CMAKE", "NINJA"),
                    help="directory names selected by the build entrypoint")
args = parser.parse_args()
deps = args.deps.resolve()

def unique_lock_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise SystemExit(f"Duplicate dependency lock key: {key}")
        result[key] = value
    return result


pins = json.loads((project / "DEPENDENCIES.lock.json").read_text(),
                  object_pairs_hook=unique_lock_object)
if not isinstance(pins, dict):
    raise SystemExit("Dependency lock must be a JSON object")
missing = REQUIRED_TOOLS.keys() - pins.keys()
if missing:
    raise SystemExit(f"Missing required dependency pins: {', '.join(sorted(missing))}")
if args.build_layout is not None:
    for name, expected in zip(REQUIRED_TOOLS, args.build_layout):
        if not isinstance(pins[name], dict) or pins[name].get("directory") != expected:
            raise SystemExit(f"Build layout differs from dependency lock: {name}")
for name, record in pins.items():
    archive = deps / pathlib.Path(urllib.parse.urlsplit(record["url"]).path).name
    # A FIFO must not block the Linux build preflight. Validate the
    # opened descriptor, not a separate pre-open path observation.
    fd = os.open(archive, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise SystemExit(f"Dependency archive is not a regular file: {name}")
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != record["sha256"]:
        raise SystemExit(f"Dependency digest mismatch: {name}")
    extracted = deps / record["directory"]
    if not extracted.is_dir():
        raise SystemExit(f"Extracted dependency missing: {name}")
    for relative in REQUIRED_TOOLS.get(name, ()):
        tool = extracted / relative
        if not tool.is_file() or not os.access(tool, os.X_OK):
            raise SystemExit(f"Extracted executable missing or not executable: {name}/{relative}")
    print(f"Verified {name} {record['version']}")
