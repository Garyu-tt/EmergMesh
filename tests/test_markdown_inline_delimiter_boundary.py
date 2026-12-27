# SPDX-License-Identifier: MIT
import tempfile
import unittest
from pathlib import Path

from tools.check_markdown_links import local_link_errors


class InlineCodeDelimiterBoundary(unittest.TestCase):
    def test_unmatched_long_opener_does_not_start_at_second_backtick(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = (
                "Unmatched long delimiter " + "`" * 2 + " stays literal; "
                + "`[hidden](inside.md)`"
                + " remains code, while [live](missing.md) remains active.\n"
            )
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])


if __name__ == "__main__":
    unittest.main()
