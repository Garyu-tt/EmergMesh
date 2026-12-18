# EmergMesh Companion 0.6.0 — source and license notices

## Native application

The code in `companion/native` is distributed under **GPL-2.0-only**, except
files carrying their own preserved licenses. This applies to this native
component and does not change the license or ownership of pre-existing
EmergMesh source outside this directory. The complete GPL version 2 text is in
`LICENSES/GPL-2.0-only.txt`; the installer writes it as `LICENSE.txt`.

## ExoUI component library

The native interface links the separately maintained C++20 library
[Garyu-tt/ExoUI](https://github.com/Garyu-tt/ExoUI). Its `ExoUI::Widgets` target
owns controls, themes, vectors, focus, editing, scene composition, and shared
shell geometry. `ExoUI::Win32` owns the D3D11/DXGI/Direct2D/DirectWrite renderer,
Windows input bridge, and styled dialog host. EmergMesh supplies application
pages, data, permissions, and callbacks. It does not retain the old local
Direct2D icon painter or copied Exoboot C UI adapter as a second renderer.

Newly authored ExoUI implementation is MIT licensed; the complete notice is
`LICENSES/ExoUI-MIT.txt`. Its source and third-party provenance are preserved in
`LICENSES/ExoUI-THIRD_PARTY.md`. The implementation is coordinated in
[ExoUI issue #14](https://github.com/Garyu-tt/ExoUI/issues/14). The actual packaged
source revision and per-file hashes are recorded in `build-artifacts.json` and,
inside the Source ZIP, `companion/native/dependencies/ExoUI-SOURCE.json`. A dirty
worktree's Git HEAD is not represented as the implementation revision.

The Source ZIP contains the complete selected ExoUI tree at
`companion/native/dependencies/exoui`, including preferred vector source
modules, the generator, build files, tests, and original notices. Building the
application from that archive does not require access to the private ExoUI
repository. ExoUI's optional Exoboot compatibility test requires a separate
pinned checkout and is not part of the installed application.

## Vector artwork and historical attribution

The current ExoUI icon geometry comes from **lucide-react 1.31.0**, the version
used by the accepted EmergMesh web 0.3.0 reference. Its actual license is ISC,
with separately attributed Feather portions under MIT. The complete original
3,208-byte notice is `LICENSES/Lucide-1.31.0.txt`, SHA-256
`b495047bd93a9b06913511076f504daba17d5bbeb3e0650f3bb53a4220329c57`.
Only vector geometry is used; React and JavaScript are not linked or installed.
The original EmergMesh mesh mark is distinct from the Exoboot double-chevron.

The 0.4.0 implementation incorporated GPL-2.0-only Exoboot C helpers and its
generated vector cache from commit `12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e`.
That vendor implementation has been removed from the current renderer. Its
artwork notice is retained verbatim as
`LICENSES/Historical-Exoboot-artwork-LICENSES.md` for source history; retaining
this notice does not claim that the old cache remains an active dependency.

Installer **resource 104** keeps the historical installed filename
`Exoboot-artwork-LICENSES.md` to preserve the install receipt's owned-file
contract. It now contains the complete current ExoUI MIT license, Lucide
ISC/Feather MIT notices, ExoUI provenance, and preserved historical notice.
The installer therefore includes all current notices even though it does not
install the separate source-tree copies of each notice.

## Compiler/runtime and Windows components

The pinned release toolchain is LLVM-MinGW 20261117 UCRT. The complete selected
SDK, MinGW runtime, and winpthreads notices are preserved in
`LICENSES/LLVM-MinGW-runtime.txt`; installer **resource 105** writes the same
file. The component license texts have not been replaced by a link to a license.

The Windows backend calls system D3D11, DXGI, Direct2D, DirectWrite, WIC, User32,
OLE32, IME, and DWM APIs. These operating-system libraries and Segoe UI font are
not copied into the package. This application does not bundle Electron,
WebView2, Node.js, a JavaScript engine, or a font file.

Upstream Exoboot approvals and old binary acceptance records are not approval
or visual acceptance for this EmergMesh release. Build, test, capture, and
performance evidence must identify the actual application and ExoUI sources.
