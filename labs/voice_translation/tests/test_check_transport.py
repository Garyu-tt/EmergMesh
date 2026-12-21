"""Test the qualification gate itself against synthetic loader results."""
import contextlib
import io
import unittest
from unittest.mock import Mock

from labs.voice_translation.check_transport import run_suites


class TransportGateTest(unittest.TestCase):
    def qualify(self, *groups):
        loader = Mock()
        loader.loadTestsFromName.side_effect = groups
        with contextlib.redirect_stderr(io.StringIO()):
            return run_suites(
                (str(i) for i in range(len(groups))),
                loader=loader, stream=io.StringIO(),
            )

    @staticmethod
    def suite(fn):
        return unittest.TestSuite([unittest.FunctionTestCase(fn)])

    def test_accepts_all_nonempty_passing_suites(self):
        self.assertEqual(self.qualify(self.suite(lambda: None),
                                      self.suite(lambda: None)), 0)

    def test_rejects_one_empty_suite_among_passing_suites(self):
        for groups in ((self.suite(lambda: None), unittest.TestSuite()),
                       (unittest.TestSuite(), self.suite(lambda: None))):
            self.assertEqual(self.qualify(*groups), 1)

    def test_rejects_no_suites(self):
        self.assertEqual(self.qualify(), 1)

    def test_rejects_skips_and_failures(self):
        def skip():
            raise unittest.SkipTest("synthetic")

        def fail():
            raise AssertionError("synthetic")

        for fn in (skip, fail):
            self.assertEqual(self.qualify(self.suite(fn)), 1)

    def test_rejects_expected_failures(self):
        class Example(unittest.TestCase):
            @unittest.expectedFailure
            def test_expected(self):
                self.fail("synthetic")
        self.assertEqual(self.qualify(unittest.TestSuite([Example("test_expected")])), 1)
