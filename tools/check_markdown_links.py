#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations
import re, sys
from pathlib import Path
from urllib.parse import unquote, urlsplit
LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")
def _without_code(text: str) -> str:
    """Blank fenced and indented code, preserving indented paragraph continuations."""
    output = []
    fence_char = ""
    fence_size = 0
    previous_blank = True
    in_indented_code = False
    for line in text.splitlines(keepends=True):
        marker = re.match(r"^ {0,3}([\x60]{3,}|~{3,})", line)
        if not fence_char and marker:
            fence_char, fence_size = marker.group(1)[0], len(marker.group(1))
            output.append("\n" if line.endswith("\n") else "")
            previous_blank, in_indented_code = True, False
            continue
        if fence_char:
            closing = re.match(rf"^ {{0,3}}{re.escape(fence_char)}{{{fence_size},}}[ \t]*\n?$", line)
            output.append("\n" if line.endswith("\n") else "")
            if closing:
                fence_char, fence_size = "", 0
            previous_blank = True
            continue
        indented = line.startswith("    ") or line.startswith("\t")
        if indented and (in_indented_code or previous_blank):
            output.append("\n" if line.endswith("\n") else "")
            in_indented_code, previous_blank = True, False
            continue
        if not indented:
            in_indented_code = False
        output.append(line)
        previous_blank = not line.strip()
    inline_code = re.compile(r"(?<!\x60)(?<!\\)((?:\\\\)*(\x60+))(?!\x60)[\s\S]*?(?<!\\)((?:\\\\)*)(?<!\x60)\2(?!\x60)")
    without_inline_code = inline_code.sub(lambda match: match.group(1) + match.group(3), "".join(output))
    html_comment = re.compile(r"<!--[\s\S]*?(?:-->|$)")
    return html_comment.sub(
        lambda match: "".join("\n" if char == "\n" else " " for char in match.group()),
        without_inline_code,
    )
def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        for match in LINK.finditer(_without_code(source.read_text(encoding="utf-8"))):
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
