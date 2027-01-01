#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")
INLINE_CODE = re.compile(r"(?<!\x60)(\x60+)(?!\x60)(.*?)\1(?!\x60)", re.VERBOSE | re.DOTALL)


def without_code(text: str) -> str:
    """Remove fenced and inline code while preserving line boundaries."""
    output: list[str] = []
    fence_char: str | None = None
    fence_size = 0

    for line in text.splitlines(keepends=True):
        if fence_char is not None:
            closing = re.match(
                r"^ {0,3}(" + re.escape(fence_char) + r"{" + str(fence_size) + r",})[ \t]*\r?\n?$",
                line,
            )
            if closing:
                fence_char = None
                fence_size = 0
            output.append("\n" if line.endswith(("\n", "\r")) else "")
            continue

        opening = re.match(r"^ {0,3}(\x60{3,}|~{3,})(?:[^\r\n]*)?(?:\r?\n)?$", line)
        if opening:
            marker = opening.group(1)
            fence_char = marker[0]
            fence_size = len(marker)
            output.append("\n" if line.endswith(("\n", "\r")) else "")
            continue

        output.append(line)

    fenced_text = "".join(output)
    return INLINE_CODE.sub(
        lambda match: "\\n" * match.group(0).count("\\n"),
        fenced_text,
    )


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        text = without_code(source.read_text(encoding="utf-8"))
        for match in LINK.finditer(text):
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
