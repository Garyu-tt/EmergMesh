# Native Windows installer and uninstaller

The EmergMesh setup executable is a new **C++20/Win32 per-user installer**.
The inspected Exoboot Companion reference provides a portable executable and
has no Windows installer definition. This addition keeps the same native
platform stack; it does not introduce NSIS, Electron, a browser installer or an
administrator service.

## Interactive installation

Run `EmergMesh-Companion-0.6.0-Setup-x64.exe`. The native setup window shows the destination,
offers Start menu and desktop shortcut checkboxes, and displays the included GPL
license. **Install** is the explicit confirmation. Cancel exits with code 1602
before application files or registration are written.

The default destination is:

```text
%LOCALAPPDATA%\Programs\EmergMeshCompanion
```

The Start menu shortcut is selected by default; the desktop shortcut is opt-in.
No Windows autostart registration is created. The executable runs with the
current user's token (`asInvoker`); it does not request elevation, and application
registration is written only to HKCU. The default destination is outside
Program Files; a custom destination must be writable and owned by the current
Windows token. Settings and user profile data are kept outside the
installation directory by the application.

## Command line and isolated QA

```powershell
$qa = Join-Path $env:LOCALAPPDATA 'EmergMesh-QA\native-installer-20261218'
$setup = 'C:\absolute\path\EmergMesh-Companion-0.6.0-Setup-x64.exe'
$p = Start-Process $setup -Wait -PassThru -ArgumentList @(
  '--silent', '--install-dir', ('"' + $qa + '"'),
  '--instance', 'qa-20261218', '--no-start-menu'
)
$p.ExitCode
```

Use a unique `--instance` for every independent QA installation. It scopes the
ownership receipt, HKCU Uninstall key and shortcut names, so QA does not overwrite
the normal `main` registration. The installer refuses an instance already
registered to another location. A non-main instance without `--install-dir`
defaults to `%LOCALAPPDATA%\Programs\EmergMeshCompanion-<instance>`.

| Option | Meaning |
| --- | --- |
| `--install` | Install or repair the same owned instance; default action for Setup. |
| `--uninstall` | Remove the specified owned installation. |
| `--silent` | Suppress interactive confirmation and result dialogs. |
| `--install-dir C:\absolute\folder` | Select a local absolute destination. |
| `--instance name` | Scope identity; 1–40 lowercase ASCII letters, digits or hyphens. Default `main`. |
| `--desktop-shortcut` | Opt into a desktop shortcut. |
| `--no-start-menu` | Omit the Start menu shortcut; useful for isolated QA. |
| `--help` | Show supported options. |

Close the running Companion before repair or uninstall. Setup does not terminate
the user's application or an active session to unlock files.

## Files and ownership

Resource 101 contains the built app executable. Resource 102 contains GPL-2.0;
103 contains the distribution notice; 104 contains the complete current ExoUI
MIT, Lucide ISC/Feather MIT and provenance notices, plus the historical Exoboot
artwork notices under its legacy filename; 105 contains `LICENSES/LLVM-MinGW-runtime.txt` for the packaged
toolchain runtime notices. The setup executable itself becomes `Uninstall.exe`.

The destination contains these literal files:

```text
EmergMeshCompanion.exe
Uninstall.exe
LICENSE.txt
NOTICE.md
Exoboot-artwork-LICENSES.md
LLVM-MinGW-runtime.txt
.emergmesh-install-v1
```

`NOTICE.md` is omitted only if resource 103 is intentionally absent. The receipt
records the product schema, canonical directory, instance, installation UUID,
shortcut choices and SHA-256 of every payload file. Only these literal basenames
are accepted; a receipt cannot request deletion of an arbitrary path.

The installer checks existing path components and rejects junctions, symbolic
links and other reparse points. It verifies ownership of the destination against
the current Windows token. A fresh destination must be empty; an existing
destination must have a valid matching receipt. A modified installed file is
not overwritten by repair. An unrelated shortcut or registry registration is
not replaced. Directory handles protect inspected components against rename
while files are staged.

Payload files are written to unique files in the destination, flushed and
hash-verified. Each plan records either an expected absent destination or the
previous ownership digest. A fresh destination never becomes a replacement
target if an unrelated file appears later. Existing owned files are revalidated
and replaced through `ReplaceFileW` with temporary backups; fresh files use
`MoveFileExW` with write-through and without replacement. The receipt is
committed last. Backups remain until shortcut and registry publication succeeds.

