# EmergMesh native Companion — source and license notices

The new code in `companion/native` is distributed under **GPL-2.0-only**,
except files carrying their own preserved license notices. This applies to the
new native component; it does not change the license or ownership of pre-existing
EmergMesh source outside this directory. The complete GPL version 2 text is in
`LICENSES/GPL-2.0-only.txt`. New native source files carry the corresponding SPDX
identifier.

## Exoboot shared UI

This component directly incorporates unchanged source from
`https://github.com/Garyu-tt/exoboot`, commit
`12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e`:

- The renderer-neutral C registry/router and theme core from
  `tools/exoboot/companion/shared/exo_ui`.
- The generated Obsidian and Daylight palette, canonical vector data and cached
  Direct2D painter from `tools/exoboot/companion/third_party/exoboot_ui`.

Every imported file, original source path and SHA-256 digest is recorded in
`vendor/exoboot_ui/SOURCE_MANIFEST.json`. The imported files retain their original
SPDX and copyright/license notices and have not been edited. Their GPL-2.0-only
license is compatible with the new native component's license. The separate
EmergMesh adapter defines application routes and an original mesh identity; it
does not register Exoboot firmware controls or use the Exoboot logo as the
EmergMesh application identity.

The upstream vector data contains established Zephyr wind paths from Lucide
v0.456.0, licensed under ISC, with the original Feather/MIT attribution. The
complete original artwork notices are retained without modification in
`vendor/exoboot_ui/LICENSES.md` and `LICENSES/Exoboot-artwork-LICENSES.md`.
The upstream Exoboot double-chevron geometry is GPL-2.0-only; its notices remain
because the unchanged shared vector bundle includes those assets.

## Build and external components

The native application's platform APIs are Win32, Direct2D and DirectWrite.
The compiler and build tools are development dependencies. Notices for any
statically linked toolchain libraries, WebView2 loader or other packaged
components must accompany the actual distribution when those components are
included. The upstream review approval and binary acceptance records are not
approvals or test evidence for this separate EmergMesh application.
