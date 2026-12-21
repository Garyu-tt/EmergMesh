#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Regenerate the imported Exoboot headers using their unchanged pinned tools.

Default/--check is read-only. --output DIRECTORY writes only the three generated
outputs to an explicit destination. No network, compiler or third-party module
is needed. Invoke Python with -X utf8 on platforms using a different locale.
"""
from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import locale
from pathlib import Path
import sys
import tempfile

sys.dont_write_bytecode = True
SOURCE = Path(__file__).resolve().parent
VENDOR = SOURCE.parent
NATIVE = SOURCE.parents[2]
OUTPUTS = ("vectors.h", "vectors.manifest.json", "tokens.h")


def load_tool(name: str, relative: str):
    specification = importlib.util.spec_from_file_location(name, SOURCE / relative)
    if specification is None or specification.loader is None:
        raise ValueError(f"Cannot load pinned generator: {relative}")
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


def provenance_errors(manifest: dict) -> list[str]:
    errors = []
    for entry in manifest["files"]:
        path = NATIVE / entry["path"]
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != entry["sha256"]:
            errors.append(entry["path"])
    return errors


def generated_bytes() -> dict[str, bytes]:
    vectors = load_tool("emergmesh_pinned_vectors", "tools/design/compile_vectors.py")
    design = load_tool("emergmesh_pinned_design", "tools/design/generate_design.py")
    # outputs() computes the upstream token header and its other presentation
    # outputs in memory; no Exoboot web/firmware output is published by this tool.
    tokens = design.outputs()[design.DESIGN / "generated/tokens.h"].encode("utf-8")
    with tempfile.TemporaryDirectory(prefix="emergmesh-vector-regeneration-") as temporary:
        directory = Path(temporary)
        with redirect_stdout(io.StringIO()):
            vectors.generate(SOURCE / "design/exoboot-vector-r01", directory, False)
        return {"vectors.h": (directory / "vectors.h").read_bytes(),
                "vectors.manifest.json": (directory / "vectors.manifest.json").read_bytes(),
                "tokens.h": tokens}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Verify pinned sources and byte-identical imported headers (default).")
    mode.add_argument("--output", type=Path, help="Regenerate to this directory; permits intentional source edits.")
    args = parser.parse_args()
    if locale.getpreferredencoding(False).lower().replace("-", "") != "utf8":
        raise ValueError("Run Python with -X utf8 so unchanged upstream text readers use UTF-8.")
    manifest = json.loads((VENDOR / "SOURCE_MANIFEST.json").read_text(encoding="utf-8"))
    changed = provenance_errors(manifest)
    if args.output is None and changed:
        raise ValueError("Pinned source digest differs: " + ", ".join(changed))
    outputs = generated_bytes()
    if args.output is None:
        differing = [name for name in OUTPUTS if (VENDOR / "generated" / name).read_bytes() != outputs[name]]
        if differing:
            raise ValueError("Generated output differs: " + ", ".join(differing))
    else:
        destination = args.output.resolve()
        destination.mkdir(parents=True, exist_ok=True)
        for name in OUTPUTS:
            (destination / name).write_bytes(outputs[name])
    print(json.dumps({
        "mode": "generate" if args.output is not None else "check",
        "upstream_commit": manifest["preferred_source"]["commit"],
        "upstream_files": manifest["preferred_source"]["upstream_files"],
        "vector_inputs": manifest["preferred_source"]["svg_count"],
        "modified_source_files": changed,
        "python": sys.version.split()[0],
        "sha256": {name: hashlib.sha256(outputs[name]).hexdigest() for name in OUTPUTS},
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError) as error:
        print("Exoboot header regeneration failed: " + str(error), file=sys.stderr)
        raise SystemExit(1)
