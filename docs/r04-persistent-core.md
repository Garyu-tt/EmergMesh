# R04 persistent control core

Status: first storage prototype, not installed on infrastructure.

Core uses Node 22 built-in SQLite as a single-node lab backend, WAL and synchronous FULL. No external service or npm dependency required. Tables: singleton control state (revision, JSON payload), command journal (ID, actor, tenant, capability, hashed canonical request, result, revision), transactional outbox (event ID, tenant, capability, revision, delivery state). BEGIN IMMEDIATE serializes writes; revision check prevents stale plans. State, operation and outbox commit in one transaction. Explicit trusted internal policy and pure transition functions; authorize before reading replay result. Retry same operation ID and identical semantic parameters; expected revision may differ for replay. No caller-supplied executable code at network boundary.

Test suite exercises close/reopen, stale revisions across two connections, authorization before replay, ID conflict, exception rollback, fencing evidence rejection, outbox acknowledgement persistence, and actual SIGKILL of a child process before/after COMMIT followed by reopening database. Synthetic workspaces only; test handlers do not verify real identity or fencing. No live adapters.

SQLite is a local authority prototype, not a distributed database or network filesystem backend. Do not copy a live DB file without WAL-aware backup. Production local store needs schema migration, permissions, encrypted backup, integrity/recovery checks, bounded retention, secure secret references, trusted evidence, per-tenant API, durable inbox and independent effect reconciliation. Global ownership needs actual distributed coordination; do not replicate SQLite files as consensus. Test abrupt power loss on real storage separately. Integrating full R03 facade into trusted command routing is next; current tests use minimal workspace transitions, not all modules. Node SQLite is experimental in selected runtime. Reevaluate runtime patch version and production database before pilot.

## Schema identity and upgrade

The only writable format is SQLite application ID `0x454d4347` (EMCG) and
`user_version=2`. An unversioned database is either empty or must match the
original three-table R04 schema exactly. A branded v1 database must match
the same three-table layout before adding the delivery receipt table. Migration takes a SQLite writer lock,
checks the schema, singleton state and foreign-key references, and stamps both
header fields in one transaction without rewriting the domain rows. Wrong
application ID, newer version, unexpected objects and incomplete state stop
opening. The header marker identifies the format; it is not authentication
and must not be used as a trust boundary. Unknown files are not auto-repaired.

Use a local filesystem with working WAL support. Before upgrade, stop all
writers (including older binaries) and take and verify a WAL-aware SQLite
backup. Test migration on the backup copy; compare revision, operation replay,
and pending and delivered outbox entries. If rollback is required, stop
writers, preserve the failed database separately, and restore the verified
pre-upgrade backup with the matching older code. Do not merely clear the
version markers: older binaries do not implement the format gate. Physical
power-loss, backup tooling, and distributed fencing remain out of scope.
