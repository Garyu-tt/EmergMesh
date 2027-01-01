# Motes effect reservation state machine

Status: synthetic lab implementation contract. This document does not authorize
production dispatch, distributed fencing, or exactly-once effects.

## Reservation record

A reservation is a separate record from TaskLease. Its immutable identity is:

- tenant ID and WorkUnit ID;
- capability request ID and idempotency key;
- destination and argument digest;
- policy revision and approval digest;
- a monotonically increasing reservation revision.

Its mutable fields are state, finite transition budget, claimant, dispatch intent,
verified receipt reference, and reconciliation evidence. The service-owned R06
outbox remains authoritative for dispatch and receipt state.

## State transitions

| Current state | Operation | Next state | Required evidence |
|---|---|---|---|
| absent | reserve | reserved | atomic outbox intent + budget |
| reserved | authorize and dispatch | dispatching | fresh capability decision |
| reserved | revoke before dispatch | refused | revocation revision |
| dispatching | response lost / worker crash | uncertain | durable dispatch intent |
| dispatching | verified no effect | no_effect | independent verifier result |
| dispatching / uncertain | verified effect | effect_confirmed | service receipt bound to identity |
| uncertain | reconcile | no_effect / effect_confirmed | verifier result for same event |
| no_effect | retry | reserved | new bounded reservation; same idempotency identity |
| effect_confirmed | project outcome | completed | receipt reference |

A lease expiry is not a state transition that proves no effect. It cannot release
a reservation in dispatching or uncertain.

## Budget rules

The budget is an integer owned by the reservation store, not derived from the
TaskLease stateRevision. At reserve time compute the required post-dispatch
steps from the fixed protocol version. Reject zero, negative, unbounded, or
unknown protocol budgets.

A transition consumes one unit only in the same durable transaction that
persists its new state and evidence. A failed transaction consumes nothing.
Unrelated lease renewal, cancellation, retry bookkeeping, and reconciliation
must not consume another reservation's units.

The reservation must retain enough capacity to record both a verified receipt
and the final outcome projection. If the required budget cannot be reserved
atomically with the outbox intent, dispatch is not emitted.

## Crash and retry invariants

1. Reserve and outbox intent are one atomic commit.
2. Dispatch requires a fresh authorization check after reservation.
3. Revocation before dispatch prevents dispatch and releases only the
   undispatched reservation in the same transaction.
4. After dispatch, timeout and crash produce uncertain, never no_effect.
5. An uncertain event is not redispatched until independently reconciled.
6. Receipt verification binds the exact event, tenant, claimant, destination
   digest, policy revision, and idempotency key.
7. A duplicate receipt or replay cannot consume budget twice.
8. TaskLease projection failure cannot delete the service receipt or outbox row.
9. Reopening the store revalidates the complete reservation/outbox linkage and
   fails closed on missing, duplicated, mismatched, or overdrawn records.

## Required tests

Use deterministic fake services and synthetic tenants. The minimum acceptance
matrix is:

| Scenario | Expected durable reservation | Dispatch count | Required assertion |
|---|---|---:|---|
| Reserve transaction fails | absent | 0 | No outbox intent or budget debit survives |
| Competing reserve for the same idempotency identity | one reserved record | 0 | Exactly one claimant wins; the loser cannot dispatch |
| Same idempotency key in different tenants | two independent reserved records | 0 | Tenant is part of the uniqueness scope; neither tenant can observe, claim, or reconcile the other's reservation |
| Revocation before dispatch | refused | 0 | Revocation and release commit atomically |
| Crash after reserve, before dispatch | reserved | 0 | Reopen can resume authorization without inventing an effect |
| Dispatch response is lost | uncertain | 1 | Reopen does not infer no-effect or redispatch |
| Receipt is duplicated | effect_confirmed | 1 | Replaying the same receipt does not consume budget twice |
| Receipt identity or digest mismatches | uncertain | 1 | Receipt is rejected and retained for investigation |
| Verified no-effect reconciliation | no_effect | 1 | Retry requires a new reservation and fresh authorization |
| TaskLease revision is exhausted after verified effect | effect_confirmed | 1 | Receipt remains authoritative; projection failure cannot erase it |
| Budget is exhausted before a required transition | prior durable state | unchanged | Transition fails closed without partial evidence |

For cross-tenant cases, use identical WorkUnit, capability request, and idempotency-key strings with distinct tenant IDs; assert separate durable identities and no cross-tenant reads or writes.

For every row, assert the reservation revision and remaining budget, the
outbox/receipt linkage, and the complete durable state after closing and
reopening the store. Inject a crash immediately before and after each durable
commit boundary. Use a deterministic fake dispatcher that records every
dispatch attempt, so a zero-dispatch expectation is observable rather than
inferred from the reservation record.

No test in this lab is evidence of multi-host atomicity or production readiness.
