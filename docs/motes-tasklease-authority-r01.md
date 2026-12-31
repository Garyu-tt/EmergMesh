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
