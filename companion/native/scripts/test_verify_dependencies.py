"""Test dependency preflight without downloading or executing toolchains."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("verify_dependencies.py")
TOOLS = {
    "llvm_mingw": ("bin/x86_64-w64-mingw32-clang",
                   "bin/x86_64-w64-mingw32-clang++",
                   "bin/x86_64-w64-mingw32-windres", "bin/llvm-strip"),
    "cmake": ("bin/cmake",),
    "ninja": ("ninja",),
}


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux cross-build preflight")
class DependencyPreflight(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        scripts = root / "scripts"
        scripts.mkdir()
        self.script = scripts / SCRIPT.name
        shutil.copyfile(SCRIPT, self.script)
        self.deps = root / "deps"
        self.deps.mkdir()
        pins = {}
        for name, paths in TOOLS.items():
            data = name.encode()
            archive = self.deps / (name + ".zip")
            archive.write_bytes(data)
            pins[name] = dict(version="test", url="https://example.invalid/" + archive.name,
                              sha256=hashlib.sha256(data).hexdigest(), directory=name)
            for path in paths:
                tool = self.deps / name / path
                tool.parent.mkdir(parents=True, exist_ok=True)
                tool.write_bytes(b"fixture")
                tool.chmod(0o755)
        (root / "DEPENDENCIES.lock.json").write_text(json.dumps(pins))

    def run_check(self, *args):
        return subprocess.run([sys.executable, str(self.script), str(self.deps), *args],
                              capture_output=True, text=True, timeout=3)

    def test_complete_fixture(self):
        self.assertEqual(self.run_check().returncode, 0)

    def test_missing_required_pins(self):
        lock = self.script.parent.parent / "DEPENDENCIES.lock.json"
        pins = json.loads(lock.read_text())
        for missing in (set(TOOLS), *({name} for name in TOOLS)):
            with self.subTest(missing=missing):
                lock.write_text(json.dumps({k: v for k, v in pins.items() if k not in missing}))
                result = self.run_check()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Missing required dependency pins", result.stderr)

    def test_duplicate_lock_keys_are_refused(self):
        lock = self.script.parent.parent / "DEPENDENCIES.lock.json"
        pins = json.loads(lock.read_text())
        original = json.dumps(pins)
        variants = [
            original[:-1] + ', "ninja": ' + json.dumps(pins["ninja"]) + '}',
            original.replace('"version": "test"', '"version": "other", "version": "test"', 1),
        ]
        for raw in variants:
            with self.subTest(raw=raw):
                lock.write_text(raw)
                result = self.run_check()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Duplicate dependency lock key", result.stderr)

    def test_build_layout_must_match_verified_directories(self):
        valid = ("--build-layout", "llvm_mingw", "cmake", "ninja")
        self.assertEqual(self.run_check(*valid).returncode, 0)
        for index in range(1, 4):
            with self.subTest(index=index):
                args = list(valid)
                args[index] += "-unverified"
                result = self.run_check(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Build layout differs from dependency lock", result.stderr)

    def test_missing_compiler(self):
        (self.deps / "llvm_mingw/bin/x86_64-w64-mingw32-clang++").unlink()
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("clang++", result.stderr)

    def test_nonexecutable_ninja(self):
        (self.deps / "ninja/ninja").chmod(0o644)
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ninja", result.stderr)

    def test_tool_is_directory(self):
        tool = self.deps / "cmake/bin/cmake"
        tool.unlink()
        tool.mkdir()
        self.assertNotEqual(self.run_check().returncode, 0)

    def test_archive_fifo_is_refused_without_blocking(self):
        archive = self.deps / "ninja.zip"
        archive.unlink()
        os.mkfifo(archive)
        result = self.run_check()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("regular file", result.stderr)

    def test_corrupt_archive(self):
        (self.deps / "ninja.zip").write_bytes(b"bad")
        self.assertNotEqual(self.run_check().returncode, 0)


if __name__ == "__main__":
    unittest.main()
