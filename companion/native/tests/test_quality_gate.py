# SPDX-License-Identifier: GPL-2.0-only
"""Gate negative controls. Fixture claims/media are NOT release qualification."""
from __future__ import annotations

import copy
import hashlib
import json
import os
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
        self.root = Path(self.temporary.name)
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

    def test_complete_positive_control_and_default_candidate(self):
        result = self.evaluate(mode="stable")
        self.assertTrue(result["stable_eligible"])
        self.assertEqual(result["release_mode"], "stable")
        self.assertTrue(result["evidence_verified"])
        candidate = gate.unreviewed(self.application, self.lock)
        self.assertEqual(candidate["status"], "NOT_RUN")
        self.assertFalse(candidate["stable_eligible"])
        self.assertIsNone(candidate["known_issues"])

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

    def test_distinct_evidence_ids_cannot_alias_same_file(self):
        entries = self.document["evidence"]
        original = next(e for e in entries if e["id"] == "test_report")
        alias = next(e for e in entries if e["id"] == "security_report")
        alias_path = self.manifest.parent / alias["path"]
        alias_path.unlink()
        try:
            os.link(self.manifest.parent / original["path"], alias_path)
        except OSError as error:
            self.skipTest(f"Hard links not available: {error}")
        alias.update(bytes=original["bytes"], sha256=original["sha256"])
        with self.assertRaisesRegex(gate.GateError, "Duplicate evidence file"):
            self.evaluate(mode="stable", document=self.document)

    def test_evidence_size_change_after_path_check_refused(self):
        entry = next(e for e in self.document["evidence"] if e["id"] == "test_report")
        target = self.manifest.parent / entry["path"]
        expanded = target.read_bytes() + b" "
        entry["sha256"] = hashlib.sha256(expanded).hexdigest()
        original_open = Path.open
        changed = False

        def grow_on_open(path, *args, **kwargs):
            nonlocal changed
            if path == target and args and args[0] == "rb" and not changed:
                changed = True
                with original_open(path, "ab") as stream:
                    stream.write(b" ")
            return original_open(path, *args, **kwargs)

        with patch.object(Path, "open", grow_on_open):
            with self.assertRaisesRegex(gate.GateError, "Evidence hash/size mismatch"):
                self.evaluate(self.document)
        self.assertTrue(changed)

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

    def test_resealed_dependency_inventory_cannot_replace_pinned_exoui(self):
        # Both receipts and the supplied bytes agree with the replacement;
        # the independently pinned ExoUI tree must still reject it.
        sources = dict(SYNTHETIC_SOURCES)
        sources["exoui/src/graph.cpp"] += b"// substitute dependency\n"
        root = self.manifest.parent
        inventory_path = root / "source_inventory.json"
        build_path = root / "build_receipt.json"
        inventory = json.loads(inventory_path.read_bytes())
        build = json.loads(build_path.read_bytes())
        inventory["files"] = {name: {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                              for name, data in sources.items()}
        tree = hashlib.sha256(json.dumps(inventory["files"], sort_keys=True,
                                        separators=(",", ":")).encode()).hexdigest()
        inventory["source_tree_sha256"] = tree
        build["source"]["source_tree_sha256"] = tree
        for path, value in ((inventory_path, inventory), (build_path, build)):
            path.write_text(json.dumps(value), encoding="utf-8")
            entry = next(e for e in self.document["evidence"] if e["path"] == path.name)
            entry.update(bytes=path.stat().st_size, sha256=gate.sha(path))
        self.manifest.write_text(json.dumps(self.document), encoding="utf-8")
        for mode in ("candidate", "stable"):
            with self.subTest(mode=mode), self.assertRaisesRegex(gate.GateError, "ExoUI content differs from lock"):
                gate.evaluate(self.manifest, root, self.application, self.lock,
                              version="0.6.0", mode=mode, packaged_sources=sources)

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

    def test_json_nonfinite_numbers_refused_including_exponent_overflow(self):
        for token in ("NaN", "Infinity", "-Infinity", "1e999", "-1e999"):
            with self.subTest(token=token), self.assertRaisesRegex(gate.GateError, "Invalid JSON number"):
                gate.parse_json(("{\"value\":" + token + "}").encode())
        self.assertEqual(gate.parse_json(b'{"value":1.25e2}'), {"value": 125.0})

    def test_duplicate_json_keys_and_unknown_fields_refused(self):
        self.manifest.write_text('{"schema":1,"schema":1}', encoding="utf-8")
        with self.assertRaisesRegex(gate.GateError, "Duplicate JSON"):
            self.evaluate()
        document = copy.deepcopy(self.document)
        document["stable_override"] = True
        with self.assertRaises(gate.GateError):
            self.evaluate(document)

    def test_source_inventory_requires_both_packaged_roots(self):
        for root in ("repository/", "exoui/"):
            sources = {name: data for name, data in SYNTHETIC_SOURCES.items()
                       if name.startswith(root)}
            dependency = {name[len("exoui/"):]: {"bytes": len(data),
                          "sha256": hashlib.sha256(data).hexdigest()}
                          for name, data in sources.items() if name.startswith("exoui/")}
            tree = hashlib.sha256(json.dumps(dependency, sort_keys=True,
                                  separators=(",", ":")).encode()).hexdigest()
            self.lock.write_text(json.dumps({"commit": "a" * 40,
                                "source_tree_sha256": tree}), encoding="utf-8")
            manifest, _ = manifest_fixture(self.root / ("only-" + root[:-1]),
                                           self.application, self.lock, sources)
            for mode in ("candidate", "stable"):
                with self.subTest(root=root, mode=mode):
                    with self.assertRaisesRegex(gate.GateError, "both repository and ExoUI"):
                        gate.evaluate(manifest, manifest.parent, self.application, self.lock,
                                      version="0.6.0", mode=mode, packaged_sources=sources)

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

    def test_json_decisions_are_bound_to_the_same_read_bytes(self):
        original = self.manifest.read_bytes()
        parse = gate.parse_json
        def mutate_manifest_after_snapshot(content):
            if content == original:
                self.manifest.write_bytes(b"changed on disk after snapshot")
            return parse(content)
        with patch.object(gate, "parse_json", side_effect=mutate_manifest_after_snapshot):
            result = self.evaluate(mode="stable")
        self.assertEqual(result["manifest_sha256"], hashlib.sha256(original).hexdigest())
        self.manifest.write_bytes(original)
        receipt = self.manifest.parent / "build_receipt.json"
        read_json_bytes = gate.json_bytes
        def mutate_receipt_before_parse_snapshot(path):
            if path == receipt:
                path.write_bytes(b"different receipt after evidence hash")
            return read_json_bytes(path)
        with patch.object(gate, "json_bytes", side_effect=mutate_receipt_before_parse_snapshot), self.assertRaisesRegex(gate.GateError, "changed after evidence"):
            self.evaluate(mode="stable")


if __name__ == "__main__":
    unittest.main()
