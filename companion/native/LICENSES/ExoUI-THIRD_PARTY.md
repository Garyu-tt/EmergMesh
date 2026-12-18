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
