# Motes effect reservation deterministic test matrix

Status: synthetic lab test plan for the reservation state machine. These cases
specify expected behavior; they are not evidence that a production dispatcher,
durable store, or multi-host protocol exists.

## Test fixture

Use one deterministic in-memory transaction store, a fake outbox, a fake
capability authorizer, and a verifier whose answers are controlled per event.
Give every test a unique tenant, WorkUnit, capability request, idempotency key,
destination digest, policy revision, and approval digest. Record every
transaction commit, dispatch attempt, verifier call, receipt insert, and
TaskLease projection.

The test harness must expose a crash/reopen operation that discards process
memory and reconstructs state only from persisted store contents.

## Required cases

| Case | Setup / action | Required assertions |
|---|---|---|
| reserve-commit | Reserve with the protocol's exact finite budget | Reservation and outbox intent appear in one commit; no dispatch occurred |
| reserve-conflict | Race two reservations for the same immutable identity | Exactly one reservation wins; loser emits no dispatch and consumes no budget |
| invalid-budget | Try zero, negative, fractional, unsafe-integer, and unknown-version budgets | Refusal occurs before outbox intent or dispatch |
| exhausted-preflight | Provide less capacity than the fixed protocol requires | No dispatch call; no partial reservation/outbox pair |
| authorize-revoked | Revoke capability after reserve but before dispatch | Dispatch count remains zero; refusal and release are committed atomically |
| authorize-denied | Fresh authorization denies dispatch | No dispatch; reservation remains auditable as refused |
| dispatch-success | Authorize and dispatch, then verify a matching receipt | One dispatch intent, one receipt, one budget debit per committed transition |
| dispatch-timeout | Lose the response after dispatch intent is durable | State becomes uncertain; no automatic redispatch |
| crash-before-dispatch | Crash after reserve commit and before dispatch | Reopen sees reserved state and outbox intent; dispatch still requires fresh authorization |
| crash-after-dispatch | Crash after dispatch may have reached the service | Reopen preserves dispatching/uncertain; it never infers no_effect from lease expiry |
| verify-no-effect | Independently verify that the event had no effect | Transition to no_effect is bound to the same immutable event identity |
| reconcile-duplicate | Replay the same verifier result | Second reconciliation is idempotent; no second budget debit or dispatch |
| receipt-mismatch | Supply receipt with wrong tenant, claimant, destination digest, policy revision, or idempotency key | Receipt is rejected; reservation and outbox evidence remain available |
| budget-exhaustion | Attempt a transition with no remaining reserved unit | Transition fails atomically; prior state and evidence remain unchanged |
| projection-failure | Confirm effect, then fail TaskLease outcome projection | Service receipt and outbox row survive; projection can be retried without redispatch |
| reopen-corruption | Reopen with missing, duplicated, mismatched, or overdrawn linkage | Store fails closed and does not dispatch |
| retry-after-no-effect | Reconcile to no_effect and request retry | New reservation is required; same idempotency identity is retained; previous evidence remains immutable |
| lease-expired-uncertain | Expire TaskLease while reservation is uncertain | Reservation remains uncertain and cannot be released or redispatched |

## Cross-case invariants

For every rejected transition, assert that the persisted reservation, outbox,
receipt ledger, budget, and dispatch count are unchanged unless the case
explicitly specifies an auditable refusal transition.

For every crash boundary, reopen from persisted bytes/state rather than reusing
the pre-crash object graph. Compare the reconstructed state and immutable
identity field-by-field.

Never use a TaskLease revision as the reservation revision or transition
budget. Never treat a timeout, worker death, or lease expiry as proof that an
external effect did not occur.

No case establishes multi-host atomicity, exactly-once delivery, or production
readiness. Those require separate implementation and fault-injection evidence.
