# Offline lab prerequisites

From a reviewed checkout, use the Node version recorded in [`.node-version`](../.node-version), then run:

    node tools/check-lab-prerequisites.mjs

The command accepts no arguments and checks the exact Node version, an in-memory SQLite query, and whether Git and tar report versions when invoked from Node. It also verifies Git SHA-256 support by initializing and inspecting a disposable local repository. It does not access existing SQLite files, install anything, use credentials, or contact a network. If it exits 1, look for the check with `ok: false`; resolve it and repeat. An unreadable or invalid version pin is reported as a failed Node check (`pin-unreadable` or `pin-invalid`) with exit 1, while the other checks still run. Exit 2 means the command was used with arguments. The existing Windows/Linux acceptance workflow uses the same pin.

## Git SHA-256 probe failures

The Git check may retain a successfully reported `version` even when `ok` is false. Inspect the `reason` field, not just the version:

- `sha256-init-...`: creating the disposable bare repository failed. Check support for `git init --object-format=sha256` and temporary-directory access.
- `sha256-format-...`: querying the created repository's object format failed; inspect the reported exit, signal or spawn error.
- `sha256-format-mismatch`: the query succeeded but did not report exactly `sha256`. Treat this as failed compatibility, not as a successful SHA-1 fallback.
- `sha256-probe-...`: temporary-directory creation, probe setup or cleanup raised an error. Check the reported filesystem error; do not remove unrelated files.

The initialization and format query discard inherited Git-specific environment variables and suppress system/global Git configuration. The initial Git version check is separate. A failed Git check gives overall exit 1 even when Node, SQLite and tar pass. Retain that failed report, resolve the reported cause without changing existing repositories, and repeat the preflight. Do not claim candidate acceptance from a successful version check alone.

## Windows: keep Git consistent across the run

If multiple Git installations are available, use the native Git for Windows already installed and verify its selection before running preflight. For an installation in the default location, PowerShell can select it for the current shell only:

```powershell
$gitCmd = 'C:\Program Files\Git\cmd'
if (-not (Test-Path -LiteralPath (Join-Path $gitCmd 'git.exe') -PathType Leaf)) {
  throw 'Use the approved location of your installed native Git'
}
$env:Path = $gitCmd + ';' + $env:Path
$gitExe = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
if ($gitExe -ne (Join-Path $gitCmd 'git.exe')) {
  throw 'Selected Git executable does not match the approved installation'
}
$gitExe
& $gitExe --version
if ($LASTEXITCODE -ne 0) { throw 'Git version check failed' }
```

Use that same shell for preflight, archive export, verification, and the suite from the clean extraction. Record the Git executable's full path and actual version in the `Lab platform and exact Node, Git and tar versions` row of the [acceptance record](offline-lab-acceptance-record.md). Use `& $gitExe` instead of bare `git` for any manual Git commands in this shell, so PowerShell aliases or functions cannot redirect them. The version shown by preflight should match; a passing preflight does not replace the archive or candidate-evidence gates. If a Git variant fails a gate, retain its failing output and record a later run under a different executable separately. Do not change the machine-wide PATH or install tools as part of acceptance.

Each Git/tar version probe has a five-second timeout with forced termination of the direct child, reported as `ETIMEDOUT`. This is not a process-tree cleanup guarantee. A probe terminated by a signal reports `signal-<name>` (unless a more specific spawn error such as `ETIMEDOUT` is available); a nonzero exit reports `exit-<code>`. Excessive output is bounded and reported as `ENOBUFS`, and empty version output is rejected. Other prerequisite checks still run.

This checks basic prerequisites, not workspace operation, database recovery, storage performance, or approval to deploy. Run the [operator handoff](offline-candidate-handoff.md) and the full acceptance suite separately.
