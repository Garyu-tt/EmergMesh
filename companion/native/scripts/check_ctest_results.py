"""Require complete, successful CTest JUnit results, not just a zero exit code."""
import collections
import sys
import unittest
import xml.etree.ElementTree as ET


def validate(root, required):
    cases = list(root.iter("testcase"))
    counts = collections.Counter(case.get("name") for case in cases)
    missing = set(required) - counts.keys()
    duplicate = [name for name, count in counts.items() if count != 1]
    unsuccessful = [
        case.get("name") for case in cases
        if not case.get("name") or case.get("status") != "run"
        or any(case.find(tag) is not None for tag in ("failure", "error", "skipped"))
    ]
    if not cases or missing or duplicate or unsuccessful:
        raise ValueError(f"missing={sorted(missing)}, duplicate={duplicate}, unsuccessful={unsuccessful}")


class GuardTests(unittest.TestCase):
    def check(self, body):
        validate(ET.fromstring("<testsuite>" + body + "</testsuite>"), ("core", "layout"))

    def test_valid(self):
        self.check('<testcase name="core" status="run"/><testcase name="layout" status="run"/>')

    def test_invalid(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        for body in ("", '<testcase name="core" status="run"/>', good + '<testcase name="core" status="run"/>',
                     good + '<testcase name="extra" status="notrun"><skipped/></testcase>',
                     good + '<testcase name="extra" status="run"><failure/></testcase>',
                     good + '<testcase name="extra" status="run"><error/></testcase>',
                     good + '<testcase status="run"/>', good + '<testcase name="extra"/>',
                     good + '<testcase name="extra" status="run"/><testcase name="extra" status="run"/>'):
            with self.subTest(body=body), self.assertRaises(ValueError):
                self.check(body)


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        unittest.main(argv=[sys.argv[0]])
    elif len(sys.argv) < 3:
        sys.exit("usage: check_ctest_results.py REPORT REQUIRED_TEST ...")
    else:
        try:
            validate(ET.parse(sys.argv[1]).getroot(), sys.argv[2:])
        except (OSError, ET.ParseError, ValueError) as exc:
            sys.exit(f"CTest results invalid: {exc}")
