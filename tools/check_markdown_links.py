#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")
FENCE_OPEN = re.compile(r"^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n)?$")
FENCE_CLOSE = re.compile(r"^ {0,3}(`{3,}|~{3,})[ \t]*(?:\n)?$")


def mask_fenced_code(text: str) -> str:
    """Replace fenced code content with spaces while preserving line positions."""
    output: list[str] = []
    fence_char: str | None = None
    fence_size = 0
    for line in text.splitlines(keepends=True):
        if fence_char is None:
            opening = FENCE_OPEN.match(line)
            if opening:
                marker = opening.group(1)
                info = line[opening.end(1):].rstrip("\\r\\n")
                if marker[0] == "`" and "`" in info:
                    output.append(line)
                    continue
                fence_char, fence_size = marker[0], len(marker)
                output.append("".join("\n" if char == "\n" else " " for char in line))
            else:
                output.append(line)
            continue
        closing = FENCE_CLOSE.match(line)
        if closing and closing.group(1)[0] == fence_char and len(closing.group(1)) >= fence_size:
            output.append("".join("\n" if char == "\n" else " " for char in line))
            fence_char, fence_size = None, 0
        else:
            output.append("".join("\n" if char == "\n" else " " for char in line))
    return "".join(output)


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        text = source.read_text(encoding="utf-8")
        visible = mask_fenced_code(text)
        for match in LINK.finditer(visible):
            target = match.group(1) or match.group(2)
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not parsed.path:
                continue
            path = (source.parent / unquote(parsed.path)).resolve()
            try:
                path.relative_to(root)
            except ValueError:
                errors.append(f"{source.relative_to(root)}: link escapes repository: {target}")
                continue
            if not path.exists():
                errors.append(f"{source.relative_to(root)}: missing local target: {target}")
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
