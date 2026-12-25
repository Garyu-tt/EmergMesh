#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\\[[^\\]]*\\]\\((?:<([^>]+)>|((?:\\\\.|[^\\s()]|\\([^()]*\\))+))(?:\\s+[^)]*)?\\)")


def without_fenced_code(text: str) -> str:
    """Mask fenced code blocks so examples are not treated as live links."""
    output = []
    fence_char = None
    fence_size = 0
    for line in text.splitlines(keepends=True):
        if fence_char is None:
            opening = re.match(r"^ {0,3}([`]{3,}|~{3,})", line)
            if opening:
                fence_char = opening.group(1)[0]
                fence_size = len(opening.group(1))
                output.append("\n" if line.endswith("\n") else "")
                continue
            output.append(line)
            continue
        closing = re.match(
            r"^ {0,3}(" + re.escape(fence_char) + r"{" + str(fence_size) + r",})[ \t]*(?:\r?\n)?$",
            line,
        )
        output.append("\n" if line.endswith("\n") else "")
        if closing:
            fence_char = None
            fence_size = 0
    return "".join(output)


def without_inline_code(text: str) -> str:
    """Mask CommonMark backtick code spans while preserving source offsets."""
    pattern = re.compile(r"(?<!`)(`+)(?!`)(.*?)\1(?!`)", re.DOTALL)

    def mask(match: re.Match[str]) -> str:
        return "".join("\n" if char == "\n" else " " for char in match.group(0))

    return pattern.sub(mask, text)


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        text = source.read_text(encoding="utf-8")
        text = without_inline_code(without_fenced_code(text))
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
