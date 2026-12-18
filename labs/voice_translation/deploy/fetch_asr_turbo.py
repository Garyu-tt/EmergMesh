"""Fetch one pinned optional Whisper Turbo candidate; never switch a service.

Faster-Whisper 1.1.1 names the mobiuslabsgmbh alias. Hugging Face resolves that
alias to dropbox-dash at the recorded revision. All downloads use that resolved
canonical repository and verified sizes/hashes, not an arbitrary mirror.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import ssl
import urllib.request

from . import fetch_runtime_models as common

REPO = "dropbox-dash/faster-whisper-large-v3-turbo"
REVISION = "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf"
DESTINATION = "asr/faster-whisper-large-v3-turbo"
FILES = {"README.md", "config.json", "model.bin", "preprocessor_config.json",
         "tokenizer.json", "vocabulary.json"}
LOCK = Path(__file__).with_name("asr-turbo-lock.json")


def load_lock(path):
    raw = Path(path).read_bytes()
    if len(raw) > 16000:
        raise ValueError("oversized optional ASR lock")
    lock = json.loads(raw)
    if (lock.get("schema") != "emergmesh.voice.asr-turbo-lock.v1"
            or lock.get("target_root") != str(common.ROOT)
            or lock.get("repo") != REPO or lock.get("revision") != REVISION
            or lock.get("license") != "MIT" or lock.get("destination") != DESTINATION
            or len(lock.get("files", ())) != len(FILES)
            or {item.get("path") for item in lock["files"]} != FILES):
        raise ValueError("unapproved ASR candidate or source selection")
    for item in lock["files"]:
        expected = "https://huggingface.co/" + REPO + "/resolve/" + REVISION + "/" + item["path"]
        if (item.get("url") != expected or type(item.get("size")) is not int
                or not 1 <= item["size"] <= 2_000_000_000
                or not re.fullmatch(r"[a-f0-9]{64}", item.get("sha256", ""))):
            raise ValueError("invalid locked ASR asset")
        item["destination"] = DESTINATION + "/" + item["path"]
        common.safe_path(common.ROOT, item["destination"])
    return lock, hashlib.sha256(raw).hexdigest()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "fetch"), nargs="?", default="plan")
    parser.add_argument("--lock", type=Path, default=LOCK)
    parser.add_argument("--timeout", type=int, default=600)
    args = parser.parse_args(argv)
    if not 30 <= args.timeout <= 1800:
        parser.error("timeout must be 30..1800 seconds")
    lock, fingerprint = load_lock(args.lock)
    common.emit("asr_candidate_plan", repository=REPO, revision=REVISION,
                lock_sha256=fingerprint, bytes=sum(item["size"] for item in lock["files"]),
                service_changed=False, actual_compatibility_tested=False)
    if args.action == "plan":
        return 0
    with common.installation(common.ROOT):
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}), common.PublicModelRedirect(),
                                             urllib.request.HTTPSHandler(context=ssl.create_default_context()))
        deadline = common.Deadline(args.timeout)
        for item in lock["files"]:
            status = common.download(common.ROOT, item, client, deadline)
            common.emit("asr_asset", file=item["path"], status=status)
        common.atomic_json(common.safe_path(common.ROOT, DESTINATION + "/emergmesh-source.json"),
                           {"lock_sha256": fingerprint, "source": lock,
                            "verified_at_utc": common.utc(), "actual_compatibility_tested": False})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
