# ADR: Motes TaskLease authority and fencing boundary

Status: proposed; offline design only. No production scheduler, distributed consensus, or live side effect is implemented by this ADR.

## Context and repository inventory

The audited lab tree exposes a WorkUnit envelope validator, subject-bound delegation attenuation, canonical snapshotting, and the R04/R05/R06 laboratory components. The audited tree does not expose a Motes TaskLease authority, lease renewal/claim service, execution receipt authority, distributed scheduler, or production adapter. The public project README also states that the current scope is design/offline simulation and that the simulator does not implement production enrollment, consensus, fencing, or infrastructure adapters.

Therefore this ADR does not invent a second scheduler or claim an existing TaskLease implementation. Before runtime work, the owners of the existing Motes/Agora, Atlas, Security Fabric, and service adapters must provide their authoritative contracts and compatibility revisions. The implementation must adapt to that authority, not replace it.

## Decision

A TaskLease is an expiring, subject-bound execution reservation issued by exactly one authoritative lease owner for a WorkUnit. It is not a capability grant and does not itself authorize a domain operation. Authorization remains the intersection of current requester entitlements, agent grant, tenant/resource policy, task delegation, and adapter constraints.

The lease authority owns:
- claim serialization for one WorkUnit;
- the monotonically increasing fencing epoch for that WorkUnit;
- lease holder and expiry state;
- revocation and supersession;
- durable transition history and reconciliation references.

The WorkUnit validator owns only immutable request shape and subject consistency. It must not mint, renew, or revoke leases.

## Versioned contract sketch

The proposed v1 record contains:
- `schema_version`;
- `lease_id`, `work_unit_id`, `tenant_id`;
- `requester_principal_id`, `identity_revision`;
- `agent_passport_id`, `agent_passport_revision`;
- `policy_revision`;
- `holder_id`;
- `fencing_epoch` (positive safe integer, monotonically increasing per WorkUnit);
- `issued_at`, `expires_at`;
- `state` and an idempotency/transition identifier.

All identifiers are bounded, non-empty strings. Revisions and epochs are positive safe integers. Times are supplied by an injected authoritative clock and must be finite with `expires_at > issued_at`. The contract is provisional until reconciled with the existing Motes/Agora schemas.

## State and transition rules

1. **Claim:** atomically succeeds only when no unexpired, non-revoked lease exists. A successful new claim increments the WorkUnit fencing epoch and records the exact subject and policy revision.
2. **Renew:** only the current holder may renew the current epoch before expiry. Renewal cannot change tenant, requester, agent passport, policy revision, or holder. An expired lease cannot be resurrected.
3. **Expire:** expiry makes the lease unusable for new work. A later claim receives a strictly greater epoch.
4. **Revoke:** revocation is an authoritative transition that advances or invalidates the epoch before another holder can act. A local cancellation signal is advisory, not the fence.
5. **Release:** release is accepted only from the current holder and epoch; stale releases are rejected without changing current state.
6. **Effect boundary:** every adapter that can mutate authoritative state must validate the current fencing epoch at the effect boundary. Checking only when a worker starts is insufficient. A stale worker must be unable to commit after a newer claim or revocation.
7. **Uncertain outcome:** never blindly replay a non-idempotent effect. Reconcile by operation/idempotency key and authoritative service receipt. Lease expiry does not prove that a previous worker stopped.

## Failure behavior

- Concurrent claims: exactly one winner for a given current epoch.
- Stale holder/epoch: deny before any side effect.
- Stale policy or identity revision: deny and require a newly authorized WorkUnit.
- Clock unavailable or invalid: fail closed for claim/renew/expiry decisions; do not substitute worker wall-clock time.
- Lease authority unavailable: existing domain services continue independently; no new lease is issued.
- Lost acknowledgement: query authoritative transition/effect receipt; do not infer success from timeout.
- Worker cancellation failure: fencing at the adapter remains the safety mechanism.

## Acceptance matrix before runtime promotion

| Scenario | Required result |
| --- | --- |
| Two simultaneous claims | One winner; one conflict |
| Re-claim after expiry | New epoch strictly greater than prior epoch |
| Renew after expiry | Denied; no resurrection |
| Old holder after re-claim | Adapter rejects stale epoch before mutation |
| Old holder after revoke | Adapter rejects even if worker ignores cancellation |
| Release with stale epoch | Denied; current lease unchanged |
| Cross-tenant or wrong-principal lease | Denied |
| Wrong/stale AgentPassport revision | Denied |
| Stale policy revision | Denied and re-authorized |
| Crash before effect | Safe retry under new epoch |
| Crash after effect before receipt | Reconcile by idempotency key/receipt; no duplicate effect |
| Lease authority/provider outage | No new lease; domain service remains independently usable |

