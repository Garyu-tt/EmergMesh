#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Check release evidence completeness/integrity; this is not identity attestation."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import stat
from urllib.parse import urlsplit

STATES = ("PASS", "NOT_RUN", "BLOCKED", "FAIL")
CHECKS = {
    "Functional": ("backend_contract", "cardinality_0_1_n", "lifecycle", "installation_recovery"),
    "Visual": ("real_application", "themes_sizes_dpi", "layout_flicker_fullscreen"),
    "Interaction": ("focus_not_activation", "interruptible_motion", "rapid_mixed_input", "modal_back_reconnect"),
    "Performance": ("footprint", "bounded_queues", "active_frames", "idle_cpu_ram", "idle_redraw"),
    "Security": ("authorization_scopes", "expiry_revocation", "consent_policy", "observer_single_controller", "handoff_emergency_stop", "audit_secret_protection"),
}
KINDS = {"build_receipt", "source_inventory", "test_report", "screenshot", "recording", "performance_report", "security_report", "review", "owner_acceptance"}
MAX_MANIFEST = 1024 * 1024
MAX_JSON_DEPTH = 64
MAX_INTEGER_DIGITS = 128
MAX_FILE = 64 * 1024 * 1024
MAX_TOTAL = 512 * 1024 * 1024


class GateError(ValueError):
    pass


class StableBlocked(GateError):
    def __init__(self, result: dict):
        self.result = result
        super().__init__(f"Stable packaging blocked: UX gate is {result['status']}; source binding, all categories, issue resolutions, independent review and recorded owner baseline policy must PASS")


def need(condition: bool, message: str) -> None:
    if not condition:
        raise GateError(message)


def exact(value, fields, label: str) -> None:
    need(type(value) is dict and set(value) == set(fields), f"{label}: expected exactly {', '.join(fields)}")


def text(value, label: str, limit: int = 2048) -> str:
    need(type(value) is str and 0 < len(value) <= limit and value.strip() == value and "\0" not in value,
         f"{label}: expected nonempty bounded text")
    return value


def require_issue_url(value) -> None:
    url = text(value, "Issue URL", 512)
    message = "Issue URL must be an absolute HTTPS URL without credentials"
    need(url.startswith("https://") and not any(c.isspace() or ord(c) < 32 or ord(c) == 127 or c == "\\" for c in url),
         message)
    try:
        parsed = urlsplit(url)
        port = parsed.port  # Raises for malformed/out-of-range ports.
        need(parsed.scheme == "https" and bool(parsed.hostname) and
             parsed.username is None and parsed.password is None and
             (port is None or port > 0), message)
    except ValueError as error:
        raise GateError(message) from error


def digest(value, length: int, label: str) -> str:
    need(type(value) is str and re.fullmatch(r"[0-9a-f]{" + str(length) + "}", value) is not None,
         f"{label}: expected complete lowercase SHA")
    return value


def sha(path: Path, expected_bytes: int | None = None, *, expected_metadata=None) -> str:
    with path.open("rb") as stream:
        if expected_bytes is None:
            return hashlib.file_digest(stream, "sha256").hexdigest()
        opened = file_signature(os.fstat(stream.fileno())) if expected_metadata is not None else None
        if expected_metadata is not None:
            need(opened == file_signature(expected_metadata),
                 f"{path} changed after evidence verification (open file identity)")
        # The stat check is not a read budget: a file can grow after stat.
        # Read at most the declared bytes plus one EOF probe, in chunks.
        digest = hashlib.sha256()
        remaining = expected_bytes
        while remaining:
            block = stream.read(min(remaining, 256 * 1024))
            need(bool(block), f"Evidence hash/size mismatch: {path}")
            digest.update(block)
            remaining -= len(block)
        need(not stream.read(1), f"Evidence hash/size mismatch: {path}")
        if expected_metadata is not None:
            need(opened == file_signature(expected_metadata) == file_signature(os.fstat(stream.fileno())),
                 f"{path} changed after evidence verification (open file identity)")
        return digest.hexdigest()


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, f"Duplicate JSON key: {key}")
        result[key] = value
    return result


