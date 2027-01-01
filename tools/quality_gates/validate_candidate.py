#!/usr/bin/env python3
"""Fail-closed validator for EmergMesh release-candidate evidence manifests."""
from __future__ import annotations

import argparse
import importlib.metadata
import json
import sys
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator, FormatChecker, exceptions


FORMAT_PROBES = (
    ("date-time", "not-a-date-time", "2027-01-01T00:00:00Z"),
    ("uri", "://not-a-uri", "https://example.com/artifact"),
)


def validate_candidate(schema_path: Path, candidate_path: Path) -> dict[str, Any]:
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    candidate = json.loads(candidate_path.read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    checker = FormatChecker()

    # FormatChecker can silently skip a format when its optional dependency
    # is missing. Prove each required checker rejects invalid input and
    # accepts a known-good value before trusting candidate validation.
    for format_name, invalid_value, valid_value in FORMAT_PROBES:
        try:
            checker.check(invalid_value, format_name)
        except exceptions.FormatError:
            pass
        else:
            raise RuntimeError(
                f"{format_name} checker is unavailable or accepted its invalid probe"
            )
        checker.check(valid_value, format_name)

    validator = Draft202012Validator(schema, format_checker=checker)
    errors = sorted(
        validator.iter_errors(candidate),
        key=lambda error: (tuple(str(part) for part in error.absolute_path), error.message),
    )
    if errors:
        details = [
            {
                "path": "/" + "/".join(str(part) for part in error.absolute_path),
                "message": error.message,
            }
            for error in errors
        ]
        raise ValueError(json.dumps(details, ensure_ascii=False))

    package_versions: dict[str, str | None] = {}
    for package in (
        "jsonschema",
        "rfc3339-validator",
        "rfc3986-validator",
        "rfc3987",
    ):
        try:
            package_versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            package_versions[package] = None

    return {
        "result": "PASS",
        "schema": str(schema_path),
        "candidate": str(candidate_path),
        "validator": "jsonschema.Draft202012Validator",
        "validator_version": package_versions["jsonschema"],
        "format_checker": "PASS",
        "format_dependencies": package_versions,
        "command": sys.argv,
        "python": sys.version.split()[0],
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate a release-candidate manifest with fail-closed format checks."
    )
    parser.add_argument("--schema", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    args = parser.parse_args()

    try:
        evidence = validate_candidate(args.schema, args.candidate)
    except (
        OSError,
        json.JSONDecodeError,
        ValueError,
        RuntimeError,
        exceptions.SchemaError,
        exceptions.FormatError,
    ) as error:
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1

    print(json.dumps(evidence, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
