#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Guard Companion native CI triggers and private-dependency qualification gates."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = ROOT / ".github" / "workflows" / "companion-native.yml"
EXPECTED_BRANCHES = {"companion/**", "chat/**", "qa/**", "main"}
EXPECTED_PATHS = {
    "companion/native/**",
    ".gitmodules",
    ".github/workflows/companion-native.yml",
}


def trigger_block(text: str, name: str) -> str:
    matches = list(re.finditer(
        rf"(?ms)^  {re.escape(name)}:\n(.*?)(?=^  [A-Za-z_][A-Za-z0-9_-]*:|\Z)",
        text,
    ))
    if len(matches) != 1:
        raise AssertionError(
            f"expected exactly one {name!r} trigger, found {len(matches)}"
        )
    return matches[0].group(1)


def inline_list(block: str, key: str) -> set[str]:
    match = re.search(rf"(?m)^    {re.escape(key)}:\s*\[([^]]*)\]\s*$", block)
    if not match:
        raise AssertionError(f"{key} must use the reviewed inline list form")
    values = [item.strip().strip("\\"'") for item in match.group(1).split(",")]
    if len(values) != len(set(values)):
        raise AssertionError(f"{key} contains duplicate entries")
    return set(values)


class CompanionWorkflowContract(unittest.TestCase):
    def test_push_and_pull_request_keep_scoped_triggers(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        push = trigger_block(text, "push")
        pull = trigger_block(text, "pull_request")
        self.assertEqual(inline_list(push, "branches"), EXPECTED_BRANCHES)
        self.assertEqual(inline_list(push, "paths"), EXPECTED_PATHS)
        self.assertEqual(inline_list(pull, "paths"), EXPECTED_PATHS)

    def test_duplicate_event_sections_are_rejected(self):
        duplicate = "on:\n  push:\n    branches: [main]\n  push:\n    branches: [chat/**]\n"
        with self.assertRaisesRegex(AssertionError, "exactly one 'push'"):
            trigger_block(duplicate, "push")
        duplicate_pull = "on:\n  pull_request:\n    paths: [src/**]\n  pull_request:\n    paths: [tests/**]\n"
        with self.assertRaisesRegex(AssertionError, "exactly one 'pull_request'"):
            trigger_block(duplicate_pull, "pull_request")

    def test_diagnostics_gate_precedes_private_dependency_jobs(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        jobs = re.search(r"(?ms)^jobs:\n(.*)\\Z", text)
        self.assertIsNotNone(jobs)
        section = jobs.group(1)
        positions = [section.find(f"  {job}:") for job in
                     ("diagnostics-portable", "portable", "windows")]
        self.assertTrue(all(position >= 0 for position in positions))
        self.assertEqual(positions, sorted(positions))
        self.assertIn("fsanitize=address,undefined", section)
        self.assertIn("ASAN_OPTIONS: detect_leaks=1:strict_string_checks=1", section)

    def test_private_exoui_dependency_is_explicitly_gated(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertEqual(text.count("EXOUI_READ_TOKEN: ${{ secrets.EXOUI_READ_TOKEN }}"), 2)
        self.assertEqual(text.count("git ls-tree HEAD companion/native/dependencies/exoui"), 2)
        self.assertEqual(text.count("persist-credentials: false"), 5)
        self.assertIn("no floating or vendored fallback is used", text)


if __name__ == "__main__":
    unittest.main()
