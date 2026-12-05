# Offline lab prerequisites

From a reviewed checkout, use the Node version recorded in [`.node-version`](../.node-version), then run:

    node tools/check-lab-prerequisites.mjs

The command accepts no arguments and checks the exact Node version, an in-memory SQLite query, and whether Git and tar report versions when invoked from Node. It also verifies Git SHA-256 support by initializing and inspecting a disposable local repository. It does not access existing SQLite files, install anything, use credentials, or contact a network. If it exits 1, look for the check with `ok: false`; resolve it and repeat. An unreadable or invalid version pin is reported as a failed Node check (`pin-unreadable` or `pin-invalid`) with exit 1, while the other checks still run. Exit 2 means the command was used with arguments. The existing Windows/Linux acceptance workflow uses the same pin.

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
