#!/usr/bin/env python3
"""Verify the same pinned tool archives used by Exoboot Companion."""
import hashlib
import os
import stat
import json
import pathlib
import sys
import urllib.parse

project = pathlib.Path(__file__).resolve().parents[1]
deps = pathlib.Path(sys.argv[1]).resolve()
pins = json.loads((project / "DEPENDENCIES.lock.json").read_text())
for name, record in pins.items():
    archive = deps / pathlib.Path(urllib.parse.urlsplit(record["url"]).path).name
    fd = os.open(archive, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise SystemExit(f"Dependency archive is not a regular file: {name}")
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != record["sha256"]:
        raise SystemExit(f"Dependency digest mismatch: {name}")
    if not (deps / record["directory"]).is_dir():
        raise SystemExit(f"Extracted dependency missing: {name}")
    print(f"Verified {name} {record['version']}")
