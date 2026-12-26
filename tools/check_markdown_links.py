#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    sources: list[Path] = []
    for current, directories, files in os.walk(root, topdown=True, followlinks=False):
        current_path = Path(current)
        kept_directories = []
        for name in sorted(directories):
            directory = current_path / name
            if name == ".git":
                continue
            if directory.is_symlink():
                errors.append(f"{directory.relative_to(root)}: symlinked directory is not scanned")
                continue
            kept_directories.append(name)
        directories[:] = kept_directories
        for name in sorted(files):
            source = current_path / name
            if source.suffix.lower() == ".md":
                sources.append(source)
    for source in sorted(sources):
        relative_source = source.relative_to(root)
        if source.is_symlink():
            errors.append(f"{relative_source}: symlinked Markdown source is not scanned")
            continue
        text = source.read_text(encoding="utf-8")
        for match in LINK.finditer(text):
            target = match.group(1) or match.group(2)
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not parsed.path:
                continue
            path = (source.parent / unquote(parsed.path)).resolve()
            try:
                path.relative_to(root)
            except ValueError:
                errors.append(f"{relative_source}: link escapes repository: {target}")
                continue
            if not path.exists():
                errors.append(f"{relative_source}: missing local target: {target}")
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
