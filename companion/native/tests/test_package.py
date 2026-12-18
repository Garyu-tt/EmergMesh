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
                     "labs/r05-readonly-bridge.mjs", "labs/r05-upstream.lock.json"):
            self.write(self.root / name, "fixture runner: " + name)
        for name in ("install.md", "build.md", "architecture.md", "topology.md", "live-r05.md", "quality-gate.md"):
            self.write(self.root / "docs" / name, "fixture document: " + name)
        self.write(self.root / "release-gates" / "companion-0.6.0-r5.json", "{}")
        self.write(self.root / "release-gates" / "owner-visual-baseline.md", "fixture policy")
        for name in ("EmergMeshCompanion.exe", "EmergMeshSetup.exe", *package.APP_TEST_NAMES):
            self.write(self.build / name, "fixture binary: " + name)
        for name in (*package.EXOUI_TEST_NAMES, *package.BENCHMARK_NAMES):
            self.write(self.build / "exoui" / name, "fixture shared binary: " + name)

    def quality_fixture(self):
        from test_quality_gate import manifest_fixture
        evidence = self.directory / "evidence"
        _, files, provenance = package.dependency(self.build, require_lock=True)
        sources = package.qualification_sources(package.source_bundle(files, provenance))
        return manifest_fixture(evidence, self.build / "EmergMeshCompanion.exe", self.root / "EXOUI.lock.json", sources)

    def verification_fixture(self):
        return {"fixture": True, **{label: {"bytes": path.stat().st_size, "sha256": package.sha(path)}
                for label, path in (("application", self.build / "EmergMeshCompanion.exe"),
                                    ("setup", self.build / "EmergMeshSetup.exe"))}}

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
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()):
            manifest = package.package(self.build, output)
        self.assertEqual({entry["file"] for entry in manifest["test_executables"]}, set(package.TEST_NAMES))
        self.assertEqual(manifest["release_quality"]["release_mode"], "candidate")
        self.assertEqual(manifest["release_quality"]["status"], "NOT_RUN")
        self.assertFalse(manifest["release_quality"]["stable_eligible"])
        self.assertEqual(package.sha(output / "release-quality.json"), manifest["release_quality_record"]["sha256"])
        self.assertTrue(manifest["isolated_r05_lab_requires_pinned_gateway_checkout"])
        portable_path = output / f"EmergMesh-Companion-{package.VERSION}-Windows-x64-Portable.zip"
        with zipfile.ZipFile(portable_path) as archive:
            self.assertTrue({"docs/install.md", "docs/build.md", "docs/architecture.md",
                             "docs/topology.md", "docs/live-r05.md", "docs/quality-gate.md",
                             "release-gates/companion-0.6.0-r5.json", "release-gates/owner-visual-baseline.md",
                             "tests/windows-test-bundle.md"}.issubset(archive.namelist()))
        archive_path = output / f"EmergMesh-Companion-{package.VERSION}-Windows-x64-Tests.zip"
        with zipfile.ZipFile(archive_path) as archive:
            names = set(archive.namelist())
            self.assertTrue(set(package.TEST_NAMES + package.BENCHMARK_NAMES).issubset(names))
            self.assertTrue({"tests/run_live_gateway.ps1", "tests/measure_windows.ps1", "tests/r05_bridge_integration.mjs",
                             "tests/r05_visual_integration.mjs", "labs/r05-readonly-bridge.mjs",
                             "labs/r05-upstream.lock.json"}.issubset(names))
        for artifact in manifest["artifacts"]:
            self.assertEqual(package.sha(output / artifact["file"]), artifact["sha256"])

    def test_failed_release_does_not_replace_published_files(self):
        self.release_fixture()
        (self.root / "tests" / "r05_visual_integration.mjs").unlink()
        output = self.directory / "release"
        existing = self.write(output / "EmergMeshCompanion.exe", b"previous reviewed release")
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()), self.assertRaises(OSError):
            package.package(self.build, output)
        self.assertEqual(existing.read_bytes(), b"previous reviewed release")
        self.assertEqual([path.name for path in output.iterdir()], ["EmergMeshCompanion.exe"])

    def test_explicit_stable_without_gate_preserves_previous_output(self):
        self.release_fixture()
        output = self.directory / "release"
        existing = self.write(output / "EmergMeshCompanion.exe", b"previous reviewed release")
        with self.assertRaisesRegex(ValueError, "Stable packaging requires"):
            package.package(self.build, output, release_mode="stable")
        self.assertEqual(existing.read_bytes(), b"previous reviewed release")
        self.assertEqual([path.name for path in output.iterdir()], ["EmergMeshCompanion.exe"])

    def test_quality_gate_enforced_by_existing_packager_and_bundled(self):
        self.release_fixture()
        evidence = self.directory / "evidence"
        gate, document = self.quality_fixture()
        output = self.directory / "release"
        options = dict(quality_manifest=gate, evidence_root=evidence)
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()):
            result = package.package(self.build, output, release_mode="stable", **options)
            self.assertEqual(result["release_quality"]["release_mode"], "stable")
            with zipfile.ZipFile(output / f"EmergMesh-Companion-{package.VERSION}-Windows-x64-Portable.zip") as archive:
                self.assertEqual(json.loads(archive.read("release-quality.json")), result["release_quality"])
            original = {p.name: p.read_bytes() for p in output.iterdir()}
            document["known_issues"] = [{"id": "open-bug", "url": "https://example.test/1", "assessment": {"status": "FAIL", "reason": "Fixture unresolved bug", "evidence": []}}]
            gate.write_text(json.dumps(document), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Stable packaging blocked"):
                package.package(self.build, output, release_mode="stable", **options)
            self.assertEqual({p.name: p.read_bytes() for p in output.iterdir()}, original)
            candidate = package.package(self.build, output, **options)
            self.assertEqual(candidate["release_quality"]["status"], "FAIL")
            self.assertEqual(candidate["release_quality"]["release_mode"], "candidate")
            self.assertFalse(candidate["release_quality"]["stable_eligible"])

    def test_binary_mutation_after_gate_is_not_published(self):
        self.release_fixture()
        evidence = self.directory / "evidence"
        app = self.build / "EmergMeshCompanion.exe"
        gate, _ = self.quality_fixture()
        evaluate = package.quality_gate.evaluate
        def mutate_after_verification(*args, **kwargs):
            result = evaluate(*args, **kwargs)
            app.write_bytes(b"substituted after gate")
            return result
        output = self.directory / "release"
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()), patch.object(package.quality_gate, "evaluate", side_effect=mutate_after_verification):
            with self.assertRaisesRegex(ValueError, "changed after UX gate"):
                package.package(self.build, output, release_mode="stable", quality_manifest=gate, evidence_root=evidence)
        self.assertFalse(output.exists())

    def test_installer_mutation_after_payload_verification_is_not_published(self):
        self.release_fixture()
        gate, _ = self.quality_fixture()
        setup = self.build / "EmergMeshSetup.exe"
        evaluate = package.quality_gate.evaluate
        def mutate_after_verification(*args, **kwargs):
            result = evaluate(*args, **kwargs)
            setup.write_bytes(b"substituted installer with an unrelated app")
            return result
        output = self.directory / "release"
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()), patch.object(package.quality_gate, "evaluate", side_effect=mutate_after_verification):
            with self.assertRaisesRegex(ValueError, "setup changed after installer payload verification"):
                package.package(self.build, output, release_mode="stable", quality_manifest=gate, evidence_root=gate.parent)
        self.assertFalse(output.exists())

    def test_stale_application_source_cannot_accompany_old_binary(self):
        self.release_fixture()
        gate, _ = self.quality_fixture()
        self.write(self.root / "src" / "app.cpp", b"// changed since compilation")
        output = self.directory / "release"
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()):
            with self.assertRaisesRegex(ValueError, "Packaged source differs"):
                package.package(self.build, output, release_mode="stable", quality_manifest=gate, evidence_root=gate.parent)
        self.assertFalse(output.exists())

    def test_source_archive_uses_exact_frozen_gate_bytes(self):
        self.release_fixture()
        gate, _ = self.quality_fixture()
        source = self.root / "src" / "app.cpp"
        original = source.read_bytes()
        evaluate = package.quality_gate.evaluate
        def mutate_after_verification(*args, **kwargs):
            result = evaluate(*args, **kwargs)
            source.write_bytes(b"// mutation after source snapshot")
            return result
        output = self.directory / "release"
        with patch.object(package, "verify_native_pe"), patch.object(package, "verify_release", return_value=self.verification_fixture()), patch.object(package.quality_gate, "evaluate", side_effect=mutate_after_verification):
            result = package.package(self.build, output, release_mode="stable", quality_manifest=gate, evidence_root=gate.parent)
        self.assertEqual(result["release_quality"]["source_binding"]["status"], "PASS")
        with zipfile.ZipFile(output / f"EmergMesh-Companion-{package.VERSION}-Source.zip") as archive:
            self.assertEqual(archive.read(f"EmergMesh-Companion-{package.VERSION}/companion/native/src/app.cpp"), original)


if __name__ == "__main__":
    unittest.main()
