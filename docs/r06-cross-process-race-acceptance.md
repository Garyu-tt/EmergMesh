# R06 cross-process SQLite race acceptance

This document turns issue #25 into a bounded, reproducible acceptance contract. It is test-only: no schema, runtime, policy, CI, deployment, or production behavior changes are authorized by this plan.

## Scope

Use a temporary SQLite database and two independently spawned native Node.js child processes. Keep the existing two-connection, single-process tests; they do not establish process-level contention.

The harness must use a readiness barrier rather than sleeps:

1. Parent creates and initializes the fixture database, closes its setup handle, and starts both children.
2. Each child opens its own database connection, reports `ready`, then waits for the parent's common `release` message.
3. Parent releases both children only after both are ready.
4. Each child attempts exactly one bounded operation and reports a structured result.
5. Parent waits with a finite timeout, terminates stuck children, collects exit codes, and removes the fixture and sidecar files in a finally path.

Do not assert that the OS scheduler guarantees overlapping lock attempts. Assert the durable invariants regardless of which process wins.

## Required race cases

### Distinct commands at one expected revision

Both children submit different command IDs against the same expected revision.

- At most one transition may commit.
- The loser must return the repository's documented stale-revision/conflict result.
- The final revision advances once, not twice.
- The journal and outbox contain only the winning transition.

### Same-ID concurrent replay

Both children submit the same command identity and fingerprint.

- Exactly one durable journal entry exists for that identity.
- Exactly one corresponding outbox entry exists.
- The loser receives the documented replay/conflict result; it must not create a second effect.
- A same-ID/different-fingerprint request must be rejected as an identity conflict.

### Delivery claim race

Two children attempt to claim the same pending delivery.

- No more than one live claim is granted for the same delivery generation.
- The durable claim token/owner must identify the winner.
- The loser must not mark the delivery complete or fabricate a receipt.
- After the legitimate claim is released or expires under the existing contract, a later claim may proceed.

## Harness reliability

- Use child-process IPC messages with explicit message types and validated payloads.
- Include child PID and case ID in diagnostic output, but never secrets or production data.
- Apply per-child and whole-test deadlines; ensure all children are reaped.
- Capture stderr and exit status on failure.
- Use unique temporary directories and clean database, WAL, and SHM files.
- Do not use fixed sleeps as synchronization.
- Do not assert distributed exactly-once semantics; these tests establish local SQLite serialization and durable uniqueness only.

## Acceptance evidence

For each case, retain the initial revision, child outcomes, final revision, journal count, outbox count, claim owner/token state, and cleanup outcome. Run the focused test repeatedly and then the repository's normal offline acceptance on the exact commit. A green test does not authorize deployment or a protected merge.

## Non-goals

No production database, remote worker, network partition, provider side effect, schema migration, or deployment is involved. No test may claim that a SQLite transaction alone proves exactly-once execution of an external effect.