Tests must include positive, negative, stale, concurrent, crash/recovery and adapter-boundary cases. The clock, persistence and effect adapter are injected authorities, not hidden globals.

## Compatibility and migration

No active production contract is changed by this ADR. Before implementation:
1. inventory and pin the existing Motes/Agora TaskLease and receipt schemas, if present outside this repository;
2. document their owner, version, storage authority, transaction guarantees, and supported consumers;
3. map this sketch to the existing contract or revise the ADR;
4. define a versioned migration and rollback plan;
5. implement only in the isolated lab until independent acceptance and owner authorization.

## Non-goals

This ADR does not implement consensus, distributed locking, a production worker, credentials, infrastructure control, or real external effects. It does not claim that a monotonically increasing integer alone provides fencing: the authoritative adapter must enforce it atomically with the effect.

## Additional safety invariants for runtime design

The v1 sketch must be interpreted with the following constraints before any implementation is promoted:

- **No epoch reuse:** a WorkUnit identity is never recycled with its old epoch namespace. If identifiers can be recreated, the authority must include a non-reusable generation identifier in the fencing key. Epoch exhaustion or storage corruption fails closed; wraparound, truncation and reset are forbidden.
- **Bounded lease duration:** the authority applies a configured maximum TTL to every claim and renewal. Callers cannot select or extend beyond that bound. The bound is policy-owned and versioned; this ADR intentionally does not invent a project-wide duration.
- **Revocation is a serialized transition:** revocation must atomically supersede the current lease generation before a later claim can become valid. “Advance or invalidate” is not an implementation choice left to an adapter: the authoritative state machine must define one unambiguous transition and retain the previous epoch as stale.
- **Atomic effect fencing:** checking an epoch and then performing an effect in two unrelated transactions is not fencing. The resource authority must compare the current generation/epoch and commit the protected mutation in one atomic transaction, or expose an equivalent conditional-write primitive. If a downstream system cannot enforce that property, the adapter must not claim fenced execution or perform that protected effect.
- **Clock rollback:** expiry decisions use the lease authority's monotonic/ordered time source or a persisted clock discipline contract. A wall-clock rollback must not extend a lease or resurrect an expired one. Clock uncertainty fails closed for new claims and renewals.
- **Receipt identity:** idempotency keys are scoped to tenant, WorkUnit generation, operation and fencing epoch. A receipt from an older epoch cannot satisfy a newer operation, and a timeout is reconciled against the authoritative receipt owner.

Add these cases to the runtime acceptance matrix:

| Scenario | Required result |
| --- | --- |
| Epoch reaches representable maximum | Claim/revoke fails closed; no wrap or reuse |
| WorkUnit identifier is recreated | New non-reusable generation namespace; old epoch rejected |
| Renewal exceeds configured maximum TTL | Denied without changing current lease |
| Revocation races with claim | One serialized winner; no interval where both epochs are current |
| Epoch check succeeds but effect transaction loses race | Conditional mutation fails; no side effect |
| Downstream adapter cannot atomically enforce fencing | Protected effect is unavailable, not best-effort |
| Clock moves backwards or becomes uncertain | No lease resurrection or extension |
| Receipt belongs to a prior epoch | Rejected for the current operation |

These are design constraints, not evidence that any current adapter satisfies them.


## Terminal fencing when an epoch is exhausted

Revocation has one normal transition: the authority atomically marks the current lease revoked and advances the WorkUnit fencing epoch before any later claim can succeed. The old epoch is stale immediately; cancellation delivery is not part of the safety proof.

The maximum representable epoch is a terminal boundary, not a value that may wrap or be reset. If the current epoch is already at that maximum, the authority must atomically place the WorkUnit generation in a durable `fencing_exhausted` state. Every effect adapter must reject all leases for that generation when it evaluates the same authoritative state used by its atomic compare-and-effect operation. Claims, renewals, releases and protected effects remain unavailable for that generation. Recovery requires a newly allocated, non-reusable WorkUnit generation namespace; copying the old identity with epoch one is forbidden.

If the authority cannot durably record the terminal state, or an adapter cannot observe and enforce it atomically with the effect, revocation is not reported as complete and protected effects fail closed. An asynchronous cancellation message, local cache invalidation or worker acknowledgement cannot substitute for the authoritative transition.

| Boundary case | Required result |
| --- | --- |
| Revoke below maximum epoch | Atomically mark revoked and advance epoch; stale effects fail |
| Revoke at maximum epoch | Atomically mark generation fencing-exhausted; all effects for it fail |
| Persist terminal state fails | No success response; authority unavailable; protected effects denied |
| Adapter cannot atomically observe generation state | Adapter cannot perform the protected effect |
| Recovery after exhaustion | New non-reusable generation namespace; no epoch reset under old identity |

This terminal state is a contract requirement only. Its representation and transaction mechanism must be reconciled with the authoritative Motes/Agora owner before implementation.
