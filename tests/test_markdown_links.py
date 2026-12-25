# SPDX-License-Identifier: MIT
import tempfile
import unittest
from pathlib import Path

from tools.check_markdown_links import link_targets, local_link_errors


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

    def test_ignores_links_inside_backtick_and_tilde_fences(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "```markdown\n[example](missing.md)\n```\n"
                "~~~text\n[another](../outside.md)\n~~~\n"
                "[real](present.md)\n",
                encoding="utf-8",
            )
            (root / "present.md").write_text("ok", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])

    def test_ignores_inline_code_spans_but_checks_live_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "Example `[not a link](missing.md)` and "
                "``[also not](../outside.md)``. "
                "[live](present.md)\n",
                encoding="utf-8",
            )
            (root / "present.md").write_text("ok", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])

    def test_unmatched_backtick_does_not_hide_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "` unmatched [missing](absent.md)\n", encoding="utf-8"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing local target", errors[0])

    def test_supports_arbitrarily_nested_and_escaped_parentheses(self):
        self.assertEqual(
            list(link_targets("[deep](docs/a(b(c)).md) [escaped](docs/a\\(b\\).md)")),
            ["docs/a(b(c)).md", "docs/a(b).md"],
        )

    def test_angle_destinations_and_optional_titles(self):
        self.assertEqual(
            list(link_targets('[angle](<docs/a b.md>) [title](docs/a.md "title")')),
            ["docs/a b.md", "docs/a.md"],
        )

    def test_resolves_balanced_parentheses_in_destinations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "docs").mkdir()
            (root / "docs" / "guide(v2).md").write_text("ok", encoding="utf-8")
            (root / "README.md").write_text(
                "[nested](docs/guide(v2).md) [missing](docs/missing(v3).md)\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("docs/missing(v3).md", errors[0])

    def test_checks_reference_definitions_with_normalized_labels(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "docs").mkdir()
            (root / "docs" / "guide.md").write_text("ok", encoding="utf-8")
            (root / "README.md").write_text(
                "[explicit][User Guide] [collapsed][] [User Guide]\n\n"
                "[user   guide]: <docs/guide.md> \"reference title\"\n"
                "[collapsed]: docs/guide.md\n",
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])

    def test_reports_unused_reference_definition_with_missing_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "[unused]: docs/not-found.md\n", encoding="utf-8"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing local target", errors[0])

    def test_reports_missing_reference_definition_targets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "[broken][missing]\n\n[missing]: docs/not-found.md\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing local target", errors[0])

    def test_rejects_symlink_targets_that_escape_repository(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            outside = Path(tmp) / "outside.md"
            outside.write_text("outside", encoding="utf-8")
            (root / "README.md").write_text("[escape](linked.md)\n", encoding="utf-8")
            try:
                (root / "linked.md").symlink_to(outside)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(f"symlinks unavailable: {exc}")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("escapes repository", errors[0])

    def test_rejects_directory_symlink_targets_that_escape_repository(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            outside = Path(tmp) / "outside"
            outside.mkdir()
            (outside / "guide.md").write_text("outside", encoding="utf-8")
            (root / "README.md").write_text(
                "[escape](linked/guide.md)\n", encoding="utf-8"
            )
            try:
                (root / "linked").symlink_to(outside, target_is_directory=True)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(f"directory symlinks unavailable: {exc}")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("escapes repository", errors[0])

    def test_ignores_fragment_only_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("[section](#heading)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])


if __name__ == "__main__":
    unittest.main()