def json_bytes(path: Path, *, expected_metadata=None) -> bytes:
    message = f"JSON input must be a regular non-symlink file: {path}"
    changed = f"JSON input changed during snapshot: {path}"
    try:
        initial = path.lstat()
    except OSError as error:
        raise GateError(message) from error
    need(stat.S_ISREG(initial.st_mode), message)
    if expected_metadata is not None:
        need(file_signature(initial) == file_signature(expected_metadata), changed)
    need(initial.st_size <= MAX_MANIFEST, f"JSON input exceeds {MAX_MANIFEST} bytes")
    try:
        with path.open("rb") as stream:
            need(file_signature(os.fstat(stream.fileno())) == file_signature(initial), changed)
            content = stream.read(initial.st_size + 1)
            need(file_signature(os.fstat(stream.fileno())) == file_signature(initial), changed)
        need(file_signature(path.lstat()) == file_signature(initial), changed)
    except OSError as error:
        raise GateError(changed) from error
    need(len(content) == initial.st_size, changed)
    need(len(content) <= MAX_MANIFEST, f"JSON input exceeds {MAX_MANIFEST} bytes")
    return content


def finite_float(value: str) -> float:
    number = float(value)
    need(math.isfinite(number), "Invalid JSON number: non-finite exponent")
    return number


def bounded_int(value: str) -> int:
    need(len(value.lstrip("-")) <= MAX_INTEGER_DIGITS, "Invalid JSON integer: too many digits")
    return int(value)


def require_unicode_scalars(value) -> None:
    # Escaped lone UTF-16 surrogates are accepted by Python's JSON decoder,
    # but cannot be represented as UTF-8 or interoperable evidence paths.
    pending = [(value, 0)]
    while pending:
        item, depth = pending.pop()
        if isinstance(item, (dict, list)):
            need(depth < MAX_JSON_DEPTH, "Invalid JSON: nesting limit exceeded")
        if isinstance(item, str):
            item.encode("utf-8", errors="strict")
        elif isinstance(item, dict):
            pending.extend((key, depth + 1) for key in item)
            pending.extend((child, depth + 1) for child in item.values())
        elif isinstance(item, list):
            pending.extend((child, depth + 1) for child in item)


def parse_json(content: bytes):
    try:
        result = json.loads(content.decode("utf-8-sig"), object_pairs_hook=unique_object,
                          parse_float=finite_float, parse_int=bounded_int,
                          parse_constant=lambda value: (_ for _ in ()).throw(GateError(f"Invalid JSON number: {value}")))
        require_unicode_scalars(result)
        return result
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise GateError(f"Invalid JSON: {error}") from error


def read_json(path: Path):
    return parse_json(json_bytes(path))


def lock_identity(path: Path, *, expected_metadata=None) -> dict:
    return lock_bytes_identity(json_bytes(path, expected_metadata=expected_metadata))