A failure restores the previous owned files, shortcut bytes and recorded
registration values. Recovery also detects a backup produced by the documented
partial `ReplaceFileW` failure, even when that call returned false. Failed
rollback calls are reported; original backups are retained for recovery rather
than silently deleted. New partial registry keys are removed on publication
failure. Detected concurrent changes are preserved. This does not claim a
handle-identity transaction against another program modifying the same files
under the same Windows account. No profile is deleted.

## Application registration

The normal uninstall registration is:

```text
HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\EmergMeshCompanion
```

A QA instance uses `EmergMeshCompanion.<instance>`. `InstallLocation` and a unique
`EmergMeshInstallId` bind the registration to its receipt. `UninstallString` and
`QuietUninstallString` quote the executable, directory and instance arguments
using Windows command-line escaping. Commands are passed directly to
`CreateProcessW`; no command shell interprets the path.

## Uninstallation

Use Windows Installed apps, the copied `Uninstall.exe`, or the original external
setup executable. Double-clicking an installed `Uninstall.exe` discovers its own
receipt and instance. Interactive removal asks for confirmation.

For synchronous isolated QA, run the **external** setup:

```powershell
$p = Start-Process $setup -Wait -PassThru -ArgumentList @(
  '--uninstall', '--silent', '--install-dir', ('"' + $qa + '"'),
  '--instance', 'qa-20261218'
)
$p.ExitCode
Test-Path $qa
Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\EmergMeshCompanion.qa-20261218'
```

Removal compares each current file with its recorded SHA-256. Modified files
are preserved. It removes only the recorded instance's matching shortcuts and
HKCU registration. It never recursively deletes a directory, user profile,
settings, logs or an unrelated file. The installation folder is removed only
when empty.

Windows protects a running executable from deletion. When uninstall is launched
from the installed `Uninstall.exe`, it creates an isolated native cleanup copy
in the current user's Temp directory. The cleanup process receives an inherited
wait handle to the original uninstaller, verifies its own hash against the
receipt, waits for that process to exit and then removes the original installed
files. No shell script, elevated reboot deletion or scheduled task is used.
The temporary `EmergMesh-Cleanup-<GUID>.exe` itself can remain in Temp after it
exits and can be removed by normal Windows temporary-file cleanup. The actual
application directory is removed when it has no preserved files. A caller
waiting on the installed uninstaller sees delegation complete; use the external
Setup command above when a synchronous completion/exit code is required.

## Exit codes and build wiring

| Code | Meaning |
| --- | --- |
| `0` | Success; for the installed self-uninstaller, native cleanup was delegated. |
| `1` | Operation failed; the native error dialog or standard error identifies the stage. |
| `2` | Uninstalled, with modified or unrelated files preserved. |
| `1602` | User cancelled before installation/removal. |

CMake owns the installer target and must build the app before compiling the
resource script. Configure `resources/installer.rc.in` with `EM_APP_EXE`,
`EM_INSTALL_LICENSE` and `EM_INSTALL_NOTICE` as absolute paths. The shared
`resources/app.manifest` must retain `asInvoker`. Link the `WIN32` installer
target against `user32`, `shell32`, `ole32`, `uuid`, `advapi32` and `bcrypt`;
LLVM-MinGW requires the Unicode entry-point link option (`-municode`).

`LICENSES/LLVM-MinGW-runtime.txt` must retain the actual pinned SDK's root
`LICENSE.TXT` (LLVM notices), plus its
`x86_64-w64-mingw32/share/mingw32/COPYING.MinGW-w64-runtime.txt` and
`COPYING.winpthreads.txt` for the statically linked support libraries. A file
name containing “MinGW” does not replace those original notices; the SDK root
license alone contains LLVM licensing. The installer does
not install compilers, SDKs or a runtime silently. Build success, source review
and actual Windows install/uninstall execution are separate validation facts;
this document describes the implementation and does not by itself claim QA.

## Version 0.6 upgrade and data boundaries

The approved 0.5 visual language is retained. An upgrade replaces owned program
files and keeps the existing user profile and Credential Manager entries.
Topology layouts now live under the profile's `topology` directory, scoped by
mode and source context; they are user data, not installer-owned files.

Installation does not enable autostart, connect Live, or authorize infrastructure
actions. Normal Live connection requires explicit consent and currently exposes
only the documented read-only R05 workspace projection. The R05 loopback bridge
and `--live-lab-endpoint` visual harness are isolated QA facilities, not a
production service or installer feature. Sound can be disabled in application
settings. See `live-r05.md` and `build.md` for the precise scope and test commands.

Candidate packages do not imply Authenticode signing. Published checksum and
actual Windows acceptance reports identify the tested candidate; this document
is an installation contract, not evidence that a specific build has passed.
