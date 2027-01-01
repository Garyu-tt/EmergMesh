# Motes reservation tenant-isolation contract

Status: synthetic lab acceptance contract. This document does not authorize
production dispatch, multi-host operation, or exactly-once effects.

## Identity and uniqueness

The reservation's idempotency identity is the tuple:

`(tenantId, workUnitId, capabilityRequestId, idempotencyKey)`.

The tenant identifier is mandatory, validated before lookup, and included in
the durable uniqueness constraint. The remaining fields are opaque,
case-sensitive identifiers; implementations must not silently trim, lowercase,
or Unicode-normalize them. Destination and argument digests are immutable
attributes bound to the reservation, not substitutes for its identity.

Two tenants may intentionally submit identical values for every field except
`tenantId`. They must receive independent reservation records and independent
outbox intents. A global uniqueness index on `idempotencyKey` alone is invalid.

## Required isolation checks

For tenants A and B, create requests with identical WorkUnit ID, capability
request ID, and idempotency key. Vary only tenant ID.

1. Both reservations can be created independently.
2. A lookup scoped to A returns only A's reservation; B's record is not
   distinguishable from absence.
3. A claim or dispatch authorization scoped to A cannot claim B's record.
4. A receipt carrying B's tenant ID cannot confirm A's reservation, even when
   all other identity fields and digests match.
5. Reconciliation under A cannot read, mutate, release, or retry B's record.
6. Closing and reopening the store preserves the same isolation properties.
7. A missing, empty, or mismatched tenant ID fails closed before any state,
   budget, outbox, or dispatch side effect.

## Negative controls

Repeat the cross-tenant attempts with:
- a valid reservation ID from the other tenant;
- a valid receipt reference from the other tenant;
- a forged claimant identity;
- a stale policy revision;
- a matching idempotency key but mismatching destination digest.

Each attempt must leave both tenants' durable state and remaining budgets
unchanged. The dispatcher call count must remain zero for rejected operations.

## Evidence to retain

For each test, record the synthetic tenant ID, request tuple, reservation ID,
operation, expected decision, observed decision, dispatch count, state revision,
budget before/after, and reopened-store result. Do not log real credentials,
payload contents, or customer data.

A passing in-process test proves only the tested store implementation and
fixture. It does not prove isolation across multiple hosts, databases, or
production service boundaries.
