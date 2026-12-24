"""Require complete, successful CTest JUnit results, not just a zero exit code."""
import collections
import sys
import unittest
import xml.etree.ElementTree as ET


def validate(root, required):
    required = tuple(required)
    if (not required or any(not isinstance(name, str) or not name.strip() for name in required)
            or len(required) != len(set(required))):
        raise ValueError("invalid required CTest identities")
    # CTest --output-junit emits a single testsuite. Do not accept cases
    # hidden in arbitrary XML or a report with contradictory totals.
    if root.tag != "testsuite":
        raise ValueError("expected CTest testsuite root")
    # CTest JUnit uses unqualified names. Reject namespaced elements
    # and attributes rather than silently ignoring hidden outcomes or totals.
    if any(node.tag.startswith("{") or any(key.startswith("{") for key in node.attrib)
           for node in root.iter()):
        raise ValueError("unexpected XML namespace in CTest report")
    if len(list(root.iter("testsuite"))) != 1 or next(root.iter("testsuites"), None) is not None:
        raise ValueError("unexpected nested testsuite")
    cases = root.findall("testcase")
    if len(cases) != len(list(root.iter("testcase"))):
        raise ValueError("unexpected nested testcase")
    # CTest emits the four standard totals; some producers also emit errors.
    for key, expected in (("tests", len(cases)), ("failures", 0),
                          ("errors", 0), ("disabled", 0), ("skipped", 0)):
        actual = root.get(key)
        if (actual is not None or key != "errors") and actual != str(expected):
            raise ValueError(f"invalid testsuite {key}: {actual!r}, expected {expected}")
    # A suite-level failure (including a fixture/reporting error) must not
    # be hidden by successful required cases.
    if any(node.tag in ("failure", "error", "skipped") for node in root.iter()):
        raise ValueError("unsuccessful outcome in CTest report")
    # Fail closed on foreign report extensions instead of treating an unknown
    # outcome (e.g. flakyFailure) as an ordinary successful CTest case.
    allowed_children = {
        "testsuite": {"testcase", "properties", "system-out", "system-err"},
        "testcase": {"properties", "system-out", "system-err"},
        "properties": {"property"},
        "property": set(),
        "system-out": set(),
        "system-err": set(),
    }
    for node in root.iter():
        if node.tag not in allowed_children or any(
                child.tag not in allowed_children[node.tag] for child in node):
            raise ValueError("unexpected element or nesting in CTest report")
    counts = collections.Counter(case.get("name") for case in cases)
    missing = set(required) - counts.keys()
    duplicate = [name for name, count in counts.items() if count != 1]
    unsuccessful = [
        case.get("name") for case in cases
        if not (case.get("name") or "").strip() or case.get("status") != "run"
        or any(node.tag in ("failure", "error", "skipped") for node in case.iter())
    ]
    if not cases or missing or duplicate or unsuccessful:
        raise ValueError(f"missing={sorted(missing)}, duplicate={duplicate}, unsuccessful={unsuccessful}")


class GuardTests(unittest.TestCase):
    def check(self, body):
        root = ET.fromstring("<testsuite>" + body + "</testsuite>")
        root.attrib.update(tests=str(len(root.findall("testcase"))), failures="0", disabled="0", skipped="0")
        validate(root, ("core", "layout"))

    def test_blank_test_names_and_invalid_requirements(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        with self.assertRaises(ValueError):
            self.check(good + '<testcase name="   " status="run"/>')
        root = ET.fromstring(f'<testsuite tests="2" failures="0" disabled="0" skipped="0">{good}</testsuite>')
        for required in ((), ("core", "core"), ("core", " ")):
            with self.subTest(required=required), self.assertRaises(ValueError):
                validate(root, required)

    def test_valid(self):
        self.check('<testcase name="core" status="run"/><testcase name="layout" status="run"/>')

    def test_invalid_structure_and_totals(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        totals = 'tests="2" failures="0" disabled="0" skipped="0"'
        valid = f'<testsuite {totals}>{good}</testsuite>'
        validate(ET.fromstring(valid), ("core", "layout"))
        invalid = [
            f'<unrelated {totals}>{good}</unrelated>',
            f'<testsuite {totals}><wrapper>{good}</wrapper></testsuite>',
            valid.replace('tests="2"', 'tests="3"'),
            valid.replace('failures="0"', 'failures="1"'),
            valid.replace('disabled="0"', 'disabled="1"'),
            valid.replace('skipped="0"', 'skipped="1"'),
            valid.replace('tests="2"', 'tests="garbage"'),
            valid.replace('<testsuite ', '<testsuite errors="1" '),
        ]
        for report in invalid:
            with self.subTest(report=report), self.assertRaises(ValueError):
                validate(ET.fromstring(report), ("core", "layout"))

    def test_missing_or_namespaced_totals(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        attributes = dict(tests="2", failures="0", disabled="0", skipped="0")
        for key in attributes:
            root = ET.fromstring(f'<testsuite>{good}</testsuite>')
            root.attrib.update(attributes)
            del root.attrib[key]
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate(root, ("core", "layout"))
        root = ET.fromstring(f'<testsuite>{good}</testsuite>')
        root.attrib.update(attributes)
        root.set("{urn:unexpected}errors", "1")
        with self.assertRaises(ValueError):
            validate(root, ("core", "layout"))

    def test_nested_suite_totals(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        for nested in ('<testsuite tests="0" failures="1"/>',
                       '<wrapper><testsuite tests="0" errors="1"/></wrapper>'):
            with self.subTest(nested=nested), self.assertRaises(ValueError):
                self.check(good + nested)

    def test_unknown_report_elements(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        self.check(good + '<properties><property name="example" value="1"/></properties>')
        for extra in ('<flakyFailure/>', '<wrapper/>', '<disabled/>'):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                self.check(good + extra)

    def test_misplaced_report_elements(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        self.check(good + '<properties><property name="label" value="ok"/></properties>')
        for extra in ('<property name="label" value="ok"/>',
                      '<system-out><properties/></system-out>',
                      '<properties><system-out/></properties>',
                      '<properties><property><property/></property></properties>'):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                self.check(good + extra)
        self.check(good + '<testcase name="extra" status="run"><properties><property name="label" value="ok"/></properties><system-out>output</system-out></testcase>')

    def test_nested_plural_report(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        for nested in ('<testsuites tests="1" failures="1"/>',
                       '<wrapper><testsuites tests="1" errors="1"/></wrapper>'):
            with self.subTest(nested=nested), self.assertRaises(ValueError):
                self.check(good + nested)

    def test_suite_level_unsuccessful_outcome(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        for tag in ("failure", "error", "skipped"):
            for outcome in (f'<{tag}/>', f'<wrapper><{tag}/></wrapper>'):
                with self.subTest(outcome=outcome), self.assertRaises(ValueError):
                    self.check(good + outcome)

    def test_nested_unsuccessful_case(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        for tag in ("failure", "error", "skipped"):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                self.check(good + f'<testcase name="extra" status="run"><wrapper><{tag}/></wrapper></testcase>')

    def test_namespaced_elements(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        for tag in ("failure", "error", "skipped", "testcase"):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                self.check(good + f'<x:{tag} xmlns:x="urn:unexpected"/>')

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
