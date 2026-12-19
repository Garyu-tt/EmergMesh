#!/usr/bin/env python3
"""Exercise dependency archive verification without downloading a toolchain."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/verify_dependencies.py"


class ArchiveVerification(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        (root / "scripts").mkdir()
        self.script = root / "scripts" / SCRIPT.name
        shutil.copyfile(SCRIPT, self.script)
        self.deps = root / "deps"
        self.deps.mkdir()
        (self.deps / "extracted").mkdir()
        self.archive = self.deps / "tool.tar"
        (root / "DEPENDENCIES.lock.json").write_text(json.dumps({
            "fixture": {"url": "https://example.invalid/tool.tar",
                        "sha256": hashlib.sha256(b"archive").hexdigest(),
                        "directory": "extracted", "version": "1"}
        }), encoding="utf-8")

    def verify(self):
        return subprocess.run([sys.executable, str(self.script), str(self.deps)],
                              capture_output=True, text=True, timeout=5)

    def test_valid_archive(self):
        self.archive.write_bytes(b"archive")
        self.assertEqual(self.verify().returncode, 0)

    def test_corrupt_archive(self):
        self.archive.write_bytes(b"corrupt")
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("digest mismatch", result.stderr)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "requires POSIX FIFO")
    def test_fifo_without_writer(self):
        os.mkfifo(self.archive)
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not a regular file", result.stderr)


if __name__ == "__main__":
    unittest.main()