def lock_bytes_identity(content: bytes) -> dict:
    lock = parse_json(content)
    need(type(lock) is dict, "ExoUI lock must be an object")
    return {"commit": digest(lock.get("commit"), 40, "ExoUI commit"),
            "source_tree_sha256": digest(lock.get("source_tree_sha256"), 64, "ExoUI content"),
            "lock_sha256": hashlib.sha256(json.dumps(lock, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")).hexdigest()}


def state(value, label: str) -> str:
    need(value in STATES if type(value) is str else False, f"{label}: expected PASS, FAIL, NOT_RUN or BLOCKED")
    return value


def combined(values) -> str:
    return max(values, key=STATES.index)


def relative_path(value: str) -> PurePosixPath:
    text(value, "Evidence path", 512)
    relative = PurePosixPath(value)
    need(not relative.is_absolute() and relative.as_posix() == value and
         ".." not in relative.parts and "\\" not in value and ":" not in value and
         not any(c in value for c in "\r\n"), "Evidence path must be a normalized relative POSIX file path")
    return relative


def evidence_path(root: Path, value: str) -> Path:
    relative = relative_path(value)
    current = root
    for part in relative.parts:
        current = current / part
        need(not current.is_symlink(), f"Evidence symlink refused: {value}")
    need(current.is_file() and current.resolve().is_relative_to(root), f"Evidence missing or outside EvidenceRoot: {value}")
    return current


def checkpoint(value, label: str, evidence: dict, required_kind: str | None = None) -> str:
    exact(value, ("status", "reason", "evidence"), label)
    status = state(value["status"], label)
    text(value["reason"], label + " reason")
    refs = value["evidence"]
    need(type(refs) is list and len(refs) <= 64 and all(type(x) is str for x in refs), f"{label}: invalid evidence references")
    need(len(refs) == len(set(refs)) and all(x in evidence for x in refs), f"{label}: duplicate or unknown evidence reference")
    if status == "PASS":
        need(bool(refs), f"{label}: PASS requires evidence")
        if required_kind:
            need(any(evidence[x]["kind"] == required_kind for x in refs), f"{label}: PASS requires {required_kind}")
    return status


def file_signature(metadata):
    return (metadata.st_dev, metadata.st_ino, metadata.st_mode,
            metadata.st_size, metadata.st_mtime_ns, metadata.st_ctime_ns)


def application_identity(application: Path, *, expected_metadata=None) -> tuple[str, int]:
    try:
        initial = application.lstat()
    except OSError as error:
        raise GateError("Application must be a nonempty regular non-symlink file") from error
    if expected_metadata is not None:
        need(file_signature(initial) == file_signature(expected_metadata), "Application changed during hashing")
    size = initial.st_size
    need(stat.S_ISREG(initial.st_mode) and size > 0,
         "Application must be a nonempty regular non-symlink file")
    try:
        checksum = sha(application, size, expected_metadata=initial)
        final = application.lstat()
    except (GateError, OSError) as error:
        raise GateError("Application changed during hashing") from error
    need(file_signature(final) == file_signature(initial), "Application changed during hashing")
    return checksum, size


def verify_candidate_inputs(inputs) -> None:
    for path, initial in inputs:
        try:
            final = path.lstat()
        except OSError as error:
            raise GateError(f"Candidate input changed: {path}") from error
        need(file_signature(final) == file_signature(initial), f"Candidate input changed: {path}")


def unreviewed(application: Path, exoui_lock: Path, mode: str = "candidate") -> dict:
    need(mode == "candidate", "Stable packaging requires --quality-gate and --evidence-root")
    try:
        application_metadata = application.lstat()
        lock_metadata = exoui_lock.lstat()
    except OSError as error:
        raise GateError("Candidate input unavailable") from error
    checksum, _ = application_identity(application, expected_metadata=application_metadata)
    dependency = lock_identity(exoui_lock, expected_metadata=lock_metadata)
    verify_candidate_inputs(((application, application_metadata), (exoui_lock, lock_metadata)))
    return {"schema": 1, "release_mode": "candidate", "status": "NOT_RUN", "stable_eligible": False,
            "application_sha256": checksum, "exoui": dependency,
            "categories": {name: "NOT_RUN" for name in CHECKS}, "known_issues": None,
            "review": "NOT_RUN", "owner_ux_acceptance": "NOT_RUN", "evidence_verified": False,
            "source_binding": {"status": "NOT_RUN", "reason": "No build inventory was supplied"},
            "note": "Candidate artifacts only. No UX gate supplied; defects and release acceptance have not been assessed."}


def evaluate(manifest_path: Path, evidence_root: Path, application: Path, exoui_lock: Path,
             *, version: str, mode: str = "candidate", packaged_sources: dict[str, bytes] | None = None) -> dict:
    need(mode in ("candidate", "stable"), "Release mode must be candidate or stable")
    try:
        manifest_metadata = manifest_path.lstat()
    except OSError as error:
        raise GateError(f"JSON input must be a regular non-symlink file: {manifest_path}") from error
    manifest_bytes = json_bytes(manifest_path, expected_metadata=manifest_metadata)
    document = parse_json(manifest_bytes)
    exact(document, ("schema", "candidate_id", "version", "candidate", "authors", "evidence", "build_evidence", "source_evidence", "categories", "known_issues", "review", "owner_ux_acceptance"), "UX gate")
    need(type(document["schema"]) is int and document["schema"] == 1, "Unsupported UX gate schema")
    text(document["candidate_id"], "Candidate ID", 128)
    need(document["version"] == version, "Gate version differs from the package version")
    candidate = document["candidate"]
    exact(candidate, ("application_revision", "application_sha256", "exoui"), "Candidate")
    digest(candidate["application_revision"], 40, "Application revision")
    digest(candidate["application_sha256"], 64, "Application binary")
    try:
        application_metadata = application.lstat()
        lock_metadata = exoui_lock.lstat()
    except OSError as error:
        raise GateError("Candidate input unavailable") from error
    application_sha, application_size = application_identity(application, expected_metadata=application_metadata)
    need(candidate["application_sha256"] == application_sha, "Gate application SHA differs from the exact packaged EXE")
    exact(candidate["exoui"], ("commit", "source_tree_sha256", "lock_sha256"), "Candidate ExoUI")
    need(candidate["exoui"] == lock_identity(exoui_lock, expected_metadata=lock_metadata), "Gate ExoUI pin/lock differs from the packaged dependency")
    authors = document["authors"]
    need(type(authors) is list and 0 < len(authors) <= 32 and all(type(x) is str for x in authors), "Invalid author identities")
    need(len(authors) == len(set(authors)), "Duplicate author identity")
    for author in authors:
        text(author, "Author identity", 128)
    try:
        root = evidence_root.resolve(strict=True)
        root_metadata = root.stat()
    except (OSError, RuntimeError) as error:
        raise GateError("EvidenceRoot must be an existing directory") from error
    need(stat.S_ISDIR(root_metadata.st_mode), "EvidenceRoot must be an existing directory")
    entries = document["evidence"]
    need(type(entries) is list and 0 < len(entries) <= 256, "Expected 1..256 evidence records")
    evidence, files, verified_metadata, seen_paths = {}, {}, {}, set()
    total = 0
    seen_resolved, seen_files = set(), set()
    for entry in entries:
        exact(entry, ("id", "path", "sha256", "bytes", "kind"), "Evidence")
        identity = text(entry["id"], "Evidence ID", 128)
        need(identity not in evidence, "Duplicate evidence ID")
        text(entry["path"], "Evidence path", 512)
        need(entry["path"] not in seen_paths, "Duplicate evidence path")
        seen_paths.add(entry["path"])
        digest(entry["sha256"], 64, "Evidence digest")
        need(type(entry["bytes"]) is int and 0 < entry["bytes"] <= MAX_FILE, "Evidence size must be 1..64 MiB")
        need(type(entry["kind"]) is str and entry["kind"] in KINDS, "Unknown evidence kind")
        total += entry["bytes"]
        need(total <= MAX_TOTAL, "Evidence exceeds 512 MiB total")
        path = evidence_path(root, entry["path"])
        metadata = path.lstat()
        need(stat.S_ISREG(metadata.st_mode), f"Evidence must be regular: {identity}")
        resolved = path.resolve()
        file_id = (metadata.st_dev, metadata.st_ino)
        # A zero inode may mean the filesystem does not expose a file ID.
        # Resolved path equality still catches aliases on that platform.
        need(resolved not in seen_resolved and
             (not metadata.st_ino or file_id not in seen_files),
             f"Duplicate evidence file: {identity}")
        seen_resolved.add(resolved)
        if metadata.st_ino:
            seen_files.add(file_id)
        need(metadata.st_size == entry["bytes"] and sha(path, entry["bytes"], expected_metadata=metadata) == entry["sha256"], f"Evidence hash/size mismatch: {identity}")
        # Hash equality alone cannot establish that the file used for the
        # alias check is still the same file after reading.
        try:
            final_path = evidence_path(root, entry["path"])
            final = final_path.lstat()
            final_resolved = final_path.resolve()
        except (GateError, OSError) as error:
            raise GateError(f"{identity} changed after evidence verification") from error
        need(final_resolved == resolved and file_signature(final) == file_signature(metadata),
             f"{identity} changed after evidence verification")
        evidence[identity], files[identity] = entry, path
        verified_metadata[identity] = metadata
    def verified_json(field: str, kind: str):
        identity = document[field]
        need(type(identity) is str and identity in evidence and evidence[identity]["kind"] == kind,
             f"{field} must reference a verified {kind}")
        try:
            path = evidence_path(root, evidence[identity]["path"])
            content = json_bytes(path, expected_metadata=verified_metadata[identity])
            need(evidence_path(root, evidence[identity]["path"]) == files[identity],
                 f"{kind} path changed")
        except (GateError, OSError) as error:
            raise GateError(f"{kind} changed after evidence verification") from error
        need(len(content) == evidence[identity]["bytes"] and
             hashlib.sha256(content).hexdigest() == evidence[identity]["sha256"],
             f"{kind} changed after evidence verification")
        return parse_json(content)
    build = verified_json("build_evidence", "build_receipt")
    need(type(build) is dict and build.get("completed") is True, "Build receipt must confirm completion")
    source, binaries = build.get("source"), build.get("binaries")
    need(type(source) is dict and type(binaries) is dict, "Build receipt lacks source/binary binding")
    need(source.get("application_commit") == candidate["application_revision"] and
         source.get("exoui_commit") == candidate["exoui"]["commit"] and
         source.get("exoui_source_tree_sha256") == candidate["exoui"]["source_tree_sha256"], "Build receipt revision/dependency binding differs")
    binary = binaries.get("EmergMeshCompanion.exe")
    need(type(binary) is dict and binary.get("sha256") == candidate["application_sha256"] and
         type(binary.get("bytes")) is int and binary["bytes"] == application_size, "Build receipt EXE hash/size differs")
    inventory = verified_json("source_evidence", "source_inventory")
    need(type(inventory) is dict and type(inventory.get("schema")) is int and inventory["schema"] == 2,
         "Source inventory must use build-stage schema 2")
    for key, expected in (("application_commit", candidate["application_revision"]),
                          ("exoui_commit", candidate["exoui"]["commit"]),
                          ("exoui_source_tree_sha256", candidate["exoui"]["source_tree_sha256"])):
        need(inventory.get(key) == expected, "Source inventory revision/dependency binding differs")
    records = inventory.get("files")
    need(type(records) is dict and 0 < len(records) <= 8192, "Source inventory requires 1..8192 file records")
    source_total = 0
    for name, record in records.items():
        path = relative_path(name)
        need(len(path.parts) >= 2 and path.parts[0] in ("repository", "exoui", "r05-upstream"), "Unknown source inventory root")
        exact(record, ("bytes", "sha256"), "Source inventory file")
        need(type(record["bytes"]) is int and 0 <= record["bytes"] <= MAX_FILE, "Invalid source inventory file size")
        digest(record["sha256"], 64, "Source inventory file hash")
        source_total += record["bytes"]
    need(source_total <= MAX_TOTAL, "Source inventory exceeds 512 MiB")
    records_digest = lambda value: hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
    inventory_sha = records_digest(records)
    need(inventory.get("source_tree_sha256") == inventory_sha and source.get("source_tree_sha256") == inventory_sha,
         "Source inventory digest differs from the build receipt")
    dependency_records = {name[len("exoui/"):]: record for name, record in records.items() if name.startswith("exoui/")}
    need(records_digest(dependency_records) == candidate["exoui"]["source_tree_sha256"], "Source inventory ExoUI content differs from lock")
    expected_sources = {name: record for name, record in records.items() if name.startswith(("repository/", "exoui/"))}
    source_binding = {"status": "NOT_RUN", "source_tree_sha256": inventory_sha,
                      "reason": "Packaged source bytes were not supplied; final stable validation must run through package.py"}
    if packaged_sources is not None:
        actual = {name: {"bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
                  for name, content in packaged_sources.items()}
        need(actual == expected_sources, "Packaged source differs from the build inventory; rebuild before release")
        source_binding.update(status="PASS", reason="Exact frozen repository and ExoUI bytes match the build inventory",
                              files=len(actual))
    exact(document["categories"], CHECKS, "Categories")
    categories = {}
    for name, required in CHECKS.items():
        category = document["categories"][name]
        exact(category, ("status", "checks"), name)
        exact(category["checks"], required, name + " checks")
        statuses = []
        for check in required:
            kind = "test_report" if name in ("Functional", "Interaction") else "security_report" if name == "Security" else "performance_report" if name == "Performance" else "screenshot"
            statuses.append(checkpoint(category["checks"][check], name + "/" + check, evidence, kind))
        categories[name] = combined(statuses)
        need(state(category["status"], name) == categories[name], f"{name}: aggregate status contradicts required checks")
        if name == "Visual" and categories[name] == "PASS":
            refs = {ref for check in category["checks"].values() for ref in check["evidence"]}
            need(any(evidence[ref]["kind"] == "recording" for ref in refs), "Visual PASS requires actual interaction recording evidence")
    issues = document["known_issues"]
    need(type(issues) is list and len(issues) <= 128, "Invalid known issue ledger")
    issue_ids, issue_states = set(), []
    for issue in issues:
        exact(issue, ("id", "url", "assessment"), "Known issue")
        identity = text(issue["id"], "Issue ID", 128)
        need(identity not in issue_ids, "Duplicate known issue ID")
        issue_ids.add(identity)
        require_issue_url(issue["url"])
        issue_states.append(checkpoint(issue["assessment"], "Issue " + identity, evidence))
    review = document["review"]
    exact(review, ("reviewer", "assessment"), "Independent review")
    review_status = checkpoint(review["assessment"], "Independent review", evidence, "review")
    if review_status == "PASS":
        need(text(review["reviewer"], "Reviewer identity", 128).casefold() not in {a.casefold() for a in authors}, "Reviewer must be distinct from declared authors")
    else:
        need(review["reviewer"] is None or type(review["reviewer"]) is str, "Invalid reviewer")
    acceptance = document["owner_ux_acceptance"]
    exact(acceptance, ("actor", "assessment"), "Owner UX acceptance")
    acceptance_status = checkpoint(acceptance["assessment"], "Owner UX acceptance", evidence, "owner_acceptance")
    if acceptance_status == "PASS":
        text(acceptance["actor"], "Owner identity", 128)
    else:
        need(acceptance["actor"] is None or type(acceptance["actor"]) is str, "Invalid owner identity")
    # Earlier evidence may change while later files or claims are checked.
    # Refuse detectable changes before returning a decision for either mode.
    for identity, entry in evidence.items():
        try:
            path = evidence_path(root, entry["path"])
            final = path.lstat()
        except (GateError, OSError) as error:
            raise GateError(f"{identity} changed after evidence verification") from error
        need(path == files[identity] and file_signature(final) == file_signature(verified_metadata[identity]),
             f"{identity} changed after evidence verification")
    # Re-resolve the caller's path: the canonical root may still exist even
    # if a symlink (or an ancestor symlink) now points to another directory.
    try:
        final_root = evidence_root.resolve(strict=True)
        final_root_metadata = final_root.stat()
    except (OSError, RuntimeError) as error:
        raise GateError("EvidenceRoot changed during verification") from error
    need(final_root == root and
         (final_root_metadata.st_dev, final_root_metadata.st_ino, final_root_metadata.st_mode) ==
         (root_metadata.st_dev, root_metadata.st_ino, root_metadata.st_mode),
         "EvidenceRoot changed during verification")
    # Bind all three inputs through the evidence checks.
    verify_candidate_inputs(((manifest_path, manifest_metadata),
                             (application, application_metadata), (exoui_lock, lock_metadata)))
    status = combined([*categories.values(), *issue_states, review_status, acceptance_status, source_binding["status"]])
    result = {"schema": 1, "release_mode": mode, "candidate_id": document["candidate_id"],
              "status": status, "stable_eligible": status == "PASS", "categories": categories,
              "known_issues": [{"id": i["id"], "status": i["assessment"]["status"]} for i in issues],
              "review": review_status, "owner_ux_acceptance": acceptance_status,
              "manifest_sha256": hashlib.sha256(manifest_bytes).hexdigest(), "evidence_verified": True,
              "application_sha256": candidate["application_sha256"], "exoui": candidate["exoui"],
              "source_binding": source_binding,
              "assessment": document,
              "note": "Checks byte integrity, declared coverage and bindings. It cannot authenticate reviewer identities or prove that supplied review/test claims are truthful; no cryptographic attestation is made."}
    if mode == "stable" and not result["stable_eligible"]:
        raise StableBlocked(result)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--evidence-root", type=Path, required=True)
    parser.add_argument("--application", type=Path, required=True)
    parser.add_argument("--exoui-lock", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--release-mode", choices=("candidate", "stable"), default="candidate")
    args = parser.parse_args()
    try:
        result = evaluate(args.manifest, args.evidence_root, args.application, args.exoui_lock,
                          version=args.version, mode=args.release_mode)
    except StableBlocked as error:
        print(json.dumps({"validation": "BLOCKED", "error": str(error), "assessment": error.result}, indent=2))
        return 1
    except (OSError, ValueError, RecursionError) as error:
        print(json.dumps({"validation": "FAIL", "error": str(error)}))
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
