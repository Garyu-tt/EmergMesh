"""Require complete, successful CTest JUnit results, not just a zero exit code."""
import collections
import os
import pathlib
import shutil
import stat
import subprocess
import tempfile
import sys
import unittest
import xml.etree.ElementTree as ET


MAX_REPORT_BYTES = 32 * 1024 * 1024


class CTestTreeBuilder(ET.TreeBuilder):
    """CTest emits no DTD; do not allow declarations to manufacture evidence."""

    def doctype(self, name, pubid, system):
        raise ValueError("unexpected DOCTYPE in CTest report")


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
    if set(root.attrib) - {"name", "hostname", "time", "timestamp", "tests", "failures", "errors", "disabled", "skipped"}:
        raise ValueError("unexpected testsuite attribute in CTest report")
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
    allowed = {"testsuite", "testcase", "properties", "property", "system-out", "system-err"}
    if any(node.tag not in allowed for node in root.iter()):
        raise ValueError("unexpected element in CTest report")
    # Validate parent-child relationships, not just a flat element allowlist.
    children = {
        "testsuite": {"testcase", "properties", "system-out", "system-err"},
        "testcase": {"properties", "system-out", "system-err"},
        "properties": {"property"},
        "property": set(), "system-out": set(), "system-err": set(),
    }
    if any(child.tag not in children[node.tag] for node in root.iter() for child in node):
        raise ValueError("unexpected CTest report nesting")
    # Structural containers have no text payload in CTest JUnit. Only
    # leaf elements may carry output; non-whitespace tails are invalid.
    if any((node.tag in ("testsuite", "testcase", "properties") and (node.text or "").strip())
           or (node.tail or "").strip() for node in root.iter()):
        raise ValueError("unexpected CTest report text")
    # CTest emits at most one properties/output block per suite or case.
    # Repeated blocks have no defined interpretation in this report format.
    for node in root.iter():
        if node.tag in ("testsuite", "testcase"):
            metadata = collections.Counter(child.tag for child in node if child.tag != "testcase")
            if any(count > 1 for count in metadata.values()):
                raise ValueError("duplicate CTest metadata block")
    # The CTest producer emits these testcase attributes; foreign outcome
    # attributes must not be silently ignored in this acceptance gate.
    if any(set(case.attrib) - {"name", "classname", "time", "status"} for case in cases):
        raise ValueError("unexpected testcase attribute in CTest report")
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

    @unittest.skipUnless(hasattr(os, "mkfifo"), "POSIX FIFO unavailable")
    def test_cli_rejects_fifo_without_writer(self):
        with tempfile.TemporaryDirectory() as tmp:
            report = pathlib.Path(tmp) / "report.xml"
            os.mkfifo(report)
            result = subprocess.run(
                [sys.executable, str(pathlib.Path(__file__).resolve()), str(report), "core"],
                capture_output=True, text=True, timeout=3)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("regular file", result.stderr)

    def test_cli_rejects_oversized_report(self):
        script = pathlib.Path(__file__).resolve()
        good = '<testsuite tests="2" failures="0" disabled="0" skipped="0"><testcase name="core" status="run"/><testcase name="layout" status="run"/></testsuite>'
        with tempfile.TemporaryDirectory() as tmp:
            report = pathlib.Path(tmp) / "report.xml"
            with report.open("wb") as stream:
                stream.write(good.encode())
                stream.truncate(MAX_REPORT_BYTES + 1)
            result = subprocess.run(
                [sys.executable, str(script), str(report), "core", "layout"],
                capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("size limit", result.stderr)

    def test_cli_exit_status(self):
        script = pathlib.Path(__file__).resolve()
        good = '<testsuite tests="2" failures="0" disabled="0" skipped="0"><testcase name="core" status="run"/><testcase name="layout" status="run"/></testsuite>'
        with tempfile.TemporaryDirectory() as tmp:
            report = pathlib.Path(tmp) / "report with spaces.xml"
            def invoke(*required):
                return subprocess.run(
                    [sys.executable, str(script), str(report), *required],
                    capture_output=True, text=True, check=False, timeout=15)
            for body, required, expected in (
                (good, ("core", "layout"), 0),
                (good, ("core", "missing"), 1),
                (good, (), 1),
                (good.replace('failures="0"', 'failures="1"'), ("core", "layout"), 1),
                ("<testsuite>", ("core", "layout"), 1),
            ):
                with self.subTest(body=body, required=required):
                    report.write_text(body, encoding="utf-8")
                    result = invoke(*required)
                    self.assertEqual(result.returncode, expected, result.stderr)
                    if expected:
                        self.assertTrue(result.stderr.strip())
            report.unlink()
            self.assertNotEqual(invoke("core", "layout").returncode, 0)

    def test_cli_rejects_doctype_and_entity_expansion(self):
        good = '<testsuite tests="2" failures="0" disabled="0" skipped="0"><testcase name="core" status="run"/><testcase name="layout" status="run"/></testsuite>'
        with tempfile.TemporaryDirectory() as tmp:
            report = pathlib.Path(tmp) / "report.xml"
            for body in (
                '<!DOCTYPE testsuite>' + good,
                '<!DOCTYPE testsuite [<!ENTITY name "core">]>' + good.replace('name="core"', 'name="&name;"'),
            ):
                with self.subTest(body=body):
                    report.write_text(body, encoding="utf-8")
                    result = subprocess.run(
                        [sys.executable, str(pathlib.Path(__file__).resolve()), str(report), "core", "layout"],
                        capture_output=True, text=True, timeout=15)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("DOCTYPE", result.stderr)

    def test_foreign_suite_attributes(self):
        good = '<testcase name="core" status="run"/><testcase name="layout" status="run"/>'
        totals = 'tests="2" failures="0" disabled="0" skipped="0"'
        validate(ET.fromstring(f'<testsuite {totals} name="suite" hostname="host" time="0" timestamp="2026-12-24T10:00:00">{good}</testsuite>'), ("core", "layout"))
        for attr in ('status="failed"', 'outcome="skipped"', 'unexpected="1"'):
            with self.subTest(attr=attr), self.assertRaisesRegex(ValueError, "unexpected testsuite attribute"):
                validate(ET.fromstring(f'<testsuite {totals} {attr}>{good}</testsuite>'), ("core", "layout"))

    def test_ctest_junit_witness(self):
        # Shape observed from CTest 3.31.6 --output-junit. A skipped
        # or disabled test can leave CTest's process exit code at zero.
        core = '<testcase name="core" classname="core" time="0.01" status="run"><properties/><system-out>ok</system-out></testcase>'
        layout = core.replace('name="core"', 'name="layout"')
        outcomes = (
            ('failures', '<testcase name="failure" status="fail"><failure message="Failed"/><properties/><system-out/></testcase>'),
            ('skipped', '<testcase name="skip" status="notrun"><skipped message="SKIP_RETURN_CODE=1"/><properties/><system-out/></testcase>'),
            ('disabled', '<testcase name="disabled" status="disabled"><properties/><system-out>Disabled</system-out></testcase>'),
        )
        def report(extra="", total=None):
            totals = dict(tests="3" if extra else "2", failures="0", disabled="0", skipped="0")
            if total:
                totals[total] = "1"
            root = ET.fromstring(f'<testsuite name="(empty)" hostname="" time="0" timestamp="2026-12-24T10:37:41">{core}{layout}{extra}</testsuite>')
            root.attrib.update(totals)
            return root
        validate(report(), ("core", "layout"))
        for total, extra in outcomes:
            with self.subTest(total=total):
                with self.assertRaisesRegex(ValueError, total):
                    validate(report(extra, total), ("core", "layout"))
                # Forged zero totals must not conceal the individual result.
                with self.assertRaises(ValueError):
                    validate(report(extra), ("core", "layout"))

    @unittest.skipUnless(shutil.which("ctest"), "CTest executable unavailable")
    def test_live_ctest_report(self):
        # Exercise the actual producer, including zero-exit non-passing runs.
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            python = pathlib.Path(sys.executable).as_posix()
            fixture = root / "CTestTestfile.cmake"
            fixture.write_text(
                "".join(f'add_test({name} [=[{python}]=] "-c" "raise SystemExit({code})")\n'
                        for name, code in (("core", 0), ("layout", 0), ("skip", 77),
                                           ("disabled", 0), ("failure", 1))) +
                "set_tests_properties(skip PROPERTIES SKIP_RETURN_CODE 77)\n"
                "set_tests_properties(disabled PROPERTIES DISABLED TRUE)\n",
                encoding="utf-8")
            for extra, expected in (("", True), ("skip", False), ("disabled", False),
                                    ("failure", False)):
                with self.subTest(extra=extra):
                    report = root / ("report-" + (extra or "success") + ".xml")
                    pattern = "^(core|layout" + ("|" + extra if extra else "") + ")$"
                    result = subprocess.run(
                        ["ctest", "--test-dir", str(root), "-R", pattern,
                         "--no-tests=error", "--output-junit", str(report)],
                        capture_output=True, text=True, timeout=30, check=False)
                    if extra == "failure":
                        self.assertNotEqual(result.returncode, 0)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                    tree = ET.parse(report).getroot()
                    if expected:
                        validate(tree, ("core", "layout"))
                    else:
                        with self.assertRaises(ValueError):
                            validate(tree, ("core", "layout"))
                        for key in ("failures", "disabled", "skipped", "errors"):
                            if key in tree.attrib:
                                tree.set(key, "0")
                        with self.assertRaises(ValueError):
                            validate(tree, ("core", "layout"))
                    cli = subprocess.run(
                        [sys.executable, str(pathlib.Path(__file__).resolve()),
                         str(report), "core", "layout"],
                        capture_output=True, text=True, timeout=15, check=False)
                    self.assertEqual(cli.returncode, 0 if expected else 1, cli.stderr)

            # A genuine CTest run can be successful while selecting only a
            # strict subset of the required tests. The CLI must reject it.
            filtered = root / "report-filtered.xml"
            result = subprocess.run(
                ["ctest", "--test-dir", str(root), "-R", "^core$",
                 "--no-tests=error", "--output-junit", str(filtered)],
                capture_output=True, text=True, timeout=30, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            cli = subprocess.run(
                [sys.executable, str(pathlib.Path(__file__).resolve()),
                 str(filtered), "core", "layout"],
                capture_output=True, text=True, timeout=15, check=False)
            self.assertEqual(cli.returncode, 1, cli.stderr)
            self.assertIn("missing=['layout']", cli.stderr)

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

    def test_report_child_contract(self):
        good = '<testcase name="core" status="run"><properties/><system-out>ok</system-out></testcase><testcase name="layout" status="run"/>'
        self.check(good)
        for extra in ('<property name="orphan"/>',
                      '<properties><system-out>text</system-out></properties>',
                      '<system-out><properties/></system-out>'):
            with self.subTest(extra=extra), self.assertRaisesRegex(ValueError, "nesting"):
                self.check(good + extra)

    def test_report_rejects_text_outside_payload_elements(self):
        good = '<testcase name="core" status="run"><properties/><system-out>output</system-out></testcase><testcase name="layout" status="run"/>'
        self.check("\n  " + good + "\n")
        for body in (
            "unexpected suite text" + good,
            good + "unexpected tail",
            good.replace("<properties/>", "<properties>unexpected text</properties>"),
            good.replace("<properties/>", "unexpected test text<properties/>"),
            good.replace("</system-out>", "</system-out>unexpected tail"),
        ):
            with self.subTest(body=body), self.assertRaisesRegex(ValueError, "unexpected CTest report text"):
                self.check(body)

    def test_foreign_testcase_attributes(self):
        good = '<testcase name="core" classname="core" time="0.01" status="run"/><testcase name="layout" status="run"/>'
        self.check(good)
        for attribute in ('result="failed"', 'outcome="skipped"', 'unexpected="1"'):
            with self.subTest(attribute=attribute), self.assertRaisesRegex(ValueError, "unexpected testcase attribute"):
                self.check(good.replace('status="run"', 'status="run" ' + attribute, 1))

    def test_duplicate_metadata_blocks(self):
        good = '<testcase name="core" status="run"><properties/><system-out>ok</system-out></testcase><testcase name="layout" status="run"/>'
        self.check(good + '<system-out>suite output</system-out>')
        for body in (
            good.replace('<properties/>', '<properties/><properties/>'),
            good.replace('</system-out>', '</system-out><system-out>other</system-out>'),
            good + '<system-err/><system-err/>',
        ):
            with self.subTest(body=body), self.assertRaisesRegex(ValueError, "duplicate CTest metadata"):
                self.check(body)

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
            # Bound the actual read rather than relying on a prior stat size.
            flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
            fd = os.open(sys.argv[1], flags)
            with os.fdopen(fd, "rb") as report:
                if not stat.S_ISREG(os.fstat(report.fileno()).st_mode):
                    raise ValueError("CTest report must be a regular file")
                data = report.read(MAX_REPORT_BYTES + 1)
            if len(data) > MAX_REPORT_BYTES:
                raise ValueError("CTest report exceeds size limit")
            validate(ET.fromstring(data, parser=ET.XMLParser(target=CTestTreeBuilder())), sys.argv[2:])
        except (OSError, ET.ParseError, ValueError) as exc:
            sys.exit(f"CTest results invalid: {exc}")
