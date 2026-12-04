# Synthetic SQLite recovery drill using the R05 gateway

Run `node tools/verify-lab-recovery.mjs` from this checkout (Node 22.16.0 in CI). The drill takes no arguments. It constructs two artificial workspaces in its own temporary directory and removes only that directory. It does not contact a provider, require credentials or read an existing database.

1. After truncating a fresh WAL, commit an approved logical workspace freeze and prove that live WAL frames exist. Record an unresolved synthetic delivery reservation. Export a snapshot using SQLite's [VACUUM INTO](https://sqlite.org/lang_vacuum.html#vacuuminto).
2. Check integrity, foreign keys and exact operation/outbox evidence in the artifact. Commit a second change on the source after backup to prove it is not carried into the snapshot.
3. Close the source, move its entire directory away and prove its original path is absent. Restore the standalone artifact in a fresh directory. Test the scoped read boundary and cross-tenant denial. Confirm the restored reservation requires reconciliation rather than granting a second dispatch.
4. Replay the same request and confirm exact state, operation journal and outbox accounting remain unchanged. Exit nonzero on any missing evidence.

This is a lab recovery drill, not an operator command for live databases. No encrypted or independently hosted backups, key recovery, remote failover, storage power-loss resilience, production rollback, RPO or RTO are verified. A recovery drill pass does not lift the deployment gate.
