"""Scoped synthetic transport qualification; no physical audio or models."""
import sys
import unittest

SUITES = (
    "test_audio", "test_protocol", "test_control_broker",
    "test_session", "test_segment_control", "test_relay",
)


def main():
    names = ["labs.voice_translation.tests." + name for name in SUITES]
    suite = unittest.defaultTestLoader.loadTestsFromNames(names)
    if suite.countTestCases() == 0:
        print("Transport qualification did not discover any tests", file=sys.stderr)
        return 1
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if result.skipped or result.expectedFailures:
        print("Transport qualification requires all selected tests to execute "
              "without skips or expected failures", file=sys.stderr)
        return 1
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
