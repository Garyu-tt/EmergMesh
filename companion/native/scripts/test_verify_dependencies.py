"""Test dependency preflight without downloading or executing toolchains."""
import hashlib
import json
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

    def run_check(self):
        return subprocess.run([sys.executable, str(self.script), str(self.deps)],
                              capture_output=True, text=True)

    def test_complete_fixture(self):
        self.assertEqual(self.run_check().returncode, 0)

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

    def test_external_tool_link_is_refused(self):
        tool = self.deps / "ninja/ninja"
        outside = self.deps.parent / "external-ninja"
        tool.rename(outside)
        tool.symlink_to(outside)
        self.assertNotEqual(self.run_check().returncode, 0)

    def test_internal_tool_link_is_allowed(self):
        tool = self.deps / "ninja/ninja"
        tool.rename(tool.with_name("real-ninja"))
        tool.symlink_to("real-ninja")
        self.assertEqual(self.run_check().returncode, 0)

    def test_external_extracted_directory_is_refused(self):
        directory = self.deps / "ninja"
        outside = self.deps.parent / "external-dir"
        directory.rename(outside)
        directory.symlink_to(outside, target_is_directory=True)
        self.assertNotEqual(self.run_check().returncode, 0)

    def test_corrupt_archive(self):
        (self.deps / "ninja.zip").write_bytes(b"bad")
        self.assertNotEqual(self.run_check().returncode, 0)


if __name__ == "__main__":
    unittest.main()
