# Native Exoboot reference and actual shared reuse

Inspected on 2026-12-18 through the GitHub **Primary** connection and an isolated
local clone. No Exoboot remote source was changed. The previous R03 pin was
rechecked against the current branch and pull-request inventory.

## Source selection

| Source | Exact commit | Relevant finding |
| --- | --- | --- |
| [Visual R03, PR 280](https://github.com/Garyu-tt/exoboot/pull/280) | `b0737db613d491d8c71fb6db922cc891b322c5c5` | Earlier desktop presentation and theme source. |
| [Companion maximize fix, PR 282](https://github.com/Garyu-tt/exoboot/pull/282) | `484978be038ba67a68d0ed2248693346cfd4690f` | Separate six-line change to the Win32 maximize handler, stacked on R03. |
| [B130 shared integration, PR 283](https://github.com/Garyu-tt/exoboot/pull/283) | **`12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e`** | Selected shared-library reference; includes newer R04 telemetry presentation, Home workspace and portable review-gate ordering. |
| [Current P1 continuation, PR 290](https://github.com/Garyu-tt/exoboot/pull/290) | `dff586690a17180f16b69a0fe41dfc2ebde7ed6c` | All 211 Companion files have the same Git blob identities as the selected B130 reference. |

The B130 and maximize-fix branches diverged from R03. B130 contains newer
Companion work but does not include PR 282. No `AGENTS.md` was present in the
selected repository tree. The local reference checkout is detached at the
selected B130 commit; the maximize-fix commit is also available locally.

## Actual desktop stack

The actual [CMakeLists.txt](https://github.com/Garyu-tt/exoboot/blob/12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e/tools/exoboot/companion/CMakeLists.txt)
declares C++20, C99 and Windows resources, with a Windows x64 check. It builds a
`WIN32` executable and links Direct2D, DirectWrite, DWM, common controls, shell,
COM and the transport APIs used by Exoboot. The
[Win32 renderer](https://github.com/Garyu-tt/exoboot/blob/12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e/tools/exoboot/companion/src/ui.cpp)
uses `ID2D1HwndRenderTarget`, `ID2D1DCRenderTarget`, `IDWriteFactory`, native child
buttons/edit/list controls, localized `IAccPropServices` names and a message
loop. It initializes per-monitor DPI awareness and retains native resize,
minimize, maximize and taskbar behavior. This is the native architecture to
reuse for EmergMesh.

[WebView2](https://github.com/Garyu-tt/exoboot/blob/12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e/tools/exoboot/companion/src/webview.cpp)
is an embedded IPMI/gateway view. The rest of the shell is drawn natively. The
official loader DLL is embedded as a Windows resource, extracted with digest
checks into a private directory and loaded through a restricted search path.
The Evergreen runtime is an external prerequisite for that feature. The
application does not embed Electron, Qt, Node.js or Python.

The pinned [dependency lock](https://github.com/Garyu-tt/exoboot/blob/12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e/tools/exoboot/companion/DEPENDENCIES.lock.json)
contains LLVM-MinGW UCRT `20261117`, CMake `3.31.12`, Ninja `1.13.2`, WebView2 SDK
`1.0.3179.45`, and vendored zlib `1.3.1` puff. The build is a Linux-to-Windows
cross-build. CMake requires at least 3.25; the reproducible script uses the
locked version.

## Packaging is a separate deliverable

The actual [build script](https://github.com/Garyu-tt/exoboot/blob/12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e/tools/exoboot/companion/scripts/build_server.sh)
produces a stripped portable `dist/ExobootCompanion.exe`, license files, a PE
inspection and `SHA256SUMS.txt`. CMake `install()` copies the executable and
documentation. There is no Companion MSI/WiX, Inno Setup, NSIS or MSIX installer
definition in this inspected tree. `src/package.cpp` validates console firmware
overlay archives; it is not a Windows application installer. Any EmergMesh
installer must therefore be implemented and verified as new packaging.

## Files actually reused by EmergMesh

| Local component | Upstream source below `tools/exoboot/companion` | Use |
| --- | --- | --- |
| `vendor/exoboot_ui/shared/core.c` and `.h` | `shared/exo_ui/core.c` and `.h` | Actual bounded C registry/router, canonical routes, per-view scroll and history. |
| `vendor/exoboot_ui/shared/theme.c` and `.h` | `shared/exo_ui/theme.c` and `.h` | Shared validation, theme defaults, versioned owner/replica support and persistence codec. |
| `vendor/exoboot_ui/generated/tokens.h` | `third_party/exoboot_ui/generated/tokens.h` | Exact Obsidian/Daylight palette. |
| `vendor/exoboot_ui/generated/vectors.h` and manifest | `third_party/exoboot_ui/generated/` | Exact canonical vector command data and original provenance. |
| `vendor/exoboot_ui/windows/vector_d2d.hpp` | `third_party/exoboot_ui/windows/vector_d2d.hpp` | Actual cached, device-independent Direct2D path painter. |

These are unchanged files, not a reconstruction from a screenshot or a web
wrapper. `SOURCE_MANIFEST.json` records every file's origin and SHA-256.
`shared_ui.cpp` calls the imported C registry and the original vector painter;
the generated palette supplies its color values. The native application can
reuse these components without Exoboot's console transports or firmware
catalog. Mikoshi can use the same portable layout/router and a platform-specific
renderer. The Windows icon painter remains explicitly Windows-specific.

The EmergMesh adapter registers one `emergmesh` context and exactly five roots:
Home, Devices, Connections, Organization and Settings. Domain routes are stable
IDs. No Switch controls, fake hardware provider, transport command or second
settings database is created by the adapter. Scope/role authorization belongs
to the native application service, not to the drawing helper.

## Palette and geometry

| Role | Obsidian | Daylight |
| --- | --- | --- |
| Base | `#0A0E15` | `#F1F4F8` |
| Chrome | `#131A24` | `#E4EBF2` |
| Surface | `#141D29` | `#FFFFFF` |
| Border | `#293749` | `#B7C6D6` |
| Active | `#153D50` | `#D2E8F4` |
| Accent | `#65CFFF` | `#14678D` |
| Text | `#E4EAF2` | `#172536` |
| Muted | `#9DAFC3` | `#485E76` |
| Mint | `#8DE1D3` | `#236B60` |
| Warning | `#F0C79F` | `#82511A` |
| Danger | `#FFB4B4` | `#A5283E` |

`compute_layout()` accepts client pixels and a DPI value; it returns DIPs and
the corresponding scale. The full-size system bar is 48 DIPs, primary rail
112 DIPs, navigation icons 52 DIPs, footer 28 DIPs and focus stroke 2 DIPs.
Five equal adjoining root hit rectangles fill the rail. Small work areas use
a narrower rail and a context overlay; content rectangles never extend beyond
the client bounds. Zephyr occupies one third of the width after the rail, with
360/480 DIP limits and a final clamp to the available space. This geometry is
an EmergMesh adaptation of the source design tokens, not a claim that the
upstream `exui_arrange()` has identical constants.

Hover and arrows change focus only; click, Enter or Space perform activation.
This deliberately follows the user's interaction requirement where historical
Exoboot adapters previewed a root on focus/hover. `FocusModel` has separate
`focused` and `active` state, and an explicit activation method. Native inputs
retain their normal keyboard behavior.

## Native maximize bounds correction

PR 282 leaves the OS-provided `MINMAXINFO.ptMaxPosition` and `ptMaxSize` intact.
For a `WS_THICKFRAME` window, Windows normally places invisible resize margins
outside the work area. Forcing the outer rectangle to `MONITORINFO.rcWork`
puts those margins inside it and can expose transparent edges. Keep only the
minimum tracking limits in `WM_GETMINMAXINFO`; do not overwrite maximum position
or size. This needs Windows maximize/restore visual verification in the new
application. PR 282's extracted-handler harness is not such evidence.

## Reproducing the reference

From an unchanged selected checkout:

```sh
cd tools/exoboot/companion
python3 scripts/bootstrap_server.py --deps /absolute/path/to/isolated/deps
python3 scripts/review_gate.py --check
EXO_DEPS=/absolute/path/to/isolated/deps sh scripts/build_server.sh
```

The source gate runs before CMake invokes a compiler. In this audit the real
`--check` passed at B130 with digest
`e990ace6a81e38b5aa101b3c2b22fa3fc9d0ab0040fdf1d3e621c099fd567122`.
It failed on the separate maximize-fix commit because that branch still has the
older R03 approval record. No source receipt was changed. The commands above
are reference build commands; no Exoboot build or Windows acceptance was
performed by this source audit, and the upstream gate is not copied as approval
for the new EmergMesh application.

See `../NOTICE.md`, `../LICENSES/GPL-2.0-only.txt` and the preserved artwork
notices for the source licenses. The new native component is GPL-2.0-only;
pre-existing EmergMesh files outside it have not been relicensed.

## Preferred source and header regeneration

`vendor/exoboot_ui/source/` preserves 132 exact upstream files from the pinned
`12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e` commit: both unchanged generators,
all 118 vector SVG inputs and their ordering manifest, canonical `tokens.json`,
the original presentation generator's auxiliary inputs, and source notices.
The additional records in `vendor/exoboot_ui/SOURCE_MANIFEST.json` include
repository-relative source paths and SHA-256 values for every imported file.

From `companion/native`, verify the full bundle without changing the checked-in
headers:

```sh
python3 -X utf8 vendor/exoboot_ui/source/regenerate.py --check
```

To regenerate after an intentional SVG/token edit, use
`--output build/exoboot-generated` instead. The original EmergMesh wrapper
evaluates the unchanged upstream tools and emits only `vectors.h`,
`vectors.manifest.json` and `tokens.h`; auxiliary Exoboot web/firmware inputs are
not registered as application features. The bundle README contains the exact
output hashes and provenance/update instructions. No external Python modules,
network access or Windows compiler are required for this source verification.
