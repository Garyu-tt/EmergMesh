# R06 outbox reservation and receipt

Internal lab-only control-store API. It launches no network request and does
not dispatch external effects. A trusted consumer calls reserveDelivery with
the exact outbox event (id, tenant, kind and revision) and its authenticated
consumer ID. The caller identity and policy must come from the trusted host,
never from an external request body.

- reserved: a new durable claim, committed before the caller is notified;
- reconcile: a claim already exists and its external outcome is unknown,
  including a process dying after recording the claim or a lost response;
- delivered: no new execution should be attempted.

There is no timeout that grants permission to rerun. Reconciliation must use
independent authoritative evidence, not process liveness or a missing log.
finishDelivery binds the claimant and full event identity to a receipt digest.
A configured, synchronous, trusted verifier must confirm it independently;
no verifier is provided here, and errors or rejection leave the event pending.
The receipt and delivered flag commit together. Repeating the same receipt
returns replay; a different receipt after delivery is a conflict. Historical
delivered rows stay closed without claiming that they have a receipt.

Schema v2 adds the receipt table. v0/v1 upgrade only from exact checked
layouts. Follow the WAL-aware backup procedure before upgrade. Do not restore
a pre-effect checkpoint as a dispatch source; reconcile with the external
authority first. Real adapter verification, expiry, takeover policy and
outer dispatch protocol are not implemented. Do not deploy or equate these
tests with exactly-once external execution.

## Reopen consistency gate

Existing v0/v1/v2 lab databases are checked inside the bootstrap writer transaction before version changes or WAL configuration. Journal and outbox must have matching IDs, tenant, kind and revision; foreign references and contradictory receipt/delivery pairs are refused. A historical delivered row without a receipt remains closed. A pending row with an unresolved claim remains pending and must be reconciled. No automatic repair, receipt fabrication or redispatch is permitted. Refusal leaves the database unchanged by the migration; preserve the original artifact, investigate offline and use a verified recovery copy if needed. This is a consistency tripwire, not a complete corruption or external-effect proof. Full-table validation at open is appropriate for this lab; measure cost and define operational bounds before production use. No schema or protocol version change; code rollback is a revert, not an instruction to open a known inconsistent database.

Durable operation replay results must be SQLite TEXT containing a valid JSON object whose decoded own `ok` field is JSON `true`, using the same parser as replay. Malformed JSON, raw NUL, BLOB values and missing or unsuccessful decoded outcomes refuse opening with `invalid_operation_result` before legacy migration. New writes already enforce successful canonical results via #83. The reopen gate streams one result at a time; it does not authenticate result contents, enforce canonical bytes or recompute past effects. No automatic repair is attempted; preserve a refused database and recover from verified evidence.

Stored receipt consumer identities must be nonempty SQLite TEXT without raw NUL and satisfy the writer's 128 UTF-16 code-unit bound. Reopening a v2 database with an invalid claimant fails with `invalid_delivery_receipt_consumer` before migration or WAL setup. This prevents a raw NUL suffix from disappearing at the Node SQLite boundary and incorrectly matching a different claimant. This check applies to both pending claims and completed receipts; it does not authenticate historical identity, validate every possible on-disk encoding defect, or repair records. Preserve the original and investigate offline.

The append-only lab journal must also contain exactly one integer revision for every number from 1 through the control-state revision (empty at revision zero). Matching outbox rows alone do not prove that history is complete. A gap, future revision, fractional revision, or lost journal/outbox pair refuses opening with `invalid_journal_revision`, including before legacy migration. There is no journal pruning in this schema; any future retention design must explicitly change this invariant. This check does not authenticate historical payloads or prove that a matching state was computed correctly.

Matching journal and outbox records must also use nonempty SQLite TEXT identities without raw NUL. The operation ID, tenant and kind follow the producer's 128 UTF-16 code-unit limit; actor identity follows the producer's nonempty well-formed string contract without that length cap. Malformed operation identities refuse reopening with `invalid_operation_identity`, before legacy migration. This does not authenticate historical identities or repair corrupt records.

Persisted command fingerprints must be SQLite TEXT containing exactly 64 lowercase ASCII hexadecimal characters, matching the SHA-256 writer format. Raw NUL suffixes are rejected before Node SQLite can truncate them into an apparently matching replay fingerprint. Malformed fingerprints fail opening with `invalid_operation_fingerprint` before migration or WAL setup, including v0/v1. This validates representation only: it does not recompute or authenticate historical command contents, and does not repair a refused database.

Persisted control state and replay results must also decode to finite JSON numbers. Exponent overflow such as `1e400` is syntactically valid JSON but becomes JavaScript infinity, which the canonical writer cannot emit. Reject it at open (including before legacy migration), using `invalid_control_state` or `invalid_operation_result` respectively. Finite exponents remain supported. This does not establish historical payload authenticity.

The open-time finite-number scan uses an explicit work stack after ordinary JSON parsing, rather than a recursive reviver. This avoids rejecting deeply nested finite persisted values solely because of the reviver's stack limit; it does not remove depth limits in the canonical writer or other operations.

Reopen validation also reads the original SQLite TEXT bytes for control state, replay results, operation identities and receipt claimants. It strictly decodes using the database's declared UTF-8 or UTF-16 encoding before validating the values. Invalid sequences must not silently become replacement characters or different identifiers in Node's SQLite binding; genuine Unicode replacement characters, BOM characters in identities and astral characters remain valid. Refusal occurs before migration or WAL setup and does not repair or authenticate historical data. This adds decoding work to the existing open-time scans; performance impact has not been measured.


## Consumer identity and reconciliation

The consumer value is a stable logical consumer identity, not a per-process
worker name. Multiple replicas may reserve or inspect the same pending event:
a second reservation returns reconcile rather than creating another claim.
That result does not transfer ownership. Only the consumer identity recorded
in the durable claim may finish the delivery; a different identity is refused.
Deployments that restart or replace workers must preserve the logical consumer
identity for the same delivery stream. Use a new identity only for a distinct
consumer stream, not merely for a new process instance.
