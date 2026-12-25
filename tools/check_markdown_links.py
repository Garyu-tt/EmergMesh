#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit


def without_fenced_code(text: str) -> str:
    """Mask fenced code blocks so examples are not treated as live links."""
    output = []
    fence_char = None
    fence_size = 0
    for line in text.splitlines(keepends=True):
        if fence_char is None:
            opening = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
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


def link_targets(text: str):
    """Yield inline Markdown destinations, honoring escaped and nested parentheses."""
    cursor = 0
    while True:
        marker = text.find("](", cursor)
        if marker < 0:
            return
        i = marker + 2
        cursor = i
        if i < len(text) and text[i] == "<":
            i += 1
            target = []
            while i < len(text):
                if text[i] == "\\" and i + 1 < len(text):
                    target.append(text[i + 1])
                    i += 2
                elif text[i] == ">":
                    i += 1
                    break
                else:
                    target.append(text[i])
                    i += 1
            else:
                continue
            if i < len(text) and text[i] == ")":
                yield "".join(target)
                cursor = i + 1
            else:
                close = text.find(")", i)
                if close >= 0:
                    yield "".join(target)
                    cursor = close + 1
            continue

        target = []
        depth = 0
        while i < len(text):
            char = text[i]
            if char == "\\" and i + 1 < len(text):
                target.append(text[i + 1])
                i += 2
                continue
            if char == "(":
                depth += 1
                target.append(char)
            elif char == ")":
                if depth == 0:
                    break
                depth -= 1
                target.append(char)
            elif char.isspace() and depth == 0:
                break
            else:
                target.append(char)
            i += 1
        if not target or depth:
            continue
        if i < len(text) and text[i] == ")":
            yield "".join(target)
            cursor = i + 1
        elif i < len(text) and text[i].isspace():
            close = text.find(")", i)
            if close >= 0:
                yield "".join(target)
                cursor = close + 1


def reference_link_targets(text: str):
    """Yield destinations declared by Markdown reference definitions.

    Reference definitions are normalized case-insensitively after whitespace
    folding. Definitions are checked even when currently unused, so stale targets do
    not silently accumulate in documentation.
    """
    definitions = {}
    definition = re.compile(
        r"^ {0,3}\[([^]\n]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))",
        re.MULTILINE,
    )

    def normalize(label: str) -> str:
        label = re.sub(r"\\([\\`*_{}\[\]()#+.!<>|~-])", r"\1", label)
        return " ".join(label.split()).casefold()

    for match in definition.finditer(text):
        label = normalize(match.group(1))
        target = match.group(2) or match.group(3)
        if label and target:
            definitions.setdefault(label, target)
    return list(dict.fromkeys(definitions.values()))


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        text = source.read_text(encoding="utf-8")
        text = without_inline_code(without_fenced_code(text))
        targets = list(link_targets(text))
        targets.extend(reference_link_targets(text))
        for target in targets:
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
