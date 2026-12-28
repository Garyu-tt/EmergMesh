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
            output.append("".join(char for char in line if char in "\r\n"))
            previous_blank, in_indented_code = True, False
            continue
        if fence_char:
            closing = re.match(rf"^ {{0,3}}{re.escape(fence_char)}{{{fence_size},}}[ \t]*(?:\r\n|\r|\n)?$", line)
            output.append("".join(char for char in line if char in "\r\n"))
            if closing:
                fence_char, fence_size = "", 0
            previous_blank = True
            continue
        indented = line.startswith("    ") or line.startswith("\t")
        if indented and (in_indented_code or previous_blank):
            output.append("".join(char for char in line if char in "\r\n"))
            in_indented_code, previous_blank = True, False
            continue
        if not indented:
            in_indented_code = False
        output.append(line)
        previous_blank = not line.strip()
    without_inline_code = _without_inline_code_spans("".join(output))
    return _without_html_comments(without_inline_code)


def _without_inline_code_spans(text: str) -> str:
    """Blank matched CommonMark backtick spans without letting unmatched runs consume later spans."""
    chars = list(text)
    index = 0
    while index < len(text):
        if text[index] != "`":
            index += 1
            continue
        slash_count = 0
        cursor = index - 1
        while cursor >= 0 and text[cursor] == "\\":
            slash_count += 1
            cursor -= 1
        if slash_count % 2:
            index += 1
            continue
        run_end = index + 1
        while run_end < len(text) and text[run_end] == "`":
            run_end += 1
        run_size = run_end - index
        search = run_end
        closing_start = -1
        closing_end = -1
        while search < len(text):
            candidate = text.find("`", search)
            if candidate < 0:
                break
            candidate_end = candidate + 1
            while candidate_end < len(text) and text[candidate_end] == "`":
                candidate_end += 1
            if candidate_end - candidate == run_size:
                closing_start, closing_end = candidate, candidate_end
                break
            search = candidate_end
        if closing_start < 0:
            index = run_end
            continue
        for position in range(index, closing_end):
            if chars[position] not in "\r\n":
                chars[position] = " "
        index = closing_end
    return "".join(chars)
def _without_html_comments(text: str) -> str:
    """Blank unescaped HTML comments while preserving physical newlines."""
    output = []
    index = 0
    while index < len(text):
        if text.startswith("<!--", index):
            backslashes = 0
            cursor = index - 1
            while cursor >= 0 and ord(text[cursor]) == 92:
                backslashes += 1
                cursor -= 1
            if backslashes % 2 == 0:
                closing = text.find("-->", index + 4)
                end = len(text) if closing < 0 else closing + 3
                output.append("".join(char if ord(char) in (10, 13) else " " for char in text[index:end]))
                index = end
                continue
        output.append(text[index])
        index += 1
    return "".join(output)


def _read_markdown(path: Path) -> str:
    """Read Markdown without universal-newline translation."""
    with path.open("r", encoding="utf-8", newline="") as stream:
        return stream.read()


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        relative_source = source.relative_to(root)
        if source.is_symlink():
            errors.append(f"{relative_source}: symlinked Markdown source is not scanned")
            continue
        for match in LINK.finditer(_without_code(_read_markdown(source))):
            target = match.group(1) or match.group(2)
            raw_authority = re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)", target)
            if raw_authority and any(
                char.isspace() or ord(char) < 0x21 or ord(char) == 0x7f
                for char in raw_authority.group(1)
            ):
                errors.append(
                    f"{source.relative_to(root)}: invalid link target: {target} "
                    "(whitespace or control character in authority)"
                )
                continue
            try:
                parsed = urlsplit(target)
            except ValueError as error:
                errors.append(
                    f"{source.relative_to(root)}: invalid link target: {target} ({error})"
                )
                continue
            if parsed.netloc:
                if any(char.isspace() or ord(char) < 0x21 for char in parsed.netloc):
                    errors.append(
                        f"{source.relative_to(root)}: invalid link target: {target} "
                        "(whitespace or control character in authority)"
                    )
                    continue
                try:
                    # urllib.parse validates the port lazily; force that check
                    # so malformed external authorities are not silently ignored.
                    parsed.port
                except ValueError as error:
                    errors.append(
                        f"{source.relative_to(root)}: invalid link target: {target} ({error})"
                    )
                    continue
            if parsed.scheme or parsed.netloc or not parsed.path:
                continue
            try:
                path = (source.parent / unquote(parsed.path)).resolve()
            except (OSError, RuntimeError) as error:
                errors.append(
                    f"{source.relative_to(root)}: cannot resolve local target: {target} ({error})"
                )
                continue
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
