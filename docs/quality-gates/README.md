# Release candidate evidence

This directory defines the evidence contract requested by [UX Quality Gate #1584](https://github.com/Garyu-tt/EmergMesh/issues/1584).

## Candidate manifest

Validate each candidate manifest against `candidate-evidence.schema.json` using a JSON Schema Draft 2020-12 validator. Pin the exact source commit, artifact SHA-256 and byte size, and every dependency's source/version. Evidence URIs must resolve to retained records; a green CI badge or an unfilled template is not evidence by itself.

## Gate meanings

Every gate is independent and uses exactly one state:

- `PASS`: evidence exists for this exact candidate and supports the gate.
- `FAIL`: an observed result violates the acceptance criteria.
- `NOT_RUN`: the check has not been performed.
- `BLOCKED`: it cannot be performed because a named prerequisite is unavailable.

The five gates are functional, visual, interaction, performance and security. Never convert missing evidence, a skipped job, or a stale source revision into PASS.

## Release decision

Set `decision` to `READY` only when all five gates are PASS and `independent_acceptance.status` is PASS with a reviewer identity, timestamp and retained evidence URI. The reviewer must be a different person from the candidate author and must inspect the exact source and artifact hashes. Otherwise the decision is BLOCKED.

### Validator configuration

Draft 2020-12 treats the standard `format` keyword as an annotation unless the validator enables format assertion. This schema uses `date-time` and `uri` formats, so a release check MUST enable format checking explicitly. For Python's `jsonschema` package, install its format extras so the `date-time` and `uri` checkers have their optional dependencies:

```sh
python -m pip install 'jsonschema[format]'
```

Without these extras, `FormatChecker` can silently accept formats whose optional checker dependency is missing. For example, `date-time` requires `rfc3339-validator`, and `uri` requires an RFC 3986/3987 implementation. The release evidence must record the installed package version and dependency set.

Use:

```python
from jsonschema import Draft202012Validator, FormatChecker

validator = Draft202012Validator(schema, format_checker=FormatChecker())
validator.validate(candidate)
```

Do not report a format check as PASS when the validator silently ignores formats. Record the validator name/version and command in the candidate's retained evidence.

This schema validates structure, not truth. A schema-valid manifest does not establish that a URI is accessible, a hash matches an artifact, a reviewer is independent, or a test was correctly performed. Those checks remain part of the release review. This contract does not authorize production deployment.

A release validator MUST also prove that both format checkers are active, rather than merely constructing a `FormatChecker`. Run negative probes before validating a candidate:

```python
from jsonschema import Draft202012Validator, FormatChecker, exceptions

checker = FormatChecker()
for format_name, invalid_value in (
    ("date-time", "not-a-date-time"),
    ("uri", "://not-a-uri"),
):
    try:
        checker.check(invalid_value, format_name)
    except exceptions.FormatError:
        continue
    raise RuntimeError(f"{format_name} checker is unavailable or did not reject its invalid probe")

Draft202012Validator.check_schema(schema)
validator = Draft202012Validator(schema, format_checker=checker)
validator.validate(candidate)
```

The negative probes are a configuration smoke test, not a substitute for validating the candidate or retaining the validator's version and dependency evidence. If either probe is accepted, the format gate is BLOCKED; do not silently downgrade it to annotation-only validation.
