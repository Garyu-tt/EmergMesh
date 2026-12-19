"""Offline controls for the actual Companion CI ExoUI checkout guards.

Run from the repository with Python 3 and Git Bash (no credentials required):
    python3 companion/native/tests/test_exoui_checkout_guard.py
"""
import os
import hashlib
import importlib.util
import json
import sys
import zipfile
from unittest import mock
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

WORKFLOW = Path(__file__).resolve().parents[3] / ".github/workflows/companion-native.yml"
DEP = "companion/native/dependencies/exoui"


def scripts(workflow, step):
    pattern = rf"^      - name: {re.escape(step)}\n(?:.*\n)*?        run: \|\n((?:          [^\n]*\n)+)"
    return ["\n".join(line[10:] for line in block.splitlines()) + "\n"
            for block in re.findall(pattern, workflow, re.MULTILINE)]


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def commit(root):
    git(root, "init", "-q")
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-qm", "fixture")
    return git(root, "rev-parse", "HEAD")


def run_script(root, script, **env):
    return subprocess.run(["bash", "-eo", "pipefail", "-c", script],
                          cwd=root, env={**os.environ, **env}, text=True,
                          capture_output=True, timeout=15)


class CheckoutGuards(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.output = self.root / "output"
        self.dep = self.root / DEP
        commit(self.root)
        self.dep.mkdir(parents=True)
        workflow = WORKFLOW.read_text(encoding="utf-8")
        self.pin_scripts = scripts(workflow, "Read exact ExoUI dependency")
        self.verify_scripts = scripts(workflow, "Verify checked out ExoUI identity")
        self.assertEqual(len(self.pin_scripts), 2)
        self.assertEqual(len(self.verify_scripts), 2)

    def test_missing_key_and_gitlink_fail_closed(self):
        for script in self.pin_scripts:
            for present in ("false", "true"):
                with self.subTest(present=present, script=script):
                    result = run_script(self.root, script, HAS_EXOUI_KEY=present,
                                        GITHUB_OUTPUT=str(self.output))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(self.output.exists())

    def test_exact_gitlink_extracted_for_both_jobs(self):
        sha = commit(self.dep)
        git(self.root, "update-index", "--add", "--cacheinfo", f"160000,{sha},{DEP}")
        git(self.root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "-qm", "pin")
        for script in self.pin_scripts:
            with self.subTest(script=script):
                self.output.unlink(missing_ok=True)
                denied = run_script(self.root, script, HAS_EXOUI_KEY="false",
                                    GITHUB_OUTPUT=str(self.output))
                self.assertNotEqual(denied.returncode, 0)
                self.assertFalse(self.output.exists())
                result = run_script(self.root, script, HAS_EXOUI_KEY="true",
                                    GITHUB_OUTPUT=str(self.output))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.output.read_text(), f"sha={sha}\n")

    def test_parent_repository_is_not_dependency(self):
        sha = git(self.root, "rev-parse", "HEAD")
        for script in self.verify_scripts:
            with self.subTest(script=script):
                result = run_script(self.root, script, EXPECTED_EXOUI_SHA=sha)
                self.assertNotEqual(result.returncode, 0)

    def test_only_exact_dependency_revision_is_accepted(self):
        sha = commit(self.dep)
        for script in self.verify_scripts:
            for expected, accepted in ((sha, True), ("0" * 40, False), ("", False)):
                with self.subTest(expected=expected, script=script):
                    result = run_script(self.root, script, EXPECTED_EXOUI_SHA=expected)
                    self.assertEqual(result.returncode == 0, accepted, result.stderr)


class PublicArtifacts(unittest.TestCase):
    PUBLIC_PATHS = {
        "dist/native/EmergMeshCompanion.exe",
        "dist/native/EmergMesh-Companion-*-Windows-x64-Portable.zip",
        "dist/native/EmergMesh-Companion-*-Setup-x64.exe",
        "dist/native/EmergMesh-Companion-*-Windows-x64-Tests.zip",
        "dist/native/SHA256SUMS-public.txt",
    }

    def assert_public_uploads(self, workflow):
        uploads = re.findall(r"uses: actions/upload-artifact@v4\n(?:        .*\n)+", workflow)
        self.assertEqual(len(uploads), 1)
        for block in uploads:
            self.assertIn("          path: |\n", block)
            paths = [line.strip() for line in block.splitlines()
                     if line.startswith("            ")]
            self.assertCountEqual(paths, self.PUBLIC_PATHS)

    def test_upload_lists_only_public_artifacts(self):
        self.assert_public_uploads(WORKFLOW.read_text(encoding="utf-8"))

    def test_guard_rejects_unexpected_literal_private_path(self):
        workflow = WORKFLOW.read_text(encoding="utf-8")
        altered = workflow.replace("            dist/native/SHA256SUMS-public.txt\n",
                                   "            dist/native/SHA256SUMS-public.txt\n"
                                   "            companion/native/dependencies/exoui/CMakeLists.txt\n")
        self.assertNotEqual(altered, workflow)
        with self.assertRaises(AssertionError):
            self.assert_public_uploads(altered)


