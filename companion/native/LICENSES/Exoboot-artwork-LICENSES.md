# EmergMesh Companion 0.6.0 — complete third-party notice bundle

This file retains the historical installer resource 104 and installed filename
`Exoboot-artwork-LICENSES.md` so upgrades preserve their owned-file contract.
Its current contents include every ExoUI and Lucide notice used by 0.6.0.
The filename does not mean that the removed Exoboot renderer is still linked.

ExoUI is original MIT-licensed C++ code. Its selected vector geometry is from
Lucide React 1.31.0 under the bundled ISC and Feather MIT notices below.
The legacy Exoboot artwork notice is retained verbatim in the final section
for historical source attribution; the old Exoboot GPL vector cache and C UI
adapter are not part of the current native renderer. The native application
itself remains GPL-2.0-only; see the separately installed LICENSE.txt.
Toolchain runtime notices are in LLVM-MinGW-runtime.txt (resource 105).

---

## ExoUI — full MIT license

MIT License

Copyright (c) 2026 ExoUI contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


---

## Lucide 1.31.0 — full ISC and Feather MIT notices

ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

## ExoUI — source and dependency provenance

# Third-party and source provenance

## Newly authored implementation

The C++ component, shell, Windows host, tests, build/package files, and native
integration documentation introduced for ExoUI Issue #14 are original code
licensed under MIT; see [LICENSE](LICENSE) and file-level SPDX markers. This
notice does not change the licenses of consuming applications or external
source checkouts.

No Exoboot `exo_ui` implementation, Exoboot-generated vector cache, old native
EmergMesh renderer, or Exoboot visual approval receipt is included in the
library. Visual measurements are recorded from the accepted web reference;
source-derived icon geometry is accounted for below.

## Lucide 1.31.0 and Feather-derived icons

The reference UI uses `lucide-react` **1.31.0**, declared as **ISC** in its npm
package metadata. Its license file also contains the original **MIT** notice
for the listed Feather-derived icons. Keep the complete notice, including
the icon list; describing the entire collection as MIT would be inaccurate.

- Upstream: <https://github.com/lucide-icons/lucide>, `packages/lucide-react`.
- Immutable npm package URL:
  <https://registry.npmjs.org/lucide-react/-/lucide-react-1.31.0.tgz>.
- Lockfile package integrity:
  `sha512-G8u2eEtoHUnUa9f8lbvqDhCiORMnYLdUEo06EEG9MQvHQrInKcX3Pa2TH39MM5qyzRcWETxB0+aOwAPI1g1kEg==`.
- Exact bundled notice: [LICENSES/Lucide-1.31.0.txt](LICENSES/Lucide-1.31.0.txt),
  3,208 bytes, SHA-256
  `b495047bd93a9b06913511076f504daba17d5bbeb3e0650f3bb53a4220329c57`.
- Reference consumer: EmergMesh web 0.3.0 source
  `12a0c6f9e71be60681993207156d1d2147ea18f2`, `components/companion/Icon.tsx`;
  SHA-256 of that file:
  `90a191309f2b5d17d31052e1a918008aba4fc99f5d508ac5ff75b59f11e4d973`.
- Reference `package-lock.json` SHA-256:
  `5ad6976aca37ab7cced57b9ea729a37d72df157e6b56e13502f366251eae0575`.

Only vector geometry is used; React and the JavaScript runtime are not linked,
embedded, or installed with ExoUI. The portable vector parser and rendering
adaptation are newly authored code. Original EmergMesh mesh geometry is
attributed separately from Lucide in the source; it is not the former Exoboot
glyph cache or a renamed third-party logo.

Preferred source modules are preserved in `assets/lucide-1.31.0/*.mjs`.
`assets/lucide-1.31.0/manifest.json` records the enum mapping and each source
SHA-256. `tools/generate_icons.py` regenerates `src/icons.cpp` using only the
Python standard library; `python tools/generate_icons.py --check` verifies both
source provenance and exact generated output. These module files are source
assets, not executable JavaScript dependencies of the native library.

## External Exoboot compatibility fixture

The opt-in test takes a separate checkout at
`12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e` (Exoboot PR #283). Its `core.c`,
`core.h`, `catalog.c`, `catalog.h`, and `theme.h` are **GPL-2.0-only**, owned by
their original contributors. They remain outside this repository. Their hashes
are checked by `cmake/ExobootFixture.cmake` before compilation.

The fixture executable links those GPL files for a local compatibility test;
it is never installed or exported as part of ExoUI. It must not be presented
as an MIT-only application. No license exception, code relicensing, device
acceptance, or application migration is implied by passing the fixture.

## System and compiler dependencies

The optional Windows backend calls Windows system libraries (D3D11, DXGI,
Direct2D, DirectWrite, WIC, User32, OLE32, IME, and DWM). These are not copied
into this source tree. Compiler/runtime distribution notices remain the
responsibility of the final application package and its selected toolchain.
ExoUI does not bundle Windows SDK binaries, an Electron runtime, WebView2,
Node.js, or a font file.

---

## Historical Exoboot artwork notice — preserved verbatim

# Third-party and project artwork notices
The established Zephyr wind paths are retained from Lucide v0.456.0 (https://github.com/lucide-icons/lucide/blob/0.456.0/icons/wind.svg).
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

The Exoboot double-chevron geometry is derived from the project-owned bdk/exo_brand_mark.h (SPDX-License-Identifier: GPL-2.0-only). Companion uses this existing geometry with a new two-tone treatment and endpoint. Keep the original project license and notices when integrating; original source: https://github.com/Garyu-tt/exoboot/blob/46b741f4f51efd6525c22e1aa53caa2538a34815/bdk/exo_brand_mark.h .
