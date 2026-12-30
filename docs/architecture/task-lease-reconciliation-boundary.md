# TaskLease reconciliation boundary

Status: proposed lab contract; not production authorization.

## Scope

This note records the safety boundary exercised by the TaskLease simulator's
`reconcileRetry()`. It does not promote simulator code into a production
module and does not claim that the complete TaskLease lifecycle is production
ready.

## Authority and ordering

A reconciliation request may change an expired WorkUnit only when its expected
revision still matches. For `effect_confirmed`, the receipt is copied into a
plain, canonical data record before policy evaluation. Accessors, arrays,
custom prototypes, unexpected own keys, non-canonical identifiers and revoked
or hostile Proxies are rejected without invoking caller-controlled getters.

The reconciliation policy is injected code and must be treated as re-entrant.
The implementation snapshots `stateRevision` immediately before invoking the
policy. After the callback returns, it must verify both the revision and the
`expired` state before applying either an allow or deny decision. A callback
that changes the WorkUnit owns that nested transition; the outer operation
returns `stale_or_not_expired` and must not overwrite it.

## Required invariants

- Invalid or untrusted receipt input causes no authorization call, receipt
  insertion, state transition or revision increment.
- A policy denial causes no receipt insertion and no state transition.
- A nested transition invalidates the outer policy decision, including when
  the callback subsequently throws.
- A confirmed effect is recorded at most once for the
  `(workUnitId, capabilityRequestId)` idempotency identity.
- A successful confirmed-effect reconciliation leaves the WorkUnit
  `succeeded` with exactly one matching receipt.
- A retry is allowed only when explicitly permitted, attempts remain and the
  deadline has not elapsed.
- No simulator fixture or evidence is imported by production modules.

## Regression matrix

| Boundary | Required observation |
| --- | --- |
| Accessor receipt | Rejected before getter and authorization |
| Data-only Proxy with throwing get trap | Accepted without invoking get; one receipt committed |
| Revoked Proxy | Rejected without throw or mutation |
| Throwing getPrototypeOf trap | Rejected without throw or mutation |
| Throwing ownKeys trap | Rejected without throw or mutation |
| Throwing property-descriptor trap | Rejected without throw or mutation |
| Custom prototype / unexpected key | Rejected before authorization |
| Policy denial | No receipt or state mutation |
| Re-entrant retry | Outer operation fenced; nested state preserved |
| Re-entrant confirmed effect | Exactly one receipt; outer operation fenced |
| Nested transition then policy throw | Nested state remains authoritative |
| Stale revision / elapsed deadline | No effect is committed |

## Acceptance and residual risk

The matrix is simulator regression evidence only. Before any production use,
the authoritative implementation needs an independent review, exact-head
cross-platform CI, durable receipt/effect reconciliation, concurrency and
crash-recovery evidence, and an explicit migration/rollback decision. Passing
these tests is necessary but not sufficient for release.
