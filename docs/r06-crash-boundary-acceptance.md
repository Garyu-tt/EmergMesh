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
