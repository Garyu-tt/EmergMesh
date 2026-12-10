# Offline lab prerequisites

From a reviewed checkout, use the Node version recorded in [`.node-version`](../.node-version), then run:

    node tools/check-lab-prerequisites.mjs

The command accepts no arguments and checks the exact Node version, an in-memory SQLite query, and whether Git and tar report versions when invoked from Node. It does not access existing SQLite files, install anything, use credentials, or contact a network. If it exits 1, look for the check with `ok: false`; resolve it and repeat. An unreadable or invalid version pin is reported as a failed Node check (`pin-unreadable` or `pin-invalid`) with exit 1, while the other checks still run. Exit 2 means the command was used with arguments. The existing Windows/Linux acceptance workflow uses the same pin.

Each Git/tar version probe and each Git capability subprocess has a five-second timeout with forced termination of the direct child, reported as `ETIMEDOUT`. This is not a process-tree cleanup guarantee. A probe terminated by a signal reports `signal-<name>` (unless a more specific spawn error such as `ETIMEDOUT` is available); a nonzero exit reports `exit-<code>`. Excessive output is bounded and reported as `ENOBUFS`, and empty version output is rejected. Other prerequisite checks still run.

The Git check also requires SHA-256 repository support; a version string alone is insufficient. After the version check the tool initializes a disposable bare repository using `git init --bare --object-format=sha256 --template=.`, checks `git rev-parse --show-object-format`, and requires `sha256` after trimming surrounding whitespace. It removes the probe directory afterward; it does not initialize or modify the reviewed checkout. The capability commands run with caller `GIT_*` variables removed and system/global configuration disabled for the probe. This does not describe the preceding version probe, which may use the caller environment.

If the Git version is present but `checks.git.ok` is false, retain the whole preflight report. `sha256-init-<reason>` indicates initialization failure, `sha256-format-<reason>` indicates the format query failed, `sha256-format-mismatch` indicates a different returned format, and `sha256-probe-<reason>` indicates a probe setup or cleanup error. Resolve the actual failure before exporting a candidate; a successful version query cannot substitute for this check. For older candidates without the capability probe, record it as NOT RUN rather than claiming SHA-256 was verified.

This checks basic prerequisites, not workspace operation, database recovery, storage performance, or approval to deploy. Run the [operator handoff](offline-candidate-handoff.md) and the full acceptance suite separately.
