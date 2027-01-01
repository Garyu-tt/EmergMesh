# Motes reservation SQLite migration acceptance

Status: proposed acceptance contract for the single-node laboratory store only.
This document does not authorize production migration or external dispatch.

## Preconditions

Before opening a write transaction, the migration runner must:

- identify the database using an exact supported schema signature, not only `user_version`;
- reject unknown, partially upgraded, or contradictory layouts without modifying them;
- enable foreign-key enforcement on the connection and verify it is active;
- establish the configured busy timeout and record the effective journal and synchronous modes;
- create a consistent backup using SQLite's online backup API (or an equivalently proven SQLite-aware procedure), including committed WAL content;
- verify the backup by opening it read-only and running the configured integrity and foreign-key checks.

Do not copy only the main database file while a WAL may contain committed pages. Do not delete, truncate, or checkpoint a live WAL as a substitute for a consistent backup.

## Transaction boundary

The migration must use one explicit writer transaction for all schema and data changes:

1. Re-read the exact source schema signature after obtaining the writer lock.
2. Validate every legacy row against the target representation before changing it.
3. Create the reservation and outbox structures and constraints.
4. Copy or transform rows using deterministic, bounded batches whose progress is part of the same transaction.
5. Validate row counts, uniqueness, tenant scope, digest representation, foreign keys, and reservation/outbox identity linkage.
6. Set the target schema version only after every validation succeeds.
7. Commit once. Any error before commit rolls back the entire migration.

The runner must not perform dispatch, receipt verification, or other external effects while migrating. Migration is a storage transformation, not an execution request.

## Failure and recovery rules

| Failure point | Required result |
|---|---|
| Backup creation or verification fails | Source remains untouched; migration does not start |
| Unsupported source schema | Fail closed; preserve source and backup |
| Invalid legacy identity or digest | Roll back; report the row category without exposing tenant data |
| Busy writer timeout | No partial schema/data change; return retryable busy status |
| Process exits before commit | SQLite recovery yields the complete old schema |
| Process exits after commit | Reopen validates the complete new schema |
| Reopen finds inconsistent reservation/outbox linkage | Refuse open; do not repair or dispatch |
| Restore is required after an external effect may have occurred | Restore only after reconciliation with the external authority |

A restored pre-migration backup is not evidence that an external effect did not happen. The recovery operator must reconcile any uncertain dispatch before allowing a consumer to claim work.

## Required acceptance tests

Use temporary databases and independent processes or connections where the behavior under test requires them.

- Exact supported v0/v1/v2 signatures migrate; unknown signatures do not.
- A malformed identity, BLOB substitution, invalid digest, unsafe integer, or duplicate uniqueness tuple aborts the entire migration.
- Two concurrent migration attempts result in one completed migration and one safely recognized already-current/busy outcome.
- A reader holding a snapshot does not cause the runner to misreport a successful backup or silently discard WAL state.
- Injected failures after each DDL/DML stage leave the source reopenable at its original version.
- A crash immediately before commit leaves the old schema; a crash after commit leaves the new schema.
- The backup opens independently and contains every committed row, including rows previously present only in WAL.
- Reopen validates foreign keys, reservation/outbox linkage, row counts, and schema version before any consumer is enabled.
- No test invokes a dispatcher; the dispatch counter remains zero throughout migration and recovery.

Record source SHA, schema signature, backup digest, migration version, test command, and result in the acceptance receipt. These tests establish only the declared SQLite laboratory behavior, not power-loss durability on every filesystem or multi-host consensus.
