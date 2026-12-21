"""Scoped synthetic transport qualification; no physical audio or models."""
import sys
import unittest

SUITES = (
    "test_audio", "test_protocol", "test_control_broker",
    "test_endpoint_control",
    "test_control_snapshot_order",
    "test_session", "test_segment_control", "test_relay",
    "test_original_continuity",
    "test_endpoint_source_span",
    "test_endpoint_expired_ticket",
    "test_transport_codec.OptionalTransportTests",
    "test_voice_permissions",
    "test_check_transport",
)


def run_suites(names, *, loader=None, stream=None):
    loader = loader if loader is not None else unittest.TestLoader()
    suite = unittest.TestSuite()
    for name in names:
        selected = loader.loadTestsFromName(name)
        if selected.countTestCases() == 0:
            print(f"Transport qualification discovered no tests in {name}", file=sys.stderr)
            return 1
        suite.addTests(selected)
    expected = suite.countTestCases()
    if not expected:
        print("Transport qualification did not discover any tests", file=sys.stderr)
        return 1
    result = unittest.TextTestRunner(stream=stream, verbosity=2).run(suite)
    if result.testsRun != expected or result.skipped or result.expectedFailures:
        print("Transport qualification requires all selected tests to execute "
              "without skips or expected failures", file=sys.stderr)
        return 1
    return 0 if result.wasSuccessful() else 1


def main():
    return run_suites("labs.voice_translation.tests." + name for name in SUITES)


if __name__ == "__main__":
    raise SystemExit(main())