class PackagePublicMode(unittest.TestCase):
    """Execute the real packager; only PE and dependency qualification are mocked."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        scripts_dir = WORKFLOW.parents[2] / "companion/native/scripts"
        # Import by file so this cannot accidentally test an unrelated package module.
        spec = importlib.util.spec_from_file_location("companion_packager", scripts_dir / "package.py")
        self.pkg = importlib.util.module_from_spec(spec)
        with mock.patch.object(sys, "path", [str(scripts_dir), *sys.path]):
            spec.loader.exec_module(self.pkg)
        self.native = self.root / "companion/native"
        self.native.mkdir(parents=True)
        (self.native / "LICENSES").mkdir()
        (self.native / "NOTICE.md").write_text("notice")
        (self.native / "README.md").write_text("native readme")
        (self.native / "LICENSES/LICENSE.txt").write_text("license")
        self.build = self.root / "build"
        self.build.mkdir()
        for name in ("EmergMeshCompanion.exe", "EmergMeshSetup.exe", *self.pkg.TEST_NAMES):
            (self.build / name).write_bytes(name.encode())
        self.out = self.root / "output"
        self.provenance = {
            "repository": "https://github.com/Garyu-tt/ExoUI",
            "locked_commit": "1" * 40,
            "source_tree_sha256": "2" * 64,
            "files": {"include/exoui/private-fixture.hpp": {"bytes": 7}},
            "source_selection": "private fixture",
        }
        for name, replacement in (
            ("ROOT", self.native), ("REPOSITORY", self.root),
            ("verify_native_pe", mock.Mock()), ("verify_release", mock.Mock(return_value={})),
            ("dependency", mock.Mock(return_value=(self.root / "exo", {"private-fixture.hpp": b"private"}, self.provenance))),
            ("validate_notices", mock.Mock()),
        ):
            patcher = mock.patch.object(self.pkg, name, replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_public_packaging_does_not_construct_source_bundle(self):
        with mock.patch.object(self.pkg, "source_bundle", side_effect=AssertionError("source bundle called")):
            result = self.pkg.package(self.build, self.out, include_source=False)
        self.pkg.dependency.assert_called_once_with(self.build, require_lock=True)
        version = self.pkg.VERSION
        public = {
            "EmergMeshCompanion.exe",
            f"EmergMesh-Companion-{version}-Windows-x64-Portable.zip",
            f"EmergMesh-Companion-{version}-Setup-x64.exe",
            f"EmergMesh-Companion-{version}-Windows-x64-Tests.zip",
        }
        self.assertEqual({p.name for p in self.out.iterdir()}, public | {"SHA256SUMS.txt", "build-artifacts.json"})
        self.assertFalse(result["source_complete_without_private_clone"])
        self.assertEqual(set(result["exoui"]), {"repository", "locked_commit", "source_tree_sha256"})
        self.assertEqual(json.loads((self.out / "build-artifacts.json").read_text()), result)
        self.assertEqual({record["file"] for record in result["artifacts"]}, public)
        self.assertCountEqual((self.out / "SHA256SUMS.txt").read_text().splitlines(),
                              [f"{hashlib.sha256((self.out / name).read_bytes()).hexdigest()}  {name}" for name in public])
        for path in self.out.glob("*.zip"):
            with zipfile.ZipFile(path) as archive:
                self.assertIsNone(archive.testzip())
                self.assertFalse(any("private-fixture" in name for name in archive.namelist()))
                for member in archive.namelist():
                    self.assertNotIn(b"private", archive.read(member))

    def test_public_packaging_rejects_stale_private_archive(self):
        self.out.mkdir()
        stale = self.out / f"EmergMesh-Companion-{self.pkg.VERSION}-Source.zip"
        stale.write_bytes(b"existing private archive")
        with mock.patch.object(self.pkg, "source_bundle", side_effect=AssertionError("source bundle called")):
            with self.assertRaisesRegex(ValueError, "unexpected entries"):
                self.pkg.package(self.build, self.out, include_source=False)
        self.assertEqual(list(self.out.iterdir()), [stale])
        self.assertEqual(stale.read_bytes(), b"existing private archive")

    def test_private_packaging_retains_source_bundle(self):
        with mock.patch.object(self.pkg, "source_bundle", return_value={"fixture/private.hpp": b"private"}) as bundle:
            result = self.pkg.package(self.build, self.out)
        bundle.assert_called_once()
        self.assertTrue(result["source_complete_without_private_clone"])
        self.assertEqual(result["exoui"], self.provenance)
        with zipfile.ZipFile(self.out / f"EmergMesh-Companion-{self.pkg.VERSION}-Source.zip") as archive:
            self.assertEqual(archive.read("fixture/private.hpp"), b"private")

    def test_public_repackage_preserves_full_private_output(self):
        with mock.patch.object(self.pkg, "source_bundle", return_value={"fixture/private.hpp": b"private"}) as bundle:
            self.pkg.package(self.build, self.out)
            before = {p.name: p.read_bytes() for p in self.out.iterdir()}
            with self.assertRaisesRegex(ValueError, "unexpected entries"):
                self.pkg.package(self.build, self.out, include_source=False)
            bundle.assert_called_once()
        self.assertEqual({p.name: p.read_bytes() for p in self.out.iterdir()}, before)


if __name__ == "__main__":
    unittest.main()
