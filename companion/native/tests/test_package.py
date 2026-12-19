# SPDX-License-Identifier: GPL-2.0-only
"""Packaging contracts; fixture bytes are not Windows PE execution evidence."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
try:
    SPEC = importlib.util.spec_from_file_location("em_native_package", SCRIPTS / "package.py")
    assert SPEC and SPEC.loader
    package = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(package)
finally:
    sys.path.remove(str(SCRIPTS))


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="em-package-test-")
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.repository = self.directory / "repository"
        self.root = self.repository / "companion" / "native"
        self.root.mkdir(parents=True)
        self.build = self.root / "build" / "windows"
        self.build.mkdir(parents=True)
        for attribute, value in (("ROOT", self.root), ("REPOSITORY", self.repository)):
            replacement = patch.object(package, attribute, value)
            replacement.start()
            self.addCleanup(replacement.stop)
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("EM_EXOUI_SOURCE", None)

    @staticmethod
    def write(path: Path, content: bytes | str = b"fixture") -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode("utf-8") if isinstance(content, str) else content)
        return path

    def dependency_fixture(self) -> Path:
        directory = self.root / "dependencies" / "exoui"
        for name in package.EXOUI_REQUIRED:
            self.write(directory / name, "fixture: " + name + "\n")
        self.write(directory / "assets" / "lucide-1.31.0" / "source.svg", "<svg/>")
        tree, _ = package.tree_manifest(package.source_files(directory))
        self.write(self.root / "EXOUI.lock.json", json.dumps({
            "commit": "a" * 40, "source_tree_sha256": tree,
        }))
        self.write(self.build / "CMakeCache.txt", f"EXOUI_SOURCE_DIR:PATH={directory}\n")
        return directory

    def source_fixture(self):
        self.write(self.repository / "README.md", "repository readme")
        for name in ("companion-native.yml", "companion-r05.yml", "companion-extra.yml"):
            self.write(self.repository / ".github" / "workflows" / name, "name: fixture")
        self.write(self.repository / ".gitmodules", "[submodule fixture]\n")
        self.write(self.root / "README.md", "native readme")
        self.write(self.root / "src" / "app.cpp", "// native source\n")

    def release_fixture(self):
        dependency = self.dependency_fixture()
        self.source_fixture()
        self.write(self.root / "NOTICE.md", "fixture notice")
        self.write(self.root / "LICENSES" / "GPL-2.0-only.txt", "fixture GPL")
        notices = []
        for local, upstream in (("ExoUI-MIT.txt", "LICENSE"),
                                ("ExoUI-THIRD_PARTY.md", "THIRD_PARTY.md"),
                                ("Lucide-1.31.0.txt", "LICENSES/Lucide-1.31.0.txt")):
            content = (dependency / upstream).read_bytes()
            self.write(self.root / "LICENSES" / local, content)
            notices.append(content)
        historical = b"historical fixture notice\n"
        self.write(self.root / "LICENSES" / "Historical-Exoboot-artwork-LICENSES.md", historical)
        self.write(self.root / "LICENSES" / "Exoboot-artwork-LICENSES.md", b"\n".join(notices + [historical]))
        for name in ("tests/windows-test-bundle.md", "tests/run_native_ui.ps1",
                     "tests/installer_smoke.ps1", "tests/run_live_gateway.ps1", "tests/measure_windows.ps1",
                     "tests/r05_bridge_integration.mjs", "tests/r05_visual_integration.mjs",
                     "tests/r05_visual_phases.mjs", "tests/r05_visual_phases_tests.mjs",
                     "labs/r05-readonly-bridge.mjs", "labs/r05-upstream.lock.json"):
            self.write(self.root / name, "fixture runner: " + name)
        for name in ("install.md", "build.md", "architecture.md", "topology.md", "live-r05.md"):
            self.write(self.root / "docs" / name, "fixture document: " + name)
        for name in ("EmergMeshCompanion.exe", "EmergMeshSetup.exe", *package.APP_TEST_NAMES):
            self.write(self.build / name, "fixture binary: " + name)
        for name in (*package.EXOUI_TEST_NAMES, *package.BENCHMARK_NAMES):
            self.write(self.build / "exoui" / name, "fixture shared binary: " + name)

    def test_ninja_and_multi_config_outputs(self):
        name = "exoui_graph_tests.exe"
        ninja = self.write(self.build / "exoui" / name)
        self.assertEqual(package.built_binary(self.build, name, True), ninja)
        multi = self.root / "build" / "msvc" / "Release"
        expected = self.write(multi.parent / "exoui" / "Release" / name)
        self.assertEqual(package.built_binary(multi, name, True), expected)

    def test_stale_conflicting_outputs_fail(self):
        name = "exoui_graph_tests.exe"
        self.write(self.build / name, b"old")
        self.write(self.build / "exoui" / name, b"new")
        with self.assertRaisesRegex(ValueError, "Conflicting"):
            package.built_binary(self.build, name, True)

    def test_identical_known_duplicates_are_accepted(self):
        name = "exoui_graph_tests.exe"
        first = self.write(self.build / name, b"identical")
        self.write(self.build / "exoui" / name, b"identical")
        self.assertEqual(package.built_binary(self.build, name, True), first)

    def test_no_recursive_search_for_unrelated_old_binary(self):
        self.write(self.build / "old" / "exoui_graph_tests.exe")
        with self.assertRaisesRegex(ValueError, "EXOUI_BUILD_TESTS=ON"):
            package.built_binary(self.build, "exoui_graph_tests.exe", True)

    def test_output_symlink_refused(self):
        source = self.write(self.directory / "external.exe")
        link = self.build / "EmergMeshCoreTests.exe"
        try:
            link.symlink_to(source)
        except OSError as error:
            self.skipTest(f"Symlinks unavailable on this host: {error}")
        with self.assertRaisesRegex(ValueError, "symbolic link"):
            package.built_binary(self.build, link.name)

    def test_multi_config_cache_and_relative_source(self):
        cache_root = self.root / "build" / "msvc"
        self.write(cache_root / "CMakeCache.txt", "EXOUI_SOURCE_DIR:PATH=../../dependencies/exoui\n")
        self.assertEqual(package.cache_dependency(cache_root / "Release"),
                         (self.root / "dependencies" / "exoui").resolve())

    def test_complete_locked_dependency_without_git(self):
        expected = self.dependency_fixture()
        selected, files, provenance = package.dependency(self.build, require_lock=True)
        self.assertEqual(selected, expected.resolve())
        for name in ("src/motion.cpp", "src/feedback.cpp", "src/graph.cpp", "tests/graph_tests.cpp"):
            self.assertIn(name, files)
        self.assertEqual(provenance["locked_commit"], "a" * 40)
        self.assertIsNone(provenance["repository_head"])

    def test_release_requires_build_cache(self):
        self.dependency_fixture()
        (self.build / "CMakeCache.txt").unlink()
        with self.assertRaisesRegex(ValueError, "CMakeCache"):
            package.dependency(self.build, require_lock=True)
        # A development probe may still use the bundled checkout.
        package.dependency(self.build)

    def test_release_rejects_removed_cached_source_even_with_override(self):
        directory = self.dependency_fixture()
        self.write(self.build / "CMakeCache.txt",
                   f"EXOUI_SOURCE_DIR:PATH={self.root / 'removed'}\n")
        os.environ["EM_EXOUI_SOURCE"] = str(directory)
        with self.assertRaisesRegex(ValueError, "CMakeCache"):
            package.dependency(self.build, require_lock=True)

    def test_release_requires_lock(self):
        self.dependency_fixture()
        (self.root / "EXOUI.lock.json").unlink()
        with self.assertRaisesRegex(ValueError, "Release packaging requires"):
            package.dependency(self.build, require_lock=True)

    def test_release_rejects_source_substitution(self):
        directory = self.dependency_fixture()
        self.write(directory / "src" / "graph.cpp", "unreviewed change")
        with self.assertRaisesRegex(ValueError, "differs from EXOUI.lock"):
            package.dependency(self.build, require_lock=True)

    def test_release_rejects_partial_shared_library(self):
        directory = self.dependency_fixture()
        (directory / "src" / "motion.cpp").unlink()
        with self.assertRaisesRegex(ValueError, "Complete ExoUI source"):
            package.dependency(self.build, require_lock=True)

    def test_source_bundle_preserves_dependencies_and_ci(self):
        self.dependency_fixture()
        self.source_fixture()
        self.write(self.root / "data" / "private-profile.json", "must not distribute")
        self.write(self.root / "build" / "windows" / "stale.exe", "must not distribute")
        _, files, provenance = package.dependency(self.build, require_lock=True)
        bundle = package.source_bundle(files, provenance)
        prefix = f"EmergMesh-Companion-{package.VERSION}/"
        self.assertIn(prefix + ".github/workflows/companion-native.yml", bundle)
        self.assertIn(prefix + ".github/workflows/companion-r05.yml", bundle)
        self.assertIn(prefix + ".github/workflows/companion-extra.yml", bundle)
        self.assertIn(prefix + "companion/native/dependencies/exoui/src/graph.cpp", bundle)
        self.assertIn(prefix + "companion/native/dependencies/ExoUI-SOURCE.json", bundle)
        self.assertFalse(any("private-profile.json" in name or "stale.exe" in name for name in bundle))

    def test_missing_live_workflow_fails_source_bundle(self):
        self.source_fixture()
        (self.repository / ".github" / "workflows" / "companion-r05.yml").unlink()
        with self.assertRaisesRegex(ValueError, "companion-r05.yml"):
            package.source_bundle({}, {})

    def test_source_symlink_refused(self):
        source = self.write(self.directory / "external.txt")
        link = self.root / "external.txt"
        try:
            link.symlink_to(source)
        except OSError as error:
            self.skipTest(f"Symlinks unavailable on this host: {error}")
        with self.assertRaisesRegex(ValueError, "symbolic link"):
            package.source_files(self.root)

    def test_archive_reproducibility_and_integrity(self):
        first, second = self.directory / "a.zip", self.directory / "b.zip"
        package.archive(first, {"z.txt": b"z", "a/b.txt": b"b"})
        package.archive(second, {"a/b.txt": b"b", "z.txt": b"z"})
        self.assertEqual(first.read_bytes(), second.read_bytes())
        with zipfile.ZipFile(first) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.namelist(), ["a/b.txt", "z.txt"])

    def test_archive_rejects_path_escape(self):
        for name in ("../outside", "/absolute", "safe/../../outside", "unsafe\\path"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Unsafe"):
                package.archive(self.directory / "unsafe.zip", {name: b"content"})

    def test_fixture_release_includes_all_harness_dependencies(self):
        self.release_fixture()
        output = self.directory / "release"
        # This test checks packaging composition, not native executable validity.
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value={"fixture": True}):
            manifest = package.package(self.build, output)
        self.assertEqual({entry["file"] for entry in manifest["test_executables"]}, set(package.TEST_NAMES))
        self.assertTrue(manifest["isolated_r05_lab_requires_pinned_gateway_checkout"])
        portable_path = output / f"EmergMesh-Companion-{package.VERSION}-Windows-x64-Portable.zip"
        with zipfile.ZipFile(portable_path) as archive:
            self.assertTrue({"docs/install.md", "docs/build.md", "docs/architecture.md",
                             "docs/topology.md", "docs/live-r05.md",
                             "tests/windows-test-bundle.md"}.issubset(archive.namelist()))
        archive_path = output / f"EmergMesh-Companion-{package.VERSION}-Windows-x64-Tests.zip"
        with zipfile.ZipFile(archive_path) as archive:
            names = set(archive.namelist())
            self.assertTrue(set(package.TEST_NAMES + package.BENCHMARK_NAMES).issubset(names))
            self.assertTrue({"tests/run_live_gateway.ps1", "tests/measure_windows.ps1", "tests/r05_bridge_integration.mjs",
                             "tests/r05_visual_integration.mjs", "tests/r05_visual_phases.mjs",
                             "tests/r05_visual_phases_tests.mjs", "labs/r05-readonly-bridge.mjs",
                             "labs/r05-upstream.lock.json"}.issubset(names))
        for artifact in manifest["artifacts"]:
            self.assertEqual(package.sha(output / artifact["file"]), artifact["sha256"])

    def test_release_executables_refuse_symbolic_links(self):
        self.release_fixture()
        for name in ("EmergMeshCompanion.exe", "EmergMeshSetup.exe"):
            with self.subTest(name=name):
                link = self.build / name
                original = link.read_bytes()
                target = self.write(self.directory / name, original)
                link.unlink()
                try:
                    link.symlink_to(target)
                except OSError as error:
                    self.skipTest(f"Symlinks unavailable on this host: {error}")
                try:
                    output = self.directory / "release"
                    with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value={}), self.assertRaisesRegex(ValueError, "symbolic link"):
                        package.package(self.build, output)
                    self.assertFalse(output.exists())
                    self.assertEqual(target.read_bytes(), original)
                finally:
                    link.unlink()
                    link.write_bytes(original)

    def test_failed_release_does_not_replace_published_files(self):
        self.release_fixture()
        (self.root / "tests" / "r05_visual_integration.mjs").unlink()
        output = self.directory / "release"
        existing = self.write(output / "EmergMeshCompanion.exe", b"previous reviewed release")
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value={}), self.assertRaises(OSError):
            package.package(self.build, output)
        self.assertEqual(existing.read_bytes(), b"previous reviewed release")
        self.assertEqual([path.name for path in output.iterdir()], ["EmergMeshCompanion.exe"])


if __name__ == "__main__":
    unittest.main()
