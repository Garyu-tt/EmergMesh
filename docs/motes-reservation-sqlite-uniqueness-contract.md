# Motes reservation SQLite uniqueness contract

Status: proposed single-node lab schema contract. This document does not claim that a reservation store or production dispatcher exists.

## Canonical identity

A reservation lookup key is the tuple:

`(tenant_id, work_unit_id, capability_request_id, idempotency_key)`.

All four fields are nonempty, well-formed text values compared with SQLite's binary collation. The tenant is part of the key, not a filter applied after a global lookup. The request digest covers destination, canonical arguments, policy revision, approval digest, and protocol version.

For an existing tuple, an equal request digest is an idempotent replay of the existing reservation. A different digest is an `id_conflict`; it must never create a second reservation or mutate the original. The same tuple of non-tenant fields under a different tenant is a distinct reservation identity.

## Required durable constraints

The lab implementation should use a dedicated reservation table rather than overloading `operations.id` or `delivery_receipts.id`:

```sql
CREATE TABLE effect_reservations (
  reservation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL COLLATE BINARY,
  work_unit_id TEXT NOT NULL COLLATE BINARY,
  capability_request_id TEXT NOT NULL COLLATE BINARY,
  idempotency_key TEXT NOT NULL COLLATE BINARY,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64
    AND request_digest NOT GLOB '*[^0-9a-f]*'),
  policy_revision INTEGER NOT NULL CHECK(policy_revision>=0),
  protocol_version INTEGER NOT NULL CHECK(protocol_version>0),
  state TEXT NOT NULL CHECK(state IN
    ('reserved','dispatching','uncertain','no_effect','effect_confirmed','completed','refused')),
  remaining_budget INTEGER NOT NULL CHECK(remaining_budget>=0),
  revision INTEGER NOT NULL CHECK(revision>0),
  UNIQUE(tenant_id, work_unit_id, capability_request_id, idempotency_key)
);
```

The actual migration must additionally reject empty identities, embedded NUL, malformed Unicode, BLOB substitutions, and unsafe integer values before accepting persisted records. A CHECK constraint alone is not the open-time integrity gate.

The outbox intent must reference `reservation_id` and carry the same tenant, protocol version, and immutable request digest. Foreign keys and a transactional cross-table consistency check are required on reopen. A reservation without its outbox intent, or an intent with mismatched identity, is an invalid durable state; do not repair it by inventing an event.

## Transaction protocol

1. Validate and canonicalize the caller-independent request before opening the write transaction.
2. Start `BEGIN IMMEDIATE` on the single-node SQLite authority.
3. Query by the complete four-column uniqueness tuple.
4. If found, compare the request digest and return replay or `id_conflict` without dispatch.
5. If absent, insert the reservation and its outbox intent, including the finite transition budget, in the same transaction.
6. Commit before reporting successful reservation. No external effect is emitted in this transaction.
7. A separate trusted dispatcher rechecks current capability authority immediately before dispatch and records the dispatch boundary durably.

The SQLite writer lock serializes local claimants only. It is not distributed fencing, multi-host consensus, or exactly-once external execution. A future multi-host implementation requires a separately reviewed authority and migration design; it must not replicate SQLite files.

## Acceptance matrix

| Case | Required result |
|---|---|
| Same tenant and same tuple, same digest, concurrent callers | Exactly one durable row; all successful callers observe the same reservation ID; one outbox intent |
| Same tenant and same tuple, different digest | One original row; loser receives `id_conflict`; no second intent |
| Different tenants, same remaining tuple fields and digest | Two distinct reservation IDs and two tenant-scoped intents |
| Different tenants attempt cross-read or cross-claim | Refused before returning or changing another tenant's row |
| Crash before transaction commit | Neither reservation nor intent survives |
| Crash after commit, before dispatch | Reservation and intent both survive; dispatch count remains zero |
| Reopen finds missing/mismatched intent | Open fails closed; no automatic repair or dispatch |

Concurrency tests must use two independent SQLite connections and a deterministic barrier. Assert row counts, returned identities, tenant predicates, outbox linkage, and dispatch counter after close/reopen. The tests establish only single-process/single-node SQLite behavior.

## Migration and rollback

This is a proposed schema addition, not an instruction to edit the existing R04/R06 schema in place without a versioned migration. Before implementation, define the next application schema version, exact old-schema recognition, WAL-aware backup, migration transaction, rollback artifact, and tests for malformed legacy rows. Keep existing journal and delivery-receipt semantics unchanged. Do not route production effects through this lab prototype.
