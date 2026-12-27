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

    def test_ignores_fragment_only_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("[section](#heading)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])

    def test_ignores_links_in_fenced_code_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "Example:\n\n```markdown\n[not-a-link](missing.md)\n```\n",
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])

    def test_ignores_links_in_inline_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "Use `[example](missing.md)` in documentation.\n",
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])


    def test_ignores_links_in_indented_code_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "Example:\\n\\n    [not-a-link](missing.md)\\n\\t[also-not-a-link](absent.md)\\n\\n[real-link](present.md)\\n",
                encoding="utf-8",
            )
            (root / "present.md").write_text("ok", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])


if __name__ == "__main__":
    unittest.main()
