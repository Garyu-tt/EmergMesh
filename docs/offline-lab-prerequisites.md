# Offline lab prerequisites

From a reviewed checkout, use the Node version recorded in [`.node-version`](../.node-version), then run:

    node tools/check-lab-prerequisites.mjs

The command accepts no arguments and checks the exact Node version, an in-memory SQLite query, and whether Git and tar report versions when invoked from Node. Git must also initialize and identify a synthetic SHA-256 repository. Tar must create and extract a synthetic archive and reproduce its binary payload exactly in an isolated temporary directory. It does not access existing SQLite files, install anything, use credentials, or contact a network. If it exits 1, look for the check with `ok: false`; resolve it and repeat. An unreadable or invalid version pin is reported as a failed Node check (`pin-unreadable` or `pin-invalid`) with exit 1, while the other checks still run. Exit 2 means the command was used with arguments. The existing Windows/Linux acceptance workflow uses the same pin.

Each Git/tar version probe has a five-second timeout with forced termination of the direct child, reported as `ETIMEDOUT`. This is not a process-tree cleanup guarantee. A probe terminated by a signal reports `signal-<name>` (unless a more specific spawn error such as `ETIMEDOUT` is available); a nonzero exit reports `exit-<code>`. Excessive output is bounded and reported as `ENOBUFS`, and empty version output is rejected. Other prerequisite checks still run.

Both Git version and capability probes ignore inherited GIT_* environment variables, including trace destinations. The tar roundtrip uses the same five-second per-process budget, ignores inherited `TAR_OPTIONS` for isolation, and removes its scratch directory. Creation and extraction failures are reported as `tar-create-...` and `tar-extract-...`; a missing or unreadable restored file reports `tar-probe-...`, and wrong bytes report `tar-content-mismatch`. This does not replace testing the exact Git-generated candidate archive.

This checks basic prerequisites, not workspace operation, database recovery, storage performance, or approval to deploy. Run the [operator handoff](offline-candidate-handoff.md) and the full acceptance suite separately.
