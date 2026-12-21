"""Offline controls for the actual Companion CI ExoUI checkout guards.

Run from the repository with Python 3 and Git Bash (no credentials required):
    python3 companion/native/tests/test_exoui_checkout_guard.py
"""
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


    def test_checksum_manifest_matches_current_public_files(self):
        import hashlib
        workflow = WORKFLOW.read_text(encoding="utf-8")
        checks = scripts(workflow, "Write checksums for the public artifact only")
        self.assertEqual(len(checks), 1)
        names = ["EmergMeshCompanion.exe",
                 "EmergMesh-Companion-0.5.0-Windows-x64-Portable.zip",
                 "EmergMesh-Companion-0.5.0-Setup-x64.exe",
                 "EmergMesh-Companion-0.5.0-Windows-x64-Tests.zip"]
        real = subprocess.check_output(["bash", "-c", "command -v sha256sum"], text=True).strip()
        for mode in ("valid", "crlf", "binary_marker", "missing_manifest", "wrong_hash",
                     "duplicate_record", "missing_artifact", "duplicate_artifact",
                     "stale_source", "sort_failure"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                out = root / "dist/native"
                out.mkdir(parents=True)
                for name in names:
                    (out / name).write_bytes(name.encode())
                lines = [f"{hashlib.sha256((out / n).read_bytes()).hexdigest()}  {n}"
                         for n in sorted(names)]
                if mode == "wrong_hash":
                    lines[0] = "0" * 64 + lines[0][64:]
                if mode == "duplicate_record":
                    lines.append(lines[0])
                if mode != "missing_manifest":
                    sep = "\r\n" if mode == "crlf" else "\n"
                    (out / "SHA256SUMS.txt").write_bytes((sep.join(lines) + sep).encode())
                if mode == "missing_artifact":
                    (out / names[0]).unlink()
                if mode == "duplicate_artifact":
                    (out / names[1].replace("0.5.0", "0.4.0")).write_bytes(b"stale")
                if mode == "stale_source":
                    (out / "EmergMesh-Companion-0.5.0-Source.zip").write_bytes(b"synthetic")
                env = {}
                if mode == "binary_marker":
                    # Git Bash on Windows prints "<digest> *<name>" (binary mode).
                    shim = root / "bin"
                    shim.mkdir()
                    (shim / "sha256sum").write_text(
                        f"#!/bin/bash\n{real} \"$@\" | sed 's/  / */'\n")
                    (shim / "sha256sum").chmod(0o755)
                    env["PATH"] = f"{shim}:{os.environ['PATH']}"
                if mode == "sort_failure":
                    # A process substitution can return complete bytes but fail;
                    # diff cannot observe the producer's nonzero exit status.
                    sort = subprocess.check_output(["bash", "-c", "command -v sort"],
                                                   text=True).strip()
                    shim = root / "bin"
                    shim.mkdir()
                    (shim / "sort").write_text(f'#!/bin/bash\n{sort} "$@"\nexit 7\n')
                    (shim / "sort").chmod(0o755)
                    env["PATH"] = f"{shim}:{os.environ['PATH']}"
                result = run_script(root, checks[0], **env)
                self.assertEqual(result.returncode == 0, mode in ("valid", "crlf", "binary_marker"),
                                 result.stdout + result.stderr)
                self.assertEqual((out / "SHA256SUMS-public.txt").exists(),
                                 mode in ("valid", "crlf", "binary_marker"))
                self.assertEqual(list(out.glob(".public-checksums.*")), [])



class PublicPackage(unittest.TestCase):
    def test_public_archive_and_stale_full_package(self):
        import sys
        import importlib
        import hashlib
        import zipfile
        from unittest import mock

        scripts_dir = WORKFLOW.parents[2] / "companion/native/scripts"
        sys.path.insert(0, str(scripts_dir))
        self.addCleanup(sys.path.remove, str(scripts_dir))
        pack = importlib.import_module("package")
        private = b"synthetic-private-source-marker-9237"
        provenance = {"repository": "fixture", "locked_commit": "a" * 40,
                      "source_tree_sha256": "b" * 64,
                      "files": {"private.cpp": {}}}
        with tempfile.TemporaryDirectory() as temp, mock.patch.multiple(
                pack, verify_native_pe=mock.DEFAULT, verify_release=mock.DEFAULT,
                dependency=mock.DEFAULT, validate_notices=mock.DEFAULT,
                source_bundle=mock.DEFAULT) as stubs:
            root = Path(temp)
            build, out, full = root / "build", root / "public", root / "full"
            build.mkdir()
            # Every binary the packager requires, including 0.6 benchmarks.
            required = ("EmergMeshCompanion.exe", "EmergMeshSetup.exe", *pack.TEST_NAMES,
                        *getattr(pack, "BENCHMARK_NAMES", ()))
            for name in required:
                (build / name).write_bytes(name.encode())
            stubs["dependency"].return_value = (root, {"private.cpp": private}, provenance)
            stubs["verify_release"].return_value = {}
            stubs["source_bundle"].return_value = {"private.cpp": private}
            result = pack.package(build, out, include_source=False)
            stubs["source_bundle"].assert_not_called()
            self.assertFalse(result["source_complete_without_private_clone"])
            self.assertNotIn("files", result["exoui"])
            names = {r["file"] for r in result["artifacts"]}
            self.assertEqual(len(names), 4)
            self.assertEqual({p.name for p in out.iterdir()},
                             names | {"SHA256SUMS.txt", "build-artifacts.json"})
            expected = {name: hashlib.sha256((out / name).read_bytes()).hexdigest()
                        for name in names}
            actual = {name: digest for digest, name in
                      (line.split("  ", 1) for line in
                       (out / "SHA256SUMS.txt").read_text().splitlines())}
            self.assertEqual(actual, expected)
            for name in names:
                if name.endswith(".zip"):
                    with zipfile.ZipFile(out / name) as archive:
                        self.assertNotIn("private.cpp", archive.namelist())
                        for member in archive.namelist():
                            self.assertNotIn(private, archive.read(member))
            pack.package(build, full, include_source=True)
            stubs["source_bundle"].assert_called_once()
            before = {p.name: p.read_bytes() for p in full.iterdir()}
            self.assertTrue(any(n.endswith("-Source.zip") for n in before))
            with self.assertRaisesRegex(ValueError, "unexpected entries"):
                pack.package(build, full, include_source=False)
            stubs["source_bundle"].assert_called_once()
            self.assertEqual({p.name: p.read_bytes() for p in full.iterdir()}, before)


if __name__ == "__main__":
    unittest.main()
