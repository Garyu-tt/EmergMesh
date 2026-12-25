#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check repository-local Markdown links without accessing the network."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LINK = re.compile(r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")
HTML_COMMENT = re.compile(r"<!--[\s\S]*?(?:-->|\Z)")


def mask_html_comments(text: str) -> str:
    """Blank HTML comments while preserving offsets and line boundaries."""
    return HTML_COMMENT.sub(
        lambda match: "".join("\n" if char == "\n" else " " for char in match.group()),
        text,
    )


def local_link_errors(root: Path) -> list[str]:
    root = root.resolve()
    errors: list[str] = []
    for source in sorted(root.rglob("*.md")):
        if ".git" in source.parts:
            continue
        if source.is_symlink():
            errors.append(f"{source.relative_to(root)}: symlinked Markdown source is not scanned")
            continue
        try:
            text = source.read_text(encoding="utf-8")
        except UnicodeDecodeError as exc:
            errors.append(
                f"{source.relative_to(root)}: invalid UTF-8 Markdown source at byte {exc.start}"
            )
            continue
        except OSError as exc:
            detail = exc.strerror or exc.__class__.__name__
            errors.append(f"{source.relative_to(root)}: cannot read Markdown source: {detail}")
            continue
        for match in LINK.finditer(mask_html_comments(text)):
            target = match.group(1) or match.group(2)
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not parsed.path:
                continue
            try:
                candidate = source.parent / unquote(parsed.path)
                path = candidate.resolve()
                path.relative_to(root)
                path.resolve(strict=True)
            except ValueError:
                errors.append(f"{source.relative_to(root)}: link escapes repository: {target}")
                continue
            except FileNotFoundError:
                errors.append(f"{source.relative_to(root)}: missing local target: {target}")
                continue
            except (OSError, RuntimeError) as exc:
                errors.append(
                    f"{source.relative_to(root)}: cannot resolve local target: {target} ({exc.__class__.__name__})"
                )
                continue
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
