#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")


def _without_code(text: str) -> str:
    """Blank fenced, indented, and inline code so examples are not treated as links."""
    output: list[str] = []
    fence_char = ""
    fence_size = 0
    previous_blank = True
    in_indented_code = False
    for line in text.splitlines(keepends=True):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if not fence_char and marker:
            fence_char = marker.group(1)[0]
            fence_size = len(marker.group(1))
            output.append("\\n" if line.endswith("\\n") else "")
            previous_blank = True
            in_indented_code = False
            continue
        if fence_char:
            closing = re.match(rf"^ {{0,3}}{re.escape(fence_char)}{{{fence_size},}}[ \\t]*\\n?$", line)
            output.append("\\n" if line.endswith("\\n") else "")
            if closing:
                fence_char = ""
                fence_size = 0
            previous_blank = True
            continue
        # CommonMark indented code starts after a blank line (or at document start).
        # Four-space continuation lines in an existing paragraph remain prose.
        indented = line.startswith("    ") or line.startswith("\\t")
        if indented and (in_indented_code or previous_blank):
            output.append("\\n" if line.endswith("\\n") else "")
            in_indented_code = True
            previous_blank = False
            continue
        if not indented:
            in_indented_code = False
        line = re.sub(r"(?<!`)(`+)(?!`).*?(?<!`)\\1(?!`)", "", line)
        output.append(line)
        previous_blank = not line.strip()
    return "".join(output)


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        text = _without_code(source.read_text(encoding="utf-8"))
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
        print("\\n".join(errors), file=sys.stderr)
        return 1
    print(f"Local Markdown links OK: {root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
