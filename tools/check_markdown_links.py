#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")

def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        source_label = source.relative_to(root)
        resolved_source = source.resolve()
        try:
            resolved_source.relative_to(root)
        except ValueError:
            errors.append(f"{source_label}: Markdown source escapes repository")
            continue
        if not resolved_source.is_file():
            continue
        try:
            text = resolved_source.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            errors.append(f"{source_label}: cannot read Markdown source: {exc}")
            continue
        for match in LINK.finditer(text):
            target = match.group(1) or match.group(2)
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not parsed.path:
                continue
            path = (resolved_source.parent / unquote(parsed.path)).resolve()
            try:
                path.relative_to(root)
            except ValueError:
                errors.append(f"{source_label}: link escapes repository: {target}")
                continue
            if not path.exists():
                errors.append(f"{source_label}: missing local target: {target}")
    return errors

def main() -> int:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
    errors = local_link_errors(root)
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Local Markdown links OK: {root}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
