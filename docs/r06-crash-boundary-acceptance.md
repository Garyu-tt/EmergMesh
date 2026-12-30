# R06 crash-boundary acceptance matrix

Status: proposed lab acceptance contract. This document does not establish production readiness or exactly-once external effects.

The R06 store records a durable reservation before a consumer may attempt an external effect. A reservation with an unknown outcome is a reconciliation state, not permission to retry. The external authority remains the only source that can establish whether an effect happened.

## Required fault-injection points

Run each case against a disposable synthetic database. Record the exact commit, Node and SQLite versions, fault point, process exit status, database digest before/after, and the reopened state. Do not reuse a database after an unexpected result.

| Fault point | Expected durable state after reopen | Permitted next action |
| --- | --- | --- |
| Before reservation transaction begins | No claim; event remains pending | A fresh reservation may be requested |
| During reservation transaction, before commit | No partial claim or journal/outbox split | A fresh reservation may be requested |
| Immediately after reservation commit, before caller receives the result | Claim remains durable; outcome is unknown | Reconcile with the external authority; do not dispatch again |
| After external request is sent, before external response | Claim remains durable; outcome is unknown | Reconcile; never infer failure from timeout or missing response |
| After external success, before receipt verification | Claim remains durable; external outcome may be successful but unproven locally | Obtain independent authoritative evidence |
| During receipt verification | No delivered transition unless verification completed and the receipt transaction committed | Keep pending; retry verification only with the same evidence |
| During receipt/delivered transaction, before commit | Neither half may become visible | Reconcile from the external authority |
| Immediately after receipt/delivered commit, before caller receives success | Receipt and delivered state both remain durable | Exact same receipt may replay; different receipt is a conflict |
| During process restart/reopen validation | Invalid or contradictory state must refuse opening without repair | Preserve the original artifact and investigate offline |

## Invariants

- Journal and outbox identity, tenant, kind and revision remain paired.
- A committed receipt and delivered state appear together or not at all.
- An unresolved claim never becomes dispatch permission because time elapsed, a process disappeared or a log is missing.
- Reconciliation uses an independently authenticated external result; a caller-provided boolean is not evidence.
- Reopen validation never fabricates receipts, repairs contradictory history or silently redispatches.
- Replaying an identical operation is distinct from repeating its external side effect.

## Evidence and limits

A passing unit test or process-kill simulation is necessary but insufficient. The acceptance record must identify the exact injected crash point and prove the expected durable state after a fresh process opens the copied database. Keep the original database and WAL/SHM files intact until the evidence copy is verified.

This matrix covers a single-node laboratory SQLite prototype. It does not prove power-loss durability on every filesystem, storage-controller behavior, distributed fencing, external API idempotency, or exactly-once execution. Those require separately approved target-system experiments and independent acceptance.

## Reproducible SQLite evidence envelope

Every fault-point result must carry the following environment and storage envelope, captured before the fault and included with the evidence bundle:

- Exact source commit, Node version, process.versions.sqlite, sqlite_version(), and sqlite_source_id().
- PRAGMA journal_mode, synchronous, foreign_keys, busy_timeout, wal_autocheckpoint, application_id, and user_version.
- SQLite compile options, selected VFS, OS/kernel, filesystem and mount options, and whether the backing storage is a disposable local filesystem or a virtualized volume.
- The exact transaction boundary hook and whether it ran before or after SQLite returned from COMMIT.

The current ControlStore constructor explicitly sets busy_timeout=5000, synchronous=FULL, and foreign_keys=ON, then requires journal_mode=WAL. The expected R04/R06 laboratory profile is therefore journal_mode=WAL, synchronous=FULL, foreign_keys=ON, and busy_timeout=5000. wal_autocheckpoint is not set by this constructor and must be recorded at its observed value (or explicitly set by the harness if the experiment requires a fixed value). A test that silently runs with a different profile is not evidence for this matrix. Record the observed values rather than assuming that the requested PRAGMAs took effect.

For a process-crash case, use a child process and a synchronous marker at the named boundary, then terminate only that child. The parent must wait for process exit before inspecting the artifact. Preserve the database, -wal, and -shm files together; do not checkpoint, reopen, or otherwise normalize the original before its byte-level evidence is captured. Hash every preserved file, make a separate working copy, and perform reopen/integrity/foreign-key checks only on that copy. Record whether recovery consumed or changed WAL state.

A hook named after_commit_before_return must execute strictly after the successful COMMIT has returned and before the caller receives the result. A hook before COMMIT, inside the transaction, or after the public method returns is a different fault point and cannot stand in for it.

SIGKILL demonstrates process-crash recovery under the tested OS/VFS/storage configuration. It does not simulate sudden power removal, volatile controller-cache loss, filesystem corruption, or a torn device write. Do not relabel this evidence as power-loss durability. Any power-loss claim requires a separately authorized physical storage experiment with the exact target hardware and a recovery procedure that preserves the original media image.
