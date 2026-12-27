# SPDX-License-Identifier: MIT
import tempfile
import unittest
from pathlib import Path
from tools.check_markdown_links import local_link_errors

class MarkdownLinkCheck(unittest.TestCase):
    def test_resolves_relative_and_percent_encoded_targets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); (root / "docs").mkdir()
            (root / "docs" / "a b.md").write_text("ok", encoding="utf-8")
            (root / "README.md").write_text("[relative](docs/a%20b.md) [external](https://example.test/x)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
    def test_reports_missing_and_repository_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("[missing](absent.md) [escape](../outside.md)\n", encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("missing local target", errors[0])
            self.assertIn("escapes repository", errors[1])
    def test_ignores_fragment_only_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); (root / "README.md").write_text("[section](#heading)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
    def test_ignores_links_in_fenced_code_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fence = chr(96) * 3
            sample = "Example:\n\n" + fence + "markdown\n[not-a-link](missing.md)\n" + fence + "\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
    def test_ignores_links_in_inline_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            (root / "README.md").write_text("Use " + tick + "[example](missing.md)" + tick + " in documentation.\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
    def test_escaped_backtick_does_not_open_code_span(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = "An escaped delimiter " + chr(92) + "` is literal; [live](missing.md) remains active.\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])

    def test_even_backslash_run_allows_inline_code_delimiters(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = "Use " + chr(92) * 2 + "`[hidden](missing.md)" + chr(92) * 2 + "` as literal code.\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])

    def test_odd_backslash_run_escapes_inline_code_delimiter(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = "Use " + chr(92) * 3 + "` literal; [live](missing.md) " + "` remains active.\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])

    def test_indented_code_requires_block_context(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("Paragraph continuation with [live](missing.md)\n", encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])
    def test_indented_code_block_is_ignored_but_following_link_is_checked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("Example:\n\n    [not-a-link](missing.md)\n\t[also-not-a-link](absent.md)\n\n[real-link](present.md)\n", encoding="utf-8")
            (root / "present.md").write_text("ok", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
if __name__ == "__main__":
    unittest.main()
