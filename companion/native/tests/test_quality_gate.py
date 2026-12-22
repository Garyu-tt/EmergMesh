# SPDX-License-Identifier: GPL-2.0-only
"""Gate negative controls. Fixture claims/media are NOT release qualification."""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
try:
    import quality_gate as gate
finally:
    sys.path.remove(str(SCRIPTS))


SYNTHETIC_SOURCES = {"repository/companion/native/src/app.cpp": b"// fixture app\n",
                     "exoui/src/graph.cpp": b"// fixture dependency\n"}


def manifest_fixture(root: Path, application: Path, lock: Path,
                     sources: dict[str, bytes] | None = None) -> tuple[Path, dict]:
    """Explicitly synthetic positive control for schema/integrity validation."""
    root.mkdir(parents=True, exist_ok=True)
    exoui = gate.lock_identity(lock)
    records = {name: {"bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
               for name, content in (SYNTHETIC_SOURCES if sources is None else sources).items()}
    inventory_sha = hashlib.sha256(json.dumps(records, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    inventory = {"schema": 2, "application_commit": "b" * 40, "exoui_commit": exoui["commit"],
                 "exoui_source_tree_sha256": exoui["source_tree_sha256"], "source_tree_sha256": inventory_sha, "files": records}
    build = {"completed": True, "source": {"application_commit": "b" * 40,
             "exoui_commit": exoui["commit"], "exoui_source_tree_sha256": exoui["source_tree_sha256"], "source_tree_sha256": inventory_sha},
             "binaries": {"EmergMeshCompanion.exe": {"sha256": gate.sha(application), "bytes": application.stat().st_size}}}
    entries = []
    for kind in sorted(gate.KINDS):
        path = root / (kind + ".json")
        value = build if kind == "build_receipt" else inventory if kind == "source_inventory" else {"synthetic_test_fixture": True, "not_release_evidence": True}
        path.write_text(json.dumps(value), encoding="utf-8")
        entries.append({"id": kind, "kind": kind, "path": path.name, "bytes": path.stat().st_size, "sha256": gate.sha(path)})
    checkpoint = lambda refs: {"status": "PASS", "reason": "Synthetic validator positive control only", "evidence": refs}
    categories = {}
    for category, checks in gate.CHECKS.items():
        kind = "test_report" if category in ("Functional", "Interaction") else "security_report" if category == "Security" else "performance_report" if category == "Performance" else "screenshot"
        categories[category] = {"status": "PASS", "checks": {name: checkpoint([kind] + (["recording"] if category == "Visual" else [])) for name in checks}}
    document = {"schema": 1, "candidate_id": "synthetic-unit-fixture", "version": "0.6.0",
                "candidate": {"application_revision": "b" * 40, "application_sha256": gate.sha(application), "exoui": exoui},
                "authors": ["fixture-author"], "evidence": entries, "build_evidence": "build_receipt", "source_evidence": "source_inventory", "categories": categories,
                "known_issues": [], "review": {"reviewer": "fixture-reviewer", "assessment": checkpoint(["review"])},
                "owner_ux_acceptance": {"actor": "fixture-owner", "assessment": checkpoint(["owner_acceptance"])}}
    path = root / "gate.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    return path, document


class QualityGateTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="em-quality-gate-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.application = self.root / "app.exe"
        self.application.write_bytes(b"not a PE; validator fixture only")
        self.lock = self.root / "EXOUI.lock.json"
        dependency = {name[len("exoui/"):]: {"bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
                      for name, content in SYNTHETIC_SOURCES.items() if name.startswith("exoui/")}
        tree = hashlib.sha256(json.dumps(dependency, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        self.lock.write_text(json.dumps({"commit": "a" * 40, "source_tree_sha256": tree}), encoding="utf-8")
        self.manifest, self.document = manifest_fixture(self.root / "evidence", self.application, self.lock)

    def evaluate(self, document=None, mode="candidate"):
        if document is not None:
            self.manifest.write_text(json.dumps(document), encoding="utf-8")
        return gate.evaluate(self.manifest, self.manifest.parent, self.application, self.lock, version="0.6.0", mode=mode,
                             packaged_sources=SYNTHETIC_SOURCES)

    def test_json_input_changes_during_snapshot_are_refused(self):
        import os
        original_open = Path.open
        for target in (self.manifest.resolve(), self.lock.resolve()):
            for operation in ("replace", "metadata", "grow"):
                with self.subTest(target=target.name, operation=operation):
                    original = target.read_bytes()
                    def change_then_open(path, *args, **kwargs):
                        if path == target and args == ("rb",):
                            if operation == "replace":
                                replacement = path.with_suffix(".new")
                                replacement.write_bytes(original)
                                replacement.replace(path)
                            elif operation == "metadata":
                                st = path.stat()
                                os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))
                            else:
                                with original_open(path, "ab") as stream:
                                    stream.write(b" ")
                        return original_open(path, *args, **kwargs)
                    try:
                        with patch.object(Path, "open", change_then_open):
                            with self.assertRaisesRegex(gate.GateError, "JSON input changed"):
                                gate.json_bytes(target)
                    finally:
                        target.write_bytes(original)
                    self.assertEqual(gate.json_bytes(target), original)


    def test_json_snapshot_growth_reads_only_initial_size_plus_one(self):
        original_open = Path.open
        target = self.manifest
        content = target.read_bytes()
        budgets = []
        class GrowingStream:
            def __init__(self, stream):
                self.stream = stream
            def __enter__(self):
                return self
            def __exit__(self, *args):
                self.stream.close()
            def fileno(self):
                return self.stream.fileno()
            def read(self, budget):
                budgets.append(budget)
                with original_open(target, "ab") as writer:
                    writer.write(b" " * 4096)
                return self.stream.read(budget)
        def open_file(path, *args, **kwargs):
            stream = original_open(path, *args, **kwargs)
            return GrowingStream(stream) if path == target and args == ("rb",) else stream
        with patch.object(Path, "open", open_file):
            with self.assertRaisesRegex(gate.GateError, "JSON input changed"):
                gate.json_bytes(target)
        self.assertEqual(budgets, [len(content) + 1])

    def test_hash_refuses_a_different_open_file_with_identical_bytes(self):
        original_open = Path.open
        self.application = self.application.resolve()
        evidence = (self.manifest.parent / "recording.json").resolve()
        for target in (self.application, evidence):
            alias = target.with_suffix(".alternate")
            alias.write_bytes(target.read_bytes())
            for mode in ("candidate", "stable"):
                with self.subTest(target=target.name, mode=mode):
                    def redirect(path, *args, **kwargs):
                        return original_open(alias if path == target and args == ("rb",) else path, *args, **kwargs)
                    with patch.object(Path, "open", redirect):
                        with self.assertRaisesRegex(gate.GateError, "Application changed|changed after evidence"):
                            self.evaluate(mode=mode)
            alias.unlink()
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])

    def test_hash_refuses_wrong_descriptor_before_read(self):
        from unittest.mock import Mock
        for target in (self.application, self.manifest.parent / "recording.json"):
            with self.subTest(target=target.name):
                alias = target.with_suffix(".alternate")
                alias.write_bytes(target.read_bytes())
                initial = target.lstat()
                with alias.open("rb") as real:
                    stream = Mock(wraps=real)
                    stream.__enter__ = Mock(return_value=stream)
                    stream.__exit__ = Mock(return_value=False)
                    with patch.object(Path, "open", return_value=stream):
                        with self.assertRaisesRegex(gate.GateError, "open file identity"):
                            gate.sha(target, initial.st_size, expected_metadata=initial)
                    stream.read.assert_not_called()
                alias.unlink()

    def test_application_growth_during_hash_is_refused_in_all_modes(self):
        original = self.application.read_bytes()
        original_open = Path.open
        for mode in ("unreviewed", "candidate", "stable"):
            with self.subTest(mode=mode):
                self.application.write_bytes(original)
                def grow_then_open(target, *args, **kwargs):
                    if target == self.application and args == ("rb",):
                        with original_open(target, "ab") as stream:
                            stream.write(b"x" * 4096)
                    return original_open(target, *args, **kwargs)
                with patch.object(Path, "open", grow_then_open):
                    with self.assertRaisesRegex(gate.GateError, "Application changed"):
                        if mode == "unreviewed":
                            gate.unreviewed(self.application, self.lock)
                        else:
                            self.evaluate(mode=mode)
        self.application.write_bytes(original)
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])

    def test_same_size_application_replacement_and_mutation_are_refused(self):
        original = self.application.read_bytes()
        original_open = Path.open
        self.application = self.application.resolve()
        for mode in ("unreviewed", "candidate", "stable"):
            for operation in ("replace", "rewrite"):
                with self.subTest(mode=mode, operation=operation):
                    self.application.write_bytes(original)
                    def change_then_open(target, *args, **kwargs):
                        if target == self.application and args == ("rb",):
                            if operation == "replace":
                                replacement = target.with_suffix(".new")
                                replacement.write_bytes(original)
                                replacement.replace(target)
                            else:
                                import os
                                st = target.stat()
                                # Keep bytes and size identical but make a
                                # deterministic metadata change.
                                os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))
                        return original_open(target, *args, **kwargs)
                    with patch.object(Path, "open", change_then_open):
                        with self.assertRaisesRegex(gate.GateError, "Application changed"):
                            if mode == "unreviewed":
                                gate.unreviewed(self.application, self.lock)
                            else:
                                self.evaluate(mode=mode)
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])

    def test_empty_application_cannot_be_a_release_candidate(self):
        self.application.write_bytes(b"")
        self.manifest, self.document = manifest_fixture(
            self.root / "evidence", self.application, self.lock)
        for mode in ("candidate", "stable"):
            with self.subTest(mode=mode):
                with self.assertRaisesRegex(gate.GateError, "nonempty"):
                    self.evaluate(mode=mode)
        with self.assertRaisesRegex(gate.GateError, "nonempty"):
            gate.unreviewed(self.application, self.lock)

    def test_complete_positive_control_and_default_candidate(self):
        result = self.evaluate(mode="stable")
        self.assertTrue(result["stable_eligible"])
        self.assertEqual(result["release_mode"], "stable")
        self.assertTrue(result["evidence_verified"])
        candidate = gate.unreviewed(self.application, self.lock)
        self.assertEqual(candidate["status"], "NOT_RUN")
        self.assertFalse(candidate["stable_eligible"])
        self.assertIsNone(candidate["known_issues"])

    def test_known_issue_requires_absolute_https_url(self):
        for url in ("https://", "https:///issue/1", "https://example.test:bad/1",
                    "https://user@example.test/1", "https://example.test/a b",
                    "https://example.test/a\n b", "https://[broken/1"):
            with self.subTest(url=url):
                document = copy.deepcopy(self.document)
                document["known_issues"] = [{"id": "bug", "url": url,
                    "assessment": {"status": "PASS", "reason": "Synthetic control",
                                   "evidence": ["test_report"]}}]
                with self.assertRaisesRegex(gate.GateError, "Issue URL"):
                    self.evaluate(document, mode="stable")
        document["known_issues"][0]["url"] = "https://example.test:443/issue/1?view=all#note"
        self.assertTrue(self.evaluate(document, mode="stable")["stable_eligible"])

    def test_nonpass_issue_never_becomes_stable_and_status_is_preserved(self):
        for status in ("FAIL", "BLOCKED", "NOT_RUN"):
            with self.subTest(status=status):
                document = copy.deepcopy(self.document)
                document["known_issues"] = [{"id": "open-bug", "url": "https://example.test/issue/1", "assessment": {"status": status, "reason": "Unresolved user-visible defect", "evidence": []}}]
                result = self.evaluate(document)
                self.assertEqual(result["status"], status)
                self.assertEqual(result["known_issues"][0]["status"], status)
                with self.assertRaises(gate.StableBlocked) as caught:
                    self.evaluate(mode="stable")
                self.assertEqual(caught.exception.result["status"], status)

    def test_missing_category_checkpoint_and_unproven_pass(self):
        for change in (lambda d: d["categories"].pop("Security"),
                       lambda d: d["categories"]["Performance"]["checks"].pop("idle_redraw"),
                       lambda d: d["categories"]["Interaction"]["checks"]["rapid_mixed_input"].update(evidence=[])):
            document = copy.deepcopy(self.document)
            change(document)
            with self.assertRaises(gate.GateError):
                self.evaluate(document)

    def test_unknown_status_or_collapsed_failed_checkpoint_is_invalid(self):
        for status in ("NOT RUN", "GREEN", True, "FAIL"):
            document = copy.deepcopy(self.document)
            document["categories"]["Performance"]["checks"]["idle_cpu_ram"]["status"] = status
            with self.assertRaises(gate.GateError):
                self.evaluate(document)

    def test_known_failed_category_is_a_valid_candidate_not_stable(self):
        document = copy.deepcopy(self.document)
        document["categories"]["Performance"]["checks"]["idle_cpu_ram"]["status"] = "FAIL"
        document["categories"]["Performance"]["status"] = "FAIL"
        self.assertEqual(self.evaluate(document)["categories"]["Performance"], "FAIL")
        with self.assertRaises(gate.StableBlocked):
            self.evaluate(mode="stable")

    def test_evidence_growth_after_stat_is_read_within_declared_budget(self):
        path = self.manifest.parent / "recording.json"
        expected = path.stat().st_size
        original_open = Path.open
        reads = []
        class BoundedReader:
            def __init__(self, stream):
                self.stream = stream
            def __enter__(self):
                return self
            def __exit__(self, *args):
                self.stream.close()
            def fileno(self):
                return self.stream.fileno()
            def readable(self):
                return True
            def read(self, n=-1):
                if not reads:
                    with original_open(path, "ab") as stream:
                        stream.write(b"x" * 4096)
                reads.append(n)
                if n < 0 or n > expected + 1:
                    raise AssertionError("unbounded evidence read")
                return self.stream.read(n)
            def readinto(self, buffer):
                reads.append(len(buffer))
                if len(buffer) > expected + 1:
                    raise AssertionError("unbounded evidence readinto")
                return self.stream.readinto(buffer)
        def wrap_open(target, *args, **kwargs):
            if target == path and args == ("rb",):
                return BoundedReader(original_open(target, *args, **kwargs))
            return original_open(target, *args, **kwargs)
        with patch.object(Path, "open", wrap_open):
            with self.assertRaisesRegex(gate.GateError, "Evidence hash/size mismatch"):
                self.evaluate(mode="stable")
        self.assertTrue(reads)
        self.assertLessEqual(sum(reads), expected + 1)

    def test_same_size_evidence_replacement_and_metadata_change_are_refused(self):
        import os
        path = (self.manifest.parent / "recording.json").resolve()
        original = path.read_bytes()
        original_open = Path.open
        for mode in ("candidate", "stable"):
            for operation in ("replace", "rewrite"):
                with self.subTest(mode=mode, operation=operation):
                    def change_then_open(target, *args, **kwargs):
                        if target == path and args == ("rb",):
                            if operation == "replace":
                                replacement = target.with_suffix(".new")
                                replacement.write_bytes(original)
                                replacement.replace(target)
                            else:
                                st = target.stat()
                                os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))
                        return original_open(target, *args, **kwargs)
                    with patch.object(Path, "open", change_then_open):
                        with self.assertRaisesRegex(gate.GateError, "changed after evidence"):
                            self.evaluate(mode=mode)
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])

    def test_mutated_evidence_refused_even_for_candidate(self):
        (self.manifest.parent / "test_report.json").write_bytes(b"changed evidence")
        with self.assertRaisesRegex(gate.GateError, "hash/size mismatch"):
            self.evaluate()

    def test_stale_binary_and_dependency_lock_refused(self):
        original = self.application.read_bytes()
        self.application.write_bytes(original + b" changed")
        with self.assertRaisesRegex(gate.GateError, "application SHA"):
            self.evaluate()
        self.application.write_bytes(original)
        changed = json.loads(self.lock.read_text())
        changed["commit"] = "d" * 40
        self.lock.write_text(json.dumps(changed), encoding="utf-8")
        with self.assertRaisesRegex(gate.GateError, "ExoUI pin/lock"):
            self.evaluate()

    def test_rehashed_build_receipt_cannot_claim_a_different_revision(self):
        path = self.manifest.parent / "build_receipt.json"
        build = json.loads(path.read_text())
        build["source"]["application_commit"] = "f" * 40
        path.write_text(json.dumps(build), encoding="utf-8")
        for entry in self.document["evidence"]:
            if entry["id"] == "build_receipt":
                entry.update(bytes=path.stat().st_size, sha256=gate.sha(path))
        with self.assertRaisesRegex(gate.GateError, "revision/dependency binding"):
            self.evaluate(self.document)

    def test_rehashed_inventory_still_must_match_build_receipt(self):
        path = self.manifest.parent / "source_inventory.json"
        inventory = json.loads(path.read_bytes())
        inventory["files"]["repository/companion/native/src/app.cpp"]["sha256"] = "e" * 64
        inventory["source_tree_sha256"] = hashlib.sha256(json.dumps(inventory["files"], sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        path.write_text(json.dumps(inventory), encoding="utf-8")
        for entry in self.document["evidence"]:
            if entry["id"] == "source_inventory":
                entry.update(bytes=path.stat().st_size, sha256=gate.sha(path))
        with self.assertRaisesRegex(gate.GateError, "Source inventory digest differs from the build receipt"):
            self.evaluate(self.document)

    def test_independent_review_and_recorded_baseline_policy_required(self):
        document = copy.deepcopy(self.document)
        document["review"]["reviewer"] = "FIXTURE-AUTHOR"
        with self.assertRaisesRegex(gate.GateError, "distinct"):
            self.evaluate(document)
        document = copy.deepcopy(self.document)
        document["owner_ux_acceptance"] = {"actor": None, "assessment": {"status": "NOT_RUN", "reason": "Approved baseline policy has not been recorded", "evidence": []}}
        self.assertEqual(self.evaluate(document)["owner_ux_acceptance"], "NOT_RUN")
        with self.assertRaises(gate.StableBlocked):
            self.evaluate(mode="stable")

    def test_visual_recording_and_evidence_kinds_required(self):
        document = copy.deepcopy(self.document)
        for check in document["categories"]["Visual"]["checks"].values():
            check["evidence"] = ["screenshot"]
        with self.assertRaisesRegex(gate.GateError, "recording"):
            self.evaluate(document)
        document = copy.deepcopy(self.document)
        document["categories"]["Security"]["checks"]["consent_policy"]["evidence"] = ["test_report"]
        with self.assertRaisesRegex(gate.GateError, "security_report"):
            self.evaluate(document)

    def test_paths_and_symlink_escape_refused(self):
        for path in ("../outside", "/absolute", "C:/outside", "nested\\file", "./test_report.json"):
            document = copy.deepcopy(self.document)
            document["evidence"][0]["path"] = path
            with self.subTest(path=path), self.assertRaises(gate.GateError):
                self.evaluate(document)
        path = self.manifest.parent / "test_report.json"
        outside = self.root / "outside.json"
        outside.write_bytes(path.read_bytes())
        path.unlink()
        try:
            path.symlink_to(outside)
        except OSError as error:
            self.skipTest(f"Symlinks not available: {error}")
        with self.assertRaisesRegex(gate.GateError, "symlink"):
            self.evaluate(self.document)

    def test_distinct_evidence_paths_cannot_alias_the_same_file(self):
        source = self.manifest.parent / "test_report.json"
        alias = self.manifest.parent / "review.json"
        alias.unlink()
        try:
            alias.hardlink_to(source)
        except OSError as error:
            self.skipTest(f"Hard links not available: {error}")
        # The fixture claims differ, but the two names are one physical file.
        for entry in self.document["evidence"]:
            if entry["id"] == "review":
                entry.update(bytes=alias.stat().st_size, sha256=gate.sha(alias))
        with self.assertRaisesRegex(gate.GateError, "Duplicate evidence file"):
            self.evaluate(self.document, mode="stable")
        content = alias.read_bytes()
        alias.unlink()
        alias.write_bytes(content)
        # Separate files with identical bytes are not filesystem aliases.
        self.assertTrue(self.evaluate(self.document, mode="stable")["stable_eligible"])

    def test_duplicate_json_keys_and_unknown_fields_refused(self):
        self.manifest.write_text('{"schema":1,"schema":1}', encoding="utf-8")
        with self.assertRaisesRegex(gate.GateError, "Duplicate JSON"):
            self.evaluate()
        document = copy.deepcopy(self.document)
        document["stable_override"] = True
        with self.assertRaises(gate.GateError):
            self.evaluate(document)

    def test_nonfinite_exponents_and_unpaired_surrogates_rejected(self):
        # Python's JSON decoder otherwise accepts overflow and lone UTF-16 surrogates.
        for raw in (br'{"nested":[1e999]}', br'{"nested":[-1e999]}',
                    br'{"nested":["\ud800"]}', br'{"\udfff":1}'):
            with self.subTest(raw=raw), self.assertRaises(gate.GateError):
                gate.parse_json(raw)
        self.assertEqual(gate.parse_json(br'{"x":"\ud83d\ude00","n":1.25}'),
                         {"x": "\U0001f600", "n": 1.25})

    def test_json_integer_and_nesting_limits(self):
        for raw in (b'{"n":' + b'9' * 129 + b'}',
                    b'{"n":-' + b'9' * 129 + b'}',
                    b'[' * 65 + b'0' + b']' * 65,
                    b'[' * 2000 + b'0' + b']' * 2000):
            with self.subTest(size=len(raw)), self.assertRaises(gate.GateError):
                gate.parse_json(raw)
        self.assertEqual(gate.parse_json(b'9' * 128), int('9' * 128))
        self.assertIsInstance(gate.parse_json(b'[' * 64 + b'0' + b']' * 64), list)

    def test_invalid_scalar_in_manifest_cannot_be_stable(self):
        for reason in ("\ud800", "\udfff"):
            document = copy.deepcopy(self.document)
            document["review"]["assessment"]["reason"] = reason
            with self.subTest(reason=repr(reason)), self.assertRaises(gate.GateError):
                self.evaluate(document, mode="stable")
        self.assertTrue(self.evaluate(self.document, mode="stable")["stable_eligible"])

    def test_source_comparison_required_for_stable_and_added_removed_changed_files_refused(self):
        args = (self.manifest, self.manifest.parent, self.application, self.lock)
        result = gate.evaluate(*args, version="0.6.0")
        self.assertEqual(result["source_binding"]["status"], "NOT_RUN")
        self.assertFalse(result["stable_eligible"])
        with self.assertRaises(gate.StableBlocked):
            gate.evaluate(*args, version="0.6.0", mode="stable")
        for change in (lambda s: s.update({"repository/companion/native/new.cpp": b"added"}),
                       lambda s: s.pop("repository/companion/native/src/app.cpp"),
                       lambda s: s.update({"repository/companion/native/src/app.cpp": b"changed"})):
            sources = dict(SYNTHETIC_SOURCES)
            change(sources)
            with self.assertRaisesRegex(gate.GateError, "Packaged source differs"):
                gate.evaluate(*args, version="0.6.0", mode="stable", packaged_sources=sources)

    def test_late_nonstructured_evidence_replacement_is_refused(self):
        original = gate.sha
        target = self.manifest.parent / "screenshot.json"
        trigger = self.manifest.parent / "test_report.json"
        for mode in ("candidate", "stable"):
            for changed_bytes in (False, True):
                with self.subTest(mode=mode, changed_bytes=changed_bytes):
                    content = target.read_bytes()
                    def replace_late(path, expected_bytes=None, **kwargs):
                        checksum = original(path, expected_bytes, **kwargs)
                        if path == trigger:
                            replacement = target.with_suffix(".new")
                            replacement.write_bytes(b"changed" if changed_bytes else content)
                            replacement.replace(target)
                        return checksum
                    try:
                        with patch.object(gate, "sha", side_effect=replace_late):
                            with self.assertRaisesRegex(gate.GateError, "changed after evidence"):
                                self.evaluate(mode=mode)
                    finally:
                        target.write_bytes(content)
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])

    def test_structured_evidence_replacement_between_hash_and_parse_is_refused(self):
        original = gate.sha
        for target_name in ("build_receipt.json", "source_inventory.json"):
            for mode in ("candidate", "stable"):
                with self.subTest(target=target_name, mode=mode):
                    target = self.manifest.parent / target_name
                    trigger = self.manifest.parent / "test_report.json"
                    def replace_after_verification(path, expected_bytes=None, **kwargs):
                        checksum = original(path, expected_bytes, **kwargs)
                        if path == trigger:
                            replacement = target.with_suffix(".new")
                            replacement.write_bytes(target.read_bytes())
                            replacement.replace(target)
                        return checksum
                    with patch.object(gate, "sha", side_effect=replace_after_verification):
                        with self.assertRaisesRegex(gate.GateError, "changed after evidence"):
                            self.evaluate(mode=mode)
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])

    def test_json_decisions_are_bound_to_the_same_read_bytes(self):
        original = self.manifest.read_bytes()
        parse = gate.parse_json
        def mutate_manifest_after_snapshot(content):
            if content == original:
                self.manifest.write_bytes(b"changed on disk after snapshot")
            return parse(content)
        with patch.object(gate, "parse_json", side_effect=mutate_manifest_after_snapshot):
            with self.assertRaisesRegex(gate.GateError, "Candidate input changed"):
                self.evaluate(mode="stable")
        self.manifest.write_bytes(original)
        result = self.evaluate(mode="stable")
        self.assertEqual(result["manifest_sha256"], hashlib.sha256(original).hexdigest())
        receipt = self.manifest.parent / "build_receipt.json"
        digest = gate.sha
        def mutate_receipt_after_hash(path, expected_bytes=None, **kwargs):
            value = digest(path, expected_bytes, **kwargs)
            if path == receipt:
                path.write_bytes(b"different receipt after evidence hash")
            return value
        with patch.object(gate, "sha", side_effect=mutate_receipt_after_hash), self.assertRaisesRegex(gate.GateError, "changed after evidence"):
            self.evaluate(mode="stable")



    def test_unreviewed_candidate_inputs_remain_bound_until_decision(self):
        original = gate.lock_identity
        for target in (self.application, self.lock):
            with self.subTest(target=target.name):
                def replace_late(path, **kwargs):
                    identity = original(path, **kwargs)
                    replacement = target.with_suffix(".new")
                    replacement.write_bytes(target.read_bytes())
                    replacement.replace(target)
                    return identity
                with patch.object(gate, "lock_identity", side_effect=replace_late):
                    with self.assertRaisesRegex(gate.GateError, "Candidate input changed"):
                        gate.unreviewed(self.application, self.lock)
        self.assertEqual(gate.unreviewed(self.application, self.lock)["status"], "NOT_RUN")

    def test_initial_evidence_root_resolution_failure_is_gate_error(self):
        original = Path.resolve
        for mode in ("candidate", "stable"):
            for error in (RuntimeError("symlink loop"), FileNotFoundError("root disappeared")):
                with self.subTest(mode=mode, error=type(error).__name__):
                    def fail_root(path, *args, **kwargs):
                        if path == self.manifest.parent:
                            raise error
                        return original(path, *args, **kwargs)
                    with patch.object(Path, "resolve", fail_root):
                        with self.assertRaisesRegex(gate.GateError, "EvidenceRoot"):
                            self.evaluate(mode=mode)
        self.assertEqual(self.evaluate()["status"], "PASS")

    def test_evidence_root_retargeted_during_check_is_refused(self):
        alias = self.root / "evidence-alias"
        other = self.root / "other-evidence"
        other.mkdir()
        try:
            alias.symlink_to(self.manifest.parent, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"Symlinks not available: {error}")
        original = gate.checkpoint
        for mode in ("candidate", "stable"):
            with self.subTest(mode=mode):
                def retarget(*args, **kwargs):
                    if alias.resolve() != other:
                        alias.unlink()
                        alias.symlink_to(other, target_is_directory=True)
                    return original(*args, **kwargs)
                def evaluate():
                    return gate.evaluate(self.manifest, alias, self.application, self.lock,
                                         version="0.6.0", mode=mode, packaged_sources=SYNTHETIC_SOURCES)
                self.assertEqual(evaluate()["status"], "PASS")
                try:
                    with patch.object(gate, "checkpoint", side_effect=retarget):
                        with self.assertRaisesRegex(gate.GateError, "EvidenceRoot changed"):
                            evaluate()
                finally:
                    alias.unlink()
                    alias.symlink_to(self.manifest.parent, target_is_directory=True)
                self.assertEqual(evaluate()["status"], "PASS")

    def test_gate_manifest_changed_during_evidence_check_is_refused(self):
        original = gate.checkpoint
        for mode in ("candidate", "stable"):
            with self.subTest(mode=mode):
                content = self.manifest.read_bytes()
                changed = False
                def checkpoint(*args, **kwargs):
                    nonlocal changed
                    if not changed:
                        replacement = self.manifest.with_suffix(".new")
                        replacement.write_bytes(content + b" ")
                        replacement.replace(self.manifest)
                        changed = True
                    return original(*args, **kwargs)
                try:
                    with patch.object(gate, "checkpoint", side_effect=checkpoint):
                        with self.assertRaisesRegex(gate.GateError, "Candidate input changed"):
                            self.evaluate(mode=mode)
                finally:
                    self.manifest.write_bytes(content)
                self.assertEqual(self.evaluate(mode=mode)["status"], "PASS")

    def test_candidate_inputs_replaced_during_evidence_check_are_refused(self):
        original = gate.sha
        trigger = self.manifest.parent / "test_report.json"
        for target in (self.application, self.lock):
            for mode in ("candidate", "stable"):
                with self.subTest(target=target.name, mode=mode):
                    def replace_late(path, expected_bytes=None, **kwargs):
                        checksum = original(path, expected_bytes, **kwargs)
                        if path == trigger:
                            replacement = target.with_suffix(".new")
                            replacement.write_bytes(target.read_bytes())
                            replacement.replace(target)
                        return checksum
                    with patch.object(gate, "sha", side_effect=replace_late):
                        with self.assertRaisesRegex(gate.GateError, "Candidate input changed"):
                            self.evaluate(mode=mode)
        self.assertTrue(self.evaluate(mode="stable")["stable_eligible"])


if __name__ == "__main__":
    unittest.main()
