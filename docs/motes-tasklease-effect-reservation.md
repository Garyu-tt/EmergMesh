# TaskLease effect reservation and revision exhaustion

Status: design decision for the isolated Motes lab. This document does not
authorize production dispatch, real external effects, or deployment.

## Context

TaskLease uses a monotonically increasing `stateRevision` to fence local
state transitions. The simulator deliberately refuses a transition when the
next revision would exceed JavaScript's safe-integer range.

That refusal is safe only while the operation has not crossed an irreversible
effect boundary. A worker may otherwise perform an external action and then
discover that the receipt or terminal transition cannot be recorded. Reverting
the in-memory WorkUnit cannot undo that action.

The existing R06 outbox contract already separates durable reservation,
unknown-outcome reconciliation, verified receipt and delivered state. It
explicitly does not promise exactly-once execution.

## Decision

1. **Do not use TaskLease revision as the sole effect ledger.** It fences
   ownership and WorkUnit transitions; the service-owned outbox remains the
   authority for effect intent and verified outcome.
2. **Reserve transition capacity before dispatch.** Before an operation can
   become externally executable, the authority must reserve enough revision
   budget for its bounded post-dispatch lifecycle: recording a verified receipt
   and recording the resulting WorkUnit outcome. The reservation must be
   durable and bound to the WorkUnit, capability request, policy revision and
   idempotency key.
3. **Reservations are not permission.** A revision reservation does not grant
   a capability, approve a destination, or replace a fresh authorization check.
   Authorization and resource scope are checked at the service boundary.
4. **Do not consume reserved capacity for unrelated transitions.** Ordinary
   cancellation, lease renewal, retry bookkeeping and reconciliation may use
   only unreserved revision capacity. A transition that would consume another
   operation's reserved budget must fail closed.
5. **Refuse before the effect when capacity cannot be reserved.** If the
   authority cannot atomically reserve the complete bounded budget, no dispatch
   request is emitted. The result is a pre-effect refusal, not a pending effect.
6. **After dispatch, preserve uncertainty.** A timeout, lost response or worker
   crash is not evidence of no effect. Keep the reservation and outbox event
   pending until the service's independent verifier establishes `no_effect`
   or `effect_confirmed`. Never release capacity merely because a lease expired.
7. **Receipt and outcome are service-owned.** Commit the verified receipt and
   delivered/outcome state in the same durable transaction where supported.
   TaskLease may project that result, but it must not fabricate or discard the
   authoritative receipt when its own revision budget is exhausted.

## Required invariants

- Reservation creation and outbox intent are atomic.
- Every reservation has a finite, explicit transition budget and expiry policy;
  expiry alone never authorizes redispatch.
- A capability request has one stable idempotency identity across retries.
- A changed destination, arguments, policy revision or approval invalidates the
  old reservation and requires a new pre-effect decision.
- A verifier result is bound to the exact event identity and claimant.
- `uncertain_outcome` remains non-retryable until independent reconciliation.
- No external effect is reported as complete without a verified service receipt.
- Revision exhaustion before reservation prevents dispatch; exhaustion after
  dispatch cannot erase the pending event or verified receipt.

## Implementation sequence

1. Extend the lab model with an explicit reservation record and a bounded
   transition-budget field; keep it separate from the TaskLease revision.
2. Add atomic reserve/release/consume operations to the existing R06 store,
   preserving its fail-closed reopen checks.
3. Bind the reservation to tenant, WorkUnit, capability request, destination
   digest, policy revision, approval digest and idempotency key.
4. Add crash/reopen tests at each boundary: before reserve, after reserve,
   before dispatch, after dispatch with lost response, after receipt verification,
   and before WorkUnit projection.
5. Prove that exhausted revision capacity never emits a dispatch and that a
   verified effect remains recoverable even if the TaskLease projection cannot
   advance.
6. Only then evaluate an adapter. Production authority, distributed fencing,
   exactly-once effects and live dispatch remain out of scope.

## Acceptance evidence

Use synthetic tenants and deterministic fake services only. Tests must show
atomic reservation, no dispatch on reservation failure, no duplicate effect on
retry, preservation of unknown outcomes, receipt binding, revocation before
dispatch, and recovery after a crash at every boundary. Record the exact schema,
migration, verifier and test revisions. Do not infer production readiness from
simulator tests.
