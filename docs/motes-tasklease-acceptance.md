# Motes TaskLease integration acceptance matrix

Status: proposed offline/lab acceptance contract. This document is not evidence that distributed execution, external dispatch, or production authority has been implemented.

## Authority boundary

A WorkUnit is bound to its authenticated requester, tenant, selected organization, agent identity, delegated capability scope, resource scope, purpose, deadline, policy revision, and approval provenance. Effective authority is the intersection of current user entitlements, agent grants, tenant/resource policy, explicit delegation, and runtime constraints.

Agent persona, model, provider, or worker identity does not grant authority. A role label such as manager or administrator is not itself a capability. Re-evaluate authority at execution and resource access; task creation-time authorization is insufficient. Revocation and membership changes must deny queued and future operations.

## Lease and delivery invariants

- A lease holder may mutate only while its fencing token and expected revision are current.
- A stale worker must not complete, renew, cancel, reconcile, or publish a receipt for a newer attempt.
- A failed authorization or stale-fence check must not change task state, revision, lease ownership, receipt set, or external-effect journal.
- Idempotency identity is a structured tuple, not delimiter-concatenated text. Every tuple member is validated before clock reads, persistence, or dispatch.
- A retry may reconcile an uncertain effect, but must not claim exactly-once external execution without a service-side idempotency/receipt contract.
- Cancellation is a state transition subject to current ownership and policy; it is not proof that an already dispatched external operation was undone.

## Required isolated tests

| Scenario | Required observation |
| --- | --- |
| Two workers race for one lease | At most one current fencing token |
| Old worker completes after retry | Rejected; no state/revision/receipt mutation |
| Old worker renews after retry | Rejected; newer lease remains unchanged |
| Old worker cancels after retry | Rejected; task and lease remain unchanged |
| Crash before dispatch | Retry may safely dispatch |
| Crash after dispatch, before receipt | Reconcile through service evidence; no blind duplicate |
| Duplicate receipt | Idempotent result, no second state transition |
| Policy revoked while queued | Execution denied at boundary |
| Forged tenant/resource scope | Denied; no fallback to another tenant |
| Agent delegates to another agent | Authority cannot exceed the original delegated intersection |
| Untrusted ticket/chat/file instruction | Treated as data; cannot alter scope or approval |
| Cancellation races with dispatch | Explicit uncertain/pending result until reconciled |

## Evidence required per test

Record repository revision, runtime version, fixture identity, initial state, operation order, expected and observed state, receipt/service evidence, and exit status. Keep synthetic tenant and resource identifiers disjoint in fixtures, while deliberately reusing resource IDs across tenants in negative isolation tests.

A local simulation result is not independent review, a hosted CI result, or proof of a production adapter. Keep those evidence classes separate.

## Release boundary

This matrix is for synthetic offline/lab work only. It does not authorize live calls, messages, ticket writes, provisioning, infrastructure changes, or production deployment. Use the existing Motes, TaskLease, capability registry, and service authorities; do not introduce a parallel scheduler or permission system.
