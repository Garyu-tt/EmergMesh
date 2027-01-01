"""Regression tests for the release-candidate manifest validator."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
VALIDATOR = ROOT / "tools" / "quality_gates" / "validate_candidate.py"
SCHEMA = ROOT / "docs" / "quality-gates" / "candidate-evidence.schema.json"
TEMPLATE = ROOT / "docs" / "quality-gates" / "candidate-template.json"


class CandidateValidatorTests(unittest.TestCase):
    def run_validator(
        self, candidate: Path, schema: Path = SCHEMA
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                sys.executable,
                str(VALIDATOR),
                "--schema",
                str(schema),
                "--candidate",
                str(candidate),
            ],
            check=False,
            capture_output=True,
            text=True,
        )

    def test_blocked_template_passes_structure_and_format_checks(self) -> None:
        result = self.run_validator(TEMPLATE)
        self.assertEqual(result.returncode, 0, result.stderr)
        evidence = json.loads(result.stdout)
        self.assertEqual(evidence["result"], "PASS")
        self.assertEqual(evidence["format_checker"], "PASS")
        self.assertIn("jsonschema", evidence["format_dependencies"])


    def test_malformed_schema_json_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            schema = Path(directory) / "malformed-schema.json"
            schema.write_text('{"type":', encoding="utf-8")
            result = self.run_validator(TEMPLATE, schema)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_malformed_candidate_json_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory) / "malformed-candidate.json"
            candidate.write_text('{"candidate":', encoding="utf-8")
            result = self.run_validator(candidate)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_missing_candidate_file_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory) / "missing-candidate.json"
            result = self.run_validator(candidate)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_missing_schema_file_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            schema = Path(directory) / "missing-schema.json"
            result = self.run_validator(TEMPLATE, schema)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_candidate_directory_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory)
            result = self.run_validator(candidate)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_schema_directory_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            schema = Path(directory)
            result = self.run_validator(TEMPLATE, schema)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_invalid_schema_is_reported_as_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            schema = Path(directory) / "invalid-schema.json"
            schema.write_text(json.dumps({"type": 17}), encoding="utf-8")
            result = self.run_validator(TEMPLATE, schema)
        self.assertEqual(result.returncode, 1)
        self.assertIn("BLOCKED:", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_invalid_uri_fails_closed(self) -> None:
        candidate = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        candidate["artifacts"][0]["uri"] = "://not-a-uri"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "candidate.json"
            path.write_text(json.dumps(candidate), encoding="utf-8")
            result = self.run_validator(path)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("BLOCKED:", result.stderr)

    def test_invalid_datetime_fails_closed(self) -> None:
        candidate = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        candidate["candidate"]["created_at"] = "not-a-date-time"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "candidate.json"
            path.write_text(json.dumps(candidate), encoding="utf-8")
            result = self.run_validator(path)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("BLOCKED:", result.stderr)


if __name__ == "__main__":
    unittest.main()
