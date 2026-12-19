"""Offline controls for the actual Companion CI ExoUI checkout guards.

Run from the repository with Python 3 and Git Bash (no credentials required):
    python3 companion/native/tests/test_exoui_checkout_guard.py
"""
import hashlib
import os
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


    def public_checksum_script(self):
        matches = scripts(WORKFLOW.read_text(encoding="utf-8"),
                          "Write checksums for the public artifact only")
        self.assertEqual(len(matches), 1)
        return matches[0]

    def checksum_fixture(self, root):
        dist = root / "dist/native"
        dist.mkdir(parents=True)
        public = {
            "EmergMeshCompanion.exe": b"exe",
            "EmergMesh-Companion-0.6.0-Windows-x64-Portable.zip": b"portable",
            "EmergMesh-Companion-0.6.0-Setup-x64.exe": b"setup",
            "EmergMesh-Companion-0.6.0-Windows-x64-Tests.zip": b"tests",
        }
        private = {
            "EmergMesh-Companion-0.6.0-Source.zip": b"private source",
            "build-artifacts.json": b"private paths",
            "SHA256SUMS.txt": b"private checksums",
        }
        for name, payload in {**public, **private}.items():
            (dist / name).write_bytes(payload)
        return dist, public

    def test_public_checksum_contents(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dist, public = self.checksum_fixture(root)
            result = run_script(root, self.public_checksum_script())
            self.assertEqual(result.returncode, 0, result.stderr)
            actual = (dist / "SHA256SUMS-public.txt").read_text().splitlines()
            expected = [f"{hashlib.sha256(data).hexdigest()}  {name}"
                        for name, data in public.items()]
            self.assertCountEqual(actual, expected)

    def test_public_checksums_fail_on_missing_or_duplicate_artifact(self):
        for fault in ("missing", "duplicate"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                dist, public = self.checksum_fixture(root)
                if fault == "missing":
                    (dist / next(iter(public))).unlink()
                else:
                    (dist / "EmergMesh-Companion-0.5.0-Windows-x64-Portable.zip").write_bytes(b"extra")
                result = run_script(root, self.public_checksum_script())
                self.assertNotEqual(result.returncode, 0, result.stdout)


if __name__ == "__main__":
    unittest.main()
