# SPDX-License-Identifier: MIT
import tempfile
import unittest
from pathlib import Path
from tools.check_markdown_links import _read_markdown, _without_code, _without_html_comments, local_link_errors

class MarkdownLinkCheck(unittest.TestCase):
    def test_resolves_relative_and_percent_encoded_targets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); (root / "docs").mkdir()
            (root / "docs" / "a b.md").write_text("ok", encoding="utf-8")
            (root / "README.md").write_text("[relative](docs/a%20b.md) [external](https://example.test/x)\n", encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
    def test_malformed_url_is_reported_without_stopping_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "[malformed](http://[::1) [missing](absent.md)\\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("invalid link target", errors[0])
            self.assertIn("missing local target: absent.md", errors[1])

    def test_invalid_external_ports_are_reported_and_scan_continues(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "[bad-range](https://example.test:99999/path) "
                "[bad-text](https://example.test:service/path) "
                "[still-missing](after.md)" + chr(10),
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 3)
            self.assertEqual(sum("invalid link target" in item for item in errors), 2)
            self.assertIn("missing local target: after.md", errors[-1])

    def test_valid_percent_escapes_decode_once_and_preserve_path_structure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nested = root / "docs" / "nested"
            nested.mkdir(parents=True)
            (nested / "space name.md").write_text("ok", encoding="utf-8")
            (root / "docs" / "literal%2Fname.md").write_text("ok", encoding="utf-8")
            (root / "README.md").write_text(
                "[nested](docs/nested/space%20name.md) "
                "[literal-percent](docs/literal%252Fname.md) "
                "[query-fragment](docs/nested/space%20name.md?mode=1#part)\n",
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])

    def test_percent_encoded_parent_traversal_is_rejected_after_decode(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            root = parent / "repo"
            (root / "docs").mkdir(parents=True)
            (parent / "outside.md").write_text("outside", encoding="utf-8")
            (root / "README.md").write_text(
                "[encoded-escape](docs/%2e%2e/%2e%2e/outside.md)\\n",
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("link escapes repository", errors[0])

    def test_malformed_percent_escapes_are_reported_without_stopping_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                "[short](docs/%2) [bad-hex](docs/%GG) "
                "[bare](docs/%) [external](https://example.test/%ZZ) "
                "[still-missing](after.md)" + chr(10),
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 5)
            self.assertEqual(
                sum("malformed percent escape" in item for item in errors), 4
            )
            self.assertIn("missing local target: after.md", errors[-1])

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
            sample = r"An escaped delimiter \` is literal; [live](missing.md) remains active." + "\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])
    def test_even_backslash_run_does_not_escape_code_delimiter(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = r"Double slash \\`[hidden](missing.md)` remains a code span." + "\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            self.assertEqual(local_link_errors(root), [])
    def test_inline_code_span_may_cross_line_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            sample = "A code span starts here " + tick + chr(10) + "[hidden](missing.md)" + chr(10) + tick + " and ends here." + chr(10) + "[visible](also-missing.md)" + chr(10)
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("also-missing.md", errors[0])
    def test_unmatched_inline_code_delimiter_does_not_hide_following_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            sample = "An unmatched delimiter " + tick + " is literal; [live](missing.md) stays active.\n"
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])

    def test_unmatched_long_delimiter_does_not_consume_short_code_span(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            sample = (
                "Unmatched long delimiter " + tick * 2 + " stays literal; "
                + tick + "[hidden](inside.md)" + tick
                + " remains code, while [live](missing.md) remains active."
                + chr(10)
            )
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
    def test_escaped_html_comment_opener_stays_literal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                chr(92) + "<!-- [live](missing.md) -->" + chr(10),
                encoding="utf-8",
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])

    def test_even_backslash_run_still_opens_html_comment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text(
                chr(92) * 2 + "<!-- [hidden](missing.md) -->" + chr(10),
                encoding="utf-8",
            )
            self.assertEqual(local_link_errors(root), [])

    def test_carriage_return_line_endings_survive_html_comment_masking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sample = "<!-- [hidden](inside.md) -->" + chr(13) + "[live](missing.md)" + chr(13)
            masked = _without_html_comments(sample)
            self.assertEqual(masked.count(chr(13)), 2)
            self.assertIn("[live](missing.md)", masked)
            self.assertNotIn("[hidden](inside.md)", masked)


    def test_cr_only_line_endings_survive_full_code_masking(self):
        root_text = "Example:" + chr(13) + chr(13) + "    [hidden](inside.md)" + chr(13) + chr(13) + "[live](missing.md)" + chr(13)
        masked = _without_code(root_text)
        self.assertEqual(masked.count(chr(13)), root_text.count(chr(13)))
        self.assertNotIn("[hidden](inside.md)", masked)
        self.assertIn("[live](missing.md)", masked)

    def test_inline_code_matching_preserves_cr_only_lines_and_exact_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            sample = (
                "Unmatched " + tick * 2 + " then " + tick + "[hidden](inside.md)" + tick
                + " and [live](missing.md)." + chr(13)
            )
            masked = _without_code(sample)
            self.assertEqual(masked.count(chr(13)), 1)
            self.assertNotIn("[hidden](inside.md)", masked)
            self.assertIn("[live](missing.md)", masked)

    def test_read_markdown_preserves_physical_newlines(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "README.md"
            raw = b"first\rsecond\r\nthird\n"
            path.write_bytes(raw)
            self.assertEqual(_read_markdown(path), raw.decode("utf-8"))

    def test_local_link_errors_reads_cr_only_markdown(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_bytes(
                b"# title\r[missing](missing.md)\r"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing local target: missing.md", errors[0])


    def test_symlink_target_cannot_escape_repository(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp)
            external = Path(outside) / "outside.txt"
            external.write_text("external content", encoding="utf-8")
            (root / "docs").mkdir()
            try:
                (root / "docs" / "escape.txt").symlink_to(external)
            except (NotImplementedError, OSError) as error:
                self.skipTest(f"symlink creation unavailable: {error}")
            (root / "README.md").write_text(
                "[escape](docs/escape.txt)\n", encoding="utf-8"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("link escapes repository", errors[0])


    def test_rejects_symlinked_markdown_sources(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp)
            secret = Path(outside) / "private.md"
            secret.write_text("[leak](secret-target.md)\\n", encoding="utf-8")
            link = root / "linked.md"
            try:
                link.symlink_to(secret)
            except (OSError, NotImplementedError) as error:
                self.skipTest(f"symlink creation unavailable: {error}")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("symlinked Markdown source", errors[0])
            self.assertNotIn("secret-target.md", "\\n".join(errors))


    def test_symlink_loop_target_is_reported_without_crashing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            loop = root / "loop.txt"
            try:
                loop.symlink_to(loop)
            except (NotImplementedError, OSError) as error:
                self.skipTest(f"symlink creation unavailable: {error}")
            (root / "README.md").write_text(
                "[loop](loop.txt)\\n", encoding="utf-8"
            )
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("cannot resolve local target: loop.txt", errors[0])

    def test_escaped_inline_closer_does_not_end_code_span(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            sample = (
                "Escaped closer " + tick + "[hidden](inside.md)" +
                chr(92) + tick + " remains inside code " + tick +
                " while [live](missing.md) stays visible." + chr(10)
            )
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])
            self.assertNotIn("inside.md", errors[0])

    def test_even_backslash_run_allows_inline_closer(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tick = chr(96)
            sample = (
                "Even slash run " + tick + "[hidden](inside.md)" +
                chr(92) * 2 + tick + " is still closed; " +
                "[live](missing.md) remains visible." + chr(10)
            )
            (root / "README.md").write_text(sample, encoding="utf-8")
            errors = local_link_errors(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("missing.md", errors[0])
            self.assertNotIn("inside.md", errors[0])

if __name__ == "__main__":
    unittest.main()
