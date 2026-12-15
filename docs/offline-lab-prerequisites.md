# Offline lab prerequisites

From a reviewed checkout, use the Node version recorded in [`.node-version`](../.node-version), then run:

    node tools/check-lab-prerequisites.mjs

The command accepts no arguments and checks the exact Node version, an in-memory SQLite query, and whether Git and tar report versions when invoked from Node. The Git probe initializes isolated SHA-1 and SHA-256 object databases, verifies their format, writes a synthetic blob, checks its expected digest and reads the exact bytes back. The pin must be a regular file with canonical decimal version components and no more than 4096 bytes; the saved-report checker applies its own stricter evidence-pin limit. It does not access existing SQLite files, install anything, use credentials, or contact a network. If it exits 1, look for the check with `ok: false`; resolve it and repeat. An unreadable or invalid version pin is reported as a failed Node check (`pin-unreadable` or `pin-invalid`) with exit 1, while the other checks still run. Exit 2 means the command was used with arguments. The existing Windows/Linux acceptance workflow uses the same pin.

Each Git/tar version or Git object-operation probe has a five-second timeout with forced termination of the direct child, reported as `ETIMEDOUT`. This is not a process-tree cleanup guarantee. A probe terminated by a signal reports `signal-<name>` (unless a more specific spawn error such as `ETIMEDOUT` is available); a nonzero exit reports `exit-<code>`. Excessive output is bounded and reported as `ENOBUFS`, and empty version output is rejected. Other prerequisite checks still run.

This checks basic prerequisites, not workspace operation, database recovery, storage performance, or approval to deploy. Run the [operator handoff](offline-candidate-handoff.md) and the full acceptance suite separately.
