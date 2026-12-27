# SPDX-License-Identifier: MIT
import tempfile
import unittest
from pathlib import Path
from tools.check_markdown_links import local_link_errors


class MarkdownHtmlCommentLinks(unittest.TestCase):
    def test_ignores_link_in_single_line_html_comment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "<!-- [example](missing.md) -->\n", encoding="utf-8"
            )
            self.assertEqual(local_link_errors(root), [])

    def test_ignores_multiline_comment_and_checks_following_live_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "<!-- start\n[hidden](inside.md)\nend -->\n"
                "[live](missing.md)\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])

    def test_unterminated_comment_masks_through_end_of_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "<!-- open comment\n[hidden](inside.md)\n[live-looking](missing.md)",
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])

    def test_comment_mask_preserves_crlf_line_endings(self):
        from tools.check_markdown_links import _without_code

        source = "<!-- hidden\r\n[link](missing.md)\r\n-->\r\n[live](missing.md)\r\n"
        masked = _without_code(source)
        self.assertEqual(masked.count("\r\n"), source.count("\r\n"))
        self.assertIn("[live](missing.md)", masked)

    def test_comment_delimiter_inside_inline_code_is_not_a_comment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "`<!-- literal code -->` [live](missing.md)\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])


if __name__ == "__main__":
    unittest.main()
