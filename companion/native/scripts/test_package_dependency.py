# SPDX-License-Identifier: GPL-2.0-only
"""Regression controls for dependency provenance during release packaging."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import package as packaging


class DependencyCacheTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.root = root / "native"
        self.root.mkdir()
        self.build = root / "build"
        self.build.mkdir()
        self.selected = self.root / "dependencies" / "exoui"
        for name in packaging.EXOUI_REQUIRED:
            path = self.selected / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(name.encode("utf-8"))
        digest, _ = packaging.tree_manifest(packaging.source_files(self.selected))
        (self.root / "EXOUI.lock.json").write_text(json.dumps({
            "commit": "a" * 40, "source_tree_sha256": digest
        }), encoding="utf-8")
        root_patch = patch.object(packaging, "ROOT", self.root)
        root_patch.start()
        self.addCleanup(root_patch.stop)
        env_patch = patch.dict(os.environ, {"EM_EXOUI_SOURCE": str(self.selected)})
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def cache(self, path):
        (self.build / "CMakeCache.txt").write_text(
            f"EXOUI_SOURCE_DIR:PATH={path}\n", encoding="utf-8")

    def test_release_rejects_missing_cache(self):
        with self.assertRaisesRegex(ValueError, "CMakeCache"):
            packaging.dependency(self.build, require_lock=True)

    def test_release_rejects_missing_cached_source_even_with_valid_override(self):
        self.cache(self.root / "removed-checkout")
        with self.assertRaisesRegex(ValueError, "CMakeCache"):
            packaging.dependency(self.build, require_lock=True)

    def test_release_accepts_existing_cached_source(self):
        self.cache(self.selected)
        selected, _, provenance = packaging.dependency(self.build, require_lock=True)
        self.assertEqual(selected, self.selected.resolve())
        self.assertTrue(provenance["lock_present"])

    def test_development_probe_without_cache_still_works(self):
        selected, _, _ = packaging.dependency(self.build)
        self.assertEqual(selected, self.selected.resolve())

    def test_release_rejects_different_cached_source(self):
        other = self.root / "other"
        other.mkdir()
        self.cache(other)
        with self.assertRaisesRegex(ValueError, "differs from the ExoUI source used by CMake"):
            packaging.dependency(self.build, require_lock=True)


if __name__ == "__main__":
    unittest.main()
