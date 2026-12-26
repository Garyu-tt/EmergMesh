# Motes TaskLease state machine R01

Status: proposed simulator contract. This document does not authorize production execution, infrastructure changes, or external effects.

## Authority and identity

A lease is a temporary execution claim over one immutable WorkUnit attempt. It is not an identity credential and never grants capabilities by itself. The authority decision remains the intersection of current requester entitlements, the agent passport, tenant/resource policy, the task's explicit delegation, and runtime constraints.

The lease record binds:

- `work_unit_id` and immutable WorkUnit digest;
- `tenant_id`, `agent_passport_id`, and passport revision;
- `grant_id` and policy revision;
- `attempt`, opaque `lease_id`, `holder_id`, and monotonically increasing `fencing_token`;
- `issued_at`, `expires_at`, and the server-side state revision.

No caller-supplied timestamp, holder identity, or fencing token is authoritative. The lease service allocates these values.

## State machine

Allowed transitions are deliberately narrow:

| From | To | Preconditions |
|---|---|---|
| queued | leased | current authorization; no live lease; attempt budget remains |
| leased | running | exact lease ID and fencing token; lease not expired; WorkUnit digest unchanged |
| running | succeeded | matching live fence; verified service receipt for every required effect |
| running | retry_wait | matching live fence; retry policy permits; outcome classified as retryable |
| retry_wait | leased | backoff elapsed; fresh authorization; new attempt and strictly greater fence |
| queued / leased / running / retry_wait | cancelled | authorized cancellation; state revision matches |
| leased / running | expired | lease deadline passed; expiry committed by authority service |
| expired | retry_wait | uncertainty reconciliation completed and retry policy permits |
| any non-terminal | denied | current policy denies execution or authority was revoked |

Terminal states are `succeeded`, `failed`, `cancelled`, and `denied`. Terminal states never transition back to executable states. A new user request creates a new WorkUnit; it does not reopen a terminal record.

## Fencing and atomicity

Every successful lease acquisition or reacquisition increments a per-WorkUnit fencing counter in the same atomic transaction that records the holder and expiry. All worker-originated writes carry the complete tuple:

`(work_unit_id, digest, lease_id, fencing_token, state_revision)`.

The authority service rejects a write unless every field matches the current record and the lease is unexpired at the transaction's authoritative clock. A worker with an old token cannot renew, publish progress, commit a receipt, or change terminal state. Comparing only worker ID or lease ID is insufficient.

Lease renewal is compare-and-swap on the current fencing token and state revision. Renewal cannot extend beyond the WorkUnit deadline, grant expiry, or current policy deadline. A renewal never changes the WorkUnit digest or authority scope.

## Effects, retries, and uncertainty

External effects require a stable idempotency key derived from the WorkUnit and capability request, not from the attempt number. The service adapter must persist an intent before dispatch and a receipt after observing the provider result. On timeout or worker loss, the state becomes uncertain; it must be reconciled against the authoritative service before another dispatch.

A retry receives a new attempt and fencing token but reuses the same effect idempotency key. If the downstream service cannot provide idempotent execution or queryable receipts, the operation is not automatically retried after an ambiguous outcome; it moves to an operator/user resolution state without claiming success.

## Cancellation and revocation

Cancellation and permission revocation are serialized with lease writes. Once the authority service commits cancellation/revocation, subsequent writes under the old state revision or fence are rejected. Cancellation does not imply that an already-dispatched external effect was rolled back. The result must be reconciled and reported truthfully.

The service re-evaluates current authorization at lease acquisition, start, renewal, and immediately before each capability effect. Revocation invalidates queued work and all future effects of active workers. Previously completed effects remain auditable and are not silently erased.

## Required deterministic tests

1. Two workers racing to acquire one queued WorkUnit: exactly one lease succeeds.
2. Reacquisition after expiry increments the fence; the previous holder cannot publish progress or receipts.
3. Renewal with stale state revision, wrong digest, wrong lease ID, or expired deadline is rejected without mutation.
4. A grant or passport revision change between queueing and acquisition denies the lease.
5. Revocation racing an effect: whichever transaction commits first defines the outcome; no later stale-fence write is accepted.
6. Worker crash after dispatch but before receipt: reconciliation occurs before retry; the idempotency key remains stable across attempts.
7. Cancellation racing completion: one terminal transition wins atomically; no terminal state is reopened.
8. Clock boundary tests use an injected authoritative clock and cover exactly-at-expiry behavior.
9. Cross-tenant identifiers with equal resource IDs never share a lease or idempotency namespace.
10. Audit events contain actor, WorkUnit digest, transition, fence, policy revision, decision and receipt reference, but no secret or sensitive payload.

## Implementation boundary

The first implementation must be a deterministic in-memory simulator with an injected clock and an atomic transition primitive. It must not call provider APIs, start workers, access real user data, or modify production scheduling. Persistence, distributed locking and adapter integration are separate acceptance stages after the simulator's race and fencing tests pass.
