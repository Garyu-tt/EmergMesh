#!/usr/bin/env python3
"""Generate deterministic presentation assets from pinned Exoboot sources.

Developer tool only; there is no Python dependency in either native application.
Run without arguments to regenerate, --check to require byte-identical outputs.
"""
from pathlib import Path
import argparse
import json
import re
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
DESIGN = ROOT / "design/exoboot-ui-r02"
WEB = ROOT / "tools/exoboot/web"


def outputs():
    tokens = json.loads((DESIGN / "tokens.json").read_text())
    fields = list(tokens["palettes"]["obsidian"])
    header = ["/* Generated from shared tokens.json. SPDX-License-Identifier: GPL-2.0-only */",
              "#ifndef EXO_DESIGN_TOKENS_H", "#define EXO_DESIGN_TOKENS_H",
              "typedef struct exd_palette { unsigned " + ",".join(fields) + "; } exd_palette;"]
    css = ["/* Generated from shared tokens.json; a local palette is not a console connection. */"]
    for name, values in tokens["palettes"].items():
        header.append("static const exd_palette exd_" + name + " = {" +
                      ", ".join("0x" + values[k][1:] + "u" for k in fields) + "};")
        selector = ":root" if name == "obsidian" else ':root[data-theme="' + name + '"]'
        css.append(selector + "{" + "".join("--" + k + ":" + v + ";" for k, v in values.items()) +
                   "color-scheme:" + ("dark" if name == "obsidian" else "light") + ";}")
    header += ["enum { EXD_TARGET_MIN=44, EXD_ICON_NAV=52, EXD_ICON_ROW=24, EXD_ICON_STATUS=20, EXD_MOTION_FAST_MS=120, EXD_MOTION_PANEL_MS=180 };", "#endif", ""]
    css += [':root{--font:Inter,"Segoe UI",system-ui,sans-serif;--mono:"Cascadia Mono",Consolas,monospace;--fast:120ms;--panel-motion:180ms;--ease:cubic-bezier(.2,.7,.2,1);--focus:2px;--target:44px;}',
            '@media(prefers-reduced-motion:reduce){:root{--fast:0ms;--panel-motion:0ms;}*{scroll-behavior:auto!important;animation:none!important;transition:none!important;}}',
            '@media(forced-colors:active){:root{--base:Canvas;--chrome:Canvas;--surface:Canvas;--border:GrayText;--active:Highlight;--accent:LinkText;--text:CanvasText;--muted:CanvasText;--mint:LinkText;--warning:CanvasText;--danger:CanvasText;}button:focus-visible{outline:2px solid Highlight!important;}svg{forced-color-adjust:auto;}}', '']
    result = {DESIGN / "generated/tokens.h": "\n".join(header),
              DESIGN / "generated/tokens.css": "\n".join(css), WEB / "tokens.css": "\n".join(css)}
    routes = (ROOT / "nyx/nyx_gui/frontend/registry/root_routes.h").read_text()
    roots = re.findall(r'X\((EXO_ROOT_\w+), "([^"]+)", "([^"]+)"\)', routes)
    children = re.findall(r'X\((EXO_ROOT_\w+), (EXO_PAGE_\w+), "([^"]+)", "([^"]+)"\)', routes)
    if len(roots) != 5 or len(children) != 12 or len({r[1] for r in children}) != 12:
        raise ValueError("Upstream route inventory changed; review mapping instead of guessing")
    translated = json.loads((DESIGN / "route-copy.json").read_text())
    details = json.loads((DESIGN / "presentation.json").read_text())["legacyDetails"]
    mapped = []
    for index, (key, name, description) in enumerate(roots):
        route = "exoboot/" + key.removeprefix("EXO_ROOT_").lower()
        entries = []
        for parent, child, title, subtitle in children:
            if parent == key:
                copy = translated[child]
                entries.append(dict(id=child, route=route+"/"+child.removeprefix("EXO_PAGE_").lower(),
                                    name=title, description=subtitle, details=details.get(child, {}), **copy))
        mapped.append(dict(id=key, numericId=12+index, route=route, name=name, description=description,
                           icon=key.removeprefix("EXO_ROOT_").lower(), children=entries,
                           ru=translated[key]["ru"]))
    model = dict(schema="exoboot.presentation.routes/1", source="nyx/nyx_gui/frontend/registry/root_routes.h", roots=mapped)
    data = json.dumps(model, ensure_ascii=False, indent=2) + "\n"
    result[DESIGN / "generated/routes.json"] = data
    result[WEB / "routes.js"] = '/* Generated presentation metadata; no command implementation. */\nwindow.ExobootRoutes = ' + data.rstrip() + ';\n'
    sprite = (ROOT / "design/exoboot-vector-r01/svg/icons.svg").read_text()
    body = sprite[sprite.index(">")+1:sprite.rindex("</svg>")]
    for path in sorted((DESIGN / "assets/ui").glob("*.svg")):
        source = path.read_text()
        inner = source[source.index(">")+1:source.rindex("</svg>")]
        body += '<symbol id="' + path.stem + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">' + inner + '</symbol>\n'
    for name in ["exoboot", "zephyr", "companion-app"]:
        source = (ROOT / ("design/exoboot-vector-r01/svg/brand/" + name + ".svg")).read_text()
        view = ET.fromstring(source).attrib["viewBox"]
        inner = source[source.index(">")+1:source.rindex("</svg>")]
        body += '<symbol id="brand-' + name + '" viewBox="' + view + '">' + inner + '</symbol>\n'
    # SVG symbols share the document ID namespace with live controls. Original
    # names such as language/pause/disconnect/payload must never shadow a control.
    body = re.sub(r'\bid="([^"]+)"', r'id="exo-icon-\1"', body)
    icons = '<svg xmlns="http://www.w3.org/2000/svg" class="vector-defs" aria-hidden="true" focusable="false"><defs>' + body + '</defs></svg>'
    result[DESIGN / "generated/sprite-inline.html"] = icons + "\n"
    template = (DESIGN / "web/index.template.html").read_text()
    result[WEB / "index.html"] = template.replace("@@ICONS@@", icons)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    changed = []
    for path, text in outputs().items():
        if not path.exists() or path.read_text() != text:
            changed.append(str(path.relative_to(ROOT)))
            if not args.check:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)
    if args.check and changed:
        raise SystemExit("Stale design output: " + ", ".join(changed))
    print(json.dumps({"checked": args.check, "outputs": len(outputs()), "changed": changed}))


if __name__ == "__main__":
    main()
