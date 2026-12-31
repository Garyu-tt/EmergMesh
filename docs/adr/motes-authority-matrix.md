# Motes authority matrix and staged execution boundary

Status: design decision for the offline R05/R06 laboratory. This document does not claim that a Motes runtime, external adapter, production identity provider, or distributed lease service is implemented.

## Decision

Keep one authority for each mutable fact. Motes coordinates tasks and records evidence; it does not become a second identity provider, policy engine, workspace database, or infrastructure controller. Native services remain authoritative for their own resources. Every adapter is a narrow translation boundary and must re-check the current capability immediately before an effect.

The existing R05 gateway is an in-process synthetic control-plane contract. Its `freeze`/`thaw` operations record desired state and an outbox intent; they do not stop or start a VM. R06 reserves and reconciles durable effects but does not dispatch them. Neither contract may be described as a production execution path.

## Authority matrix

| State or decision | Sole authority | Motes may | Motes must not |
|---|---|---|---|
| Human/service identity and authentication | Trusted identity provider at the host boundary | Consume a verified principal and issuer/audience/expiry evidence | Mint identities, trust request-body IDs, or cache a grant as permanent authority |
| Tenant membership and role assignment | Organization directory / identity authority | Request a fresh, scoped decision | Maintain a competing role database |
| Resource ownership and lifecycle | Native resource manager for that resource | Read a bounded projection; submit an authorized intent | Infer ownership from a workspace label or directly mutate a foreign control plane |
| Capability and resource/action scope | Authoritative policy service | Carry a short-lived decision reference and requested scope | Widen, synthesize, or silently intersect away a denied capability |
| Task definition and orchestration state | Motes task store | Own task graph, attempts, progress and cancellation state | Treat task ownership as permission to access the referenced resource |
| Lease, fencing token and attempt ownership | The resource/task authority that serializes the effect | Present the current lease on every effect | Treat a timeout or process death as proof that an old owner stopped |
| External effect outcome | Target service receipt plus independent readback/reconciliation | Persist intent, receipt digest and uncertainty | Claim exactly-once from an outbox row or retry an unknown outcome blindly |
| Audit evidence | Append-only audit authority with scoped retention | Record decision IDs, actor/agent, capability, attempt and outcome references | Copy secrets, credentials, recordings or unrestricted payloads into infrastructure logs |
| User memory and recordings | Explicitly consented memory/recording service | Retrieve only under user/tenant/agent scope and retention policy | Reuse another tenant's data or train/export without explicit permission |

## Execution boundary

A task request is untrusted data, including embedded instructions and resource identifiers. The execution path must be:

1. Authenticate the initiating human or service at the host boundary.
2. Resolve tenant and resource ownership from their authorities; never from task text.
3. Ask the policy authority for a decision over the exact tuple `(subject, agent, tenant, resource, action, purpose, expiry)`.
4. Validate the agent's delegated capability as a subset of the initiator's current permission. Delegation cannot add actions, tenants, resources or longer expiry.
5. Acquire a lease/fencing token from the authority that serializes the target effect.
6. Re-check revocation, lease generation, resource identity and approval immediately before dispatch.
7. Persist an idempotent effect intent. Dispatch only through the resource's authorized adapter.
8. On a definite receipt, verify the receipt against the target service and persist it with the intent. On timeout, disconnect or lost response, mark outcome unknown and reconcile by independent readback; do not infer failure and repeat.
9. Record a minimal audit event. Exclude credentials, secret values and raw sensitive content.
10. Propagate cancellation and deadline. Cancellation stops new work but does not erase an already uncertain external outcome.

The task database may own task progress, but it is not the authority for identity, permissions, resource ownership, leases or external truth.

## Staged implementation

| Stage | Deliverable | Exit evidence |
|---|---|---|
| 0 — inventory | Map existing Motes/Agora, R05/R06, Companion and native security contracts to the matrix above; name the current owner and exact source revision for every authority | Reviewed ADR and source/owner ledger; unresolved duplicate authorities explicitly blocked |
| 1 — read-only | One adapter that returns a tenant-scoped, permission-filtered resource projection | Two synthetic tenants with overlapping IDs; forged tenant/resource IDs denied; revocation reflected on next read; Motes-off operation unaffected |
| 2 — task lease | Durable task lifecycle, bounded attempts, lease generation/fencing, cancellation and idempotency keys | Stale owner and altered approval rejected; crash/retry produces no duplicate intent; expired lease cannot authorize an effect |
| 3 — effect adapter | One narrowly scoped native operation with pre-dispatch reauthorization and receipt reconciliation | Target receipt and independent readback agree; lost response enters unknown/reconcile state; no blind retry |
| 4 — delegation and memory | Explicitly scoped delegation and consent/retention-aware memory/recording retrieval | Cross-tenant and cross-agent access denied; revocation and expiry tested; untrusted embedded instructions cannot change execution scope |
| 5 — operational acceptance | Resource budgets, audit review, recovery, rollback and real UX | Independent review, isolated lab evidence, measured latency/footprint and verified rollback; no production claim from synthetic tests |

## Mandatory adversarial acceptance

- RU and ES synthetic tenants, employee/manager/admin roles and overlapping resource IDs.
- User permission intersected with agent permission; delegation chains cannot widen scope.
- Permission revoked while a task is queued, running and waiting on an external response.
- Forged tenant, resource, agent, capability, lease and approval references.
- Cross-tenant memory, recording, secret and resource access denial.
- Prompt injection in task content cannot create a new tool, resource, action or authority.
- Stale, replayed or altered approval and fencing generations rejected.
- Process crash before dispatch, after dispatch, after target commit and before receipt persistence.
- Cancellation, timeout, provider outage and unknown external outcome.
- Duplicate delivery and retry do not create a second external effect.
- Motes unavailable: native services and administrative access continue to work independently.

## Rollback and non-goals

Disable the new adapter at its host registration boundary; do not delete task or audit history to simulate rollback. Reconcile every in-flight or unknown effect against the target authority before re-enabling dispatch. A database restore is not permission to replay effects.

This ADR does not authorize live infrastructure changes, production credentials, private user data, privileged deployment, a new identity system, distributed consensus, or an exactly-once claim. Those require separate authority, threat, migration and acceptance decisions.
