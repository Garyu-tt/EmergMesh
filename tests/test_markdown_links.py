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
                "[missing](absent.md) [escape](../outside.md) "
                "[encoded escape](%2e%2e%2Foutside.md)\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 3)
            self.assertIn("missing local target", errors[0])
            self.assertIn("escapes repository", errors[1])
            self.assertIn("escapes repository", errors[2])

    def test_ignores_fragment_only_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("[section](#heading)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])

    def test_rejects_symlinked_markdown_sources(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp)
            secret = Path(outside) / "private.md"
            secret.write_text("[leak](secret-target.md)\n", encoding="utf-8")
            link = root / "linked.md"
            try:
                link.symlink_to(secret)
            except (OSError, NotImplementedError) as error:
                self.skipTest(f"symlink creation unavailable: {error}")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("symlinked Markdown source", errors[0])
            self.assertNotIn("secret-target.md", "\n".join(errors))


if __name__ == "__main__":
    unittest.main()
