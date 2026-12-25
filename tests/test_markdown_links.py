# SPDX-License-Identifier: MIT
import tempfile
import unittest
from pathlib import Path

from tools.check_markdown_links import local_link_errors


class MarkdownLinkCheck(unittest.TestCase):
    def test_resolves_relative_and_percent_encoded_targets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "docs").mkdir()
            (root / "docs" / "a b.md").write_text("ok", encoding="utf-8")
            (root / "README.md").write_text(
                "[relative](docs/a%20b.md) [external](https://example.test/x)\n",
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])

    def test_reports_missing_and_repository_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "[missing](absent.md) [escape](../outside.md)\n", encoding="utf-8"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("missing local target", errors[0])
            self.assertIn("escapes repository", errors[1])

    def test_reports_symlink_loop_without_aborting_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            loop = root / "loop-target"
            try:
                loop.symlink_to(loop)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks unavailable")
            (root / "README.md").write_text("[loop](loop-target)\n", encoding="utf-8")
            (root / "z-valid.md").write_text("[missing](absent.md)\n", encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("cannot resolve local target", errors[0])
            self.assertIn("missing local target", errors[1])

    def test_ignores_fragment_only_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("[section](#heading)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])

    def test_reports_invalid_utf8_without_aborting_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a-broken.md").write_bytes(b"# broken\n\xff")
            (root / "z-valid.md").write_text("[missing](absent.md)\n", encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("invalid UTF-8 Markdown source", errors[0])
            self.assertIn("missing local target", errors[1])

    def test_rejects_symlinked_markdown_source_without_reading_target(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp)
            external = Path(outside) / "outside.md"
            external.write_text("[missing](secret-target.md)\n", encoding="utf-8")
            link = root / "linked.md"
            try:
                link.symlink_to(external)
            except (OSError, NotImplementedError):
                self.skipTest("file symlinks unavailable")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("symlinked Markdown source is not scanned", errors[0])
            self.assertNotIn("secret-target.md", errors[0])

    def test_does_not_recurse_into_symlinked_markdown_directories(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp)
            external = Path(outside)
            (external / "guide.md").write_text("[missing](secret-target.md)\n", encoding="utf-8")
            link = root / "external-docs"
            try:
                link.symlink_to(external, target_is_directory=True)
            except (OSError, NotImplementedError):
                self.skipTest("directory symlinks unavailable")
            self.assertEqual(local_link_errors(root), [])

    def test_ignores_links_inside_html_comments_and_keeps_offsets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "<!-- [commented](missing-in-comment.md)\n"
                "still commented [also](missing-too.md) -->\n"
                "[real](missing-real.md)\n", encoding="utf-8"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing-real.md", errors[0])


if __name__ == "__main__":
    unittest.main()
