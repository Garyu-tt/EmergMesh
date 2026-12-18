# Third-party notices and license scope

This index records existing component terms and source provenance. It does not create a repository-wide license or relicense upstream material.

## Default branch and laboratory

The audited main `d187d56b63a7de0ce175f09f823c956796c05e2d` and lab tree `2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d` contain no root license grant. The earlier description “open-source-oriented” expresses direction, not a substitute for license terms. Do not apply a native component's GPL or a dependency's MIT license to the whole repository.

The lab uses Node.js built-in APIs, including `node:sqlite`; the runtime and database are not vendored by this documentation change. Architecture references to Authentik, Samba, NetBird, WireGuard, Proxmox, Moonlight, MeshCentral, OPSI and Node-RED identify integration candidates. They do not prove a working adapter, bundle those projects or change their licensing. See the pinned [R03 architecture](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/architecture-r03.md).

## Native Companion 0.5.0 inventory

This table applies to `companion/native` at [`4be6f012ab45310113a9019e81b32fd0b968196f`](https://github.com/Garyu-tt/EmergMesh/tree/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native). Its [NOTICE.md](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/NOTICE.md) is the authoritative component inventory.

| Component/material | Terms and authorship | Original full notices |
| --- | --- | --- |
| Native application | GPL-2.0-only, except individually licensed files; original contributors retain authorship | [GPL-2.0-only.txt](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/LICENSES/GPL-2.0-only.txt) |
| ExoUI 0.1.0 at `4f3e8574` | Newly authored library under MIT; copyright 2026 ExoUI contributors | [ExoUI-MIT.txt](../assets/screenshots/LICENSES/ExoUI-MIT.txt), [component provenance](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/LICENSES/ExoUI-THIRD_PARTY.md) |
| Lucide 1.31.0 geometry | ISC, copyright 2026 Lucide Icons and Contributors; listed Feather portions under MIT, Cole Bemis | Complete local [Lucide-1.31.0.txt](../assets/screenshots/LICENSES/Lucide-1.31.0.txt) |
| Original EmergMesh mesh mark | Project artwork, distinct from Lucide and the Exoboot double-chevron | [app.svg at the native pin](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/resources/app.svg) |
| Historical Exoboot renderer/artwork | GPL-2.0-only helpers and applicable artwork notices; removed from the current renderer, historical attribution retained | [Historical-Exoboot-artwork-LICENSES.md](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/LICENSES/Historical-Exoboot-artwork-LICENSES.md) |
| LLVM-MinGW 20261117 UCRT toolchain/runtime | LLVM, MinGW-w64 and winpthreads component notices retain their original authors and terms | [LLVM-MinGW-runtime.txt](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/LICENSES/LLVM-MinGW-runtime.txt) |
| Windows system APIs and Segoe UI | Operating-system dependencies, not copied into the native package | Native notice's system-components section |

The full Lucide notice is 3,208 bytes, SHA-256 `b495047bd93a9b06913511076f504daba17d5bbeb3e0650f3bb53a4220329c57`. It contains both ISC and retained Feather MIT text and icon attribution; do not reduce it to an MIT-only label. The native source archive preserves preferred vector modules, manifest, generator and notices. Only geometry is used; React/JavaScript are not installed as native runtime dependencies.

The native candidate's source package includes the complete pinned ExoUI dependency and records its source digest. A private dependency repository is not permission to omit corresponding source or replace its license. Historical notices remain preserved even where the old implementation has been removed. This presentation does not modify any runtime license files.

## Presentation assets

Screenshots are unchanged captures of the actual native candidate with synthetic data. They are accompanied by [media provenance](MEDIA_PROVENANCE.md), per-file hashes, full ExoUI MIT and Lucide/Feather notices. No source or binary package is redistributed by adding the screenshots.

**Work Sans**: copyright 2019 The Work Sans Project Authors, [upstream](https://github.com/weiweihuanghuang/Work-Sans), **SIL Open Font License 1.1**. The font sources are in `design/public-identity/fonts`; the complete notice is [FONT-LICENSE.txt](../../design/public-identity/FONT-LICENSE.txt). SVG lettering is converted to outlines. This font belongs to the presentation kit, not to the captured application package.

The presentation retains the original EmergMesh hex/cube mark geometry from the pinned native source. New banners and explanatory diagrams have editable generation source in the repository. They do not claim authorship of the UI, library or upstream artwork they describe.
