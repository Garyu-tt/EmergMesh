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

## История повторного использования и переход 0.5.0

Раздел выше фиксирует фактически изученный C++/Win32 стек Exoboot. В 0.4.0 EmergMesh использовал точные копии C registry/theme и vector painter из PR #283. Визуальная приёмка 0.4.0 пользователем была отклонена; наличие сборок и функциональных тестов не означает принятия графики.

**Начиная с 0.5.0 эти vendor-копии и собственный Shared UI удалены.** Отрисовка и общие компоненты подключаются целым проектом из отдельного `Garyu-tt/ExoUI`, через закреплённый gitlink `dependencies/exoui`, `ExoUI::Widgets` и `ExoUI::Win32`. Здесь больше нет `vendor/exoboot_ui/source/regenerate.py`; актуальная проверка vector provenance: `python3 dependencies/exoui/tools/generate_icons.py --check`.

Сохранены C++20, нативное окно Win32, Direct2D/DirectWrite, CMake, LLVM-MinGW UCRT и практики portable-сборки. В ExoUI Direct2D работает поверх аппаратного D3D11/DXGI flip swap chain. Native EDIT/ListView не используются для оформления рабочих экранов. Полная библиотека, preferred icon inputs, генератор и лицензии включаются в source-архив.

ExoUI независимо проверяет adapter с настоящим внешним C99 registry/theme выбранного Exoboot PR #283. GPL исходники не переносятся в MIT библиотеку. Эта проверка подтверждает совместимость потребителя на уровне compile/link и модели компонентов. Она **не является выполненной миграцией или новой визуальной приёмкой Exoboot**; PR #282/#283/#290 остаются отдельными разработками.

Точная версия зависимости записана в gitlink и `EXOUI.lock.json`. Общая геометрия, цвета и типографика находятся в ExoUI `docs/web030-visual-contract.md`; изменения компонента публикуются сначала там, затем обновляется pin EmergMesh. Принятый web 0.3.0 оставлен без изменений на `12a0c6f9e71be60681993207156d1d2147ea18f2`.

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

See `../NOTICE.md`, `../LICENSES/GPL-2.0-only.txt` and the preserved upstream license
notices for the source licenses. The new native component is GPL-2.0-only;
pre-existing EmergMesh files outside it have not been relicensed.

