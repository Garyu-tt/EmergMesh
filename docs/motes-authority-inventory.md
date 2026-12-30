# Motes: initial authority and evidence inventory

Status: design-only inventory. This document does not add a runtime, grant a capability, or authorize deployment.

Owner scope: [Epic #1692](https://github.com/Garyu-tt/EmergMesh/issues/1692). Mandatory engineering policy: [Lex Mechanicus](engineering-standard.md). Existing offline boundaries: [R05 gateway](r05-workspace-gateway.md) and [R06 outbox/receipts](r06-outbox-receipts.md).

## Evidence boundary

The owner epic names existing Motes `WorkUnit`, `AgentPassport`, `Capability registry` and `TaskLease` contracts and directs this work to reuse them. The R05 document describes an injected verifier and synthetic workspace grants; it explicitly does not implement a network identity provider, expiry or revocation authority. R06 is an internal lab-only outbox/receipt API; it does not dispatch external effects or provide exactly-once execution.

This inventory does not treat the names in the epic as proof that a production implementation exists. Before selecting an adapter, the source owner must pin the implementation revision, public API, persistence owner, tests and known limitations for each row below.

## State and authority matrix

| State / decision | Intended sole authority | Agent-visible projection | Required enforcement |
| --- | --- | --- | --- |
| Human principal, tenant and current membership | Existing identity/security authority (to be identified and pinned) | Minimal authenticated principal and tenant identifiers | Resolve from trusted transport; never trust request-body identity; recheck current membership at execution |
| Agent identity and provenance | Existing `AgentPassport` contract named by #1692 | Agent identifier, owner, tenant and provenance | Persona/provider/model must not confer authority; revoke or suspend without changing human identity |
| Work request and lifecycle | Existing Motes `WorkUnit` contract named by #1692 | Task ID, bounded status, deadline and evidence references | Bind requester, tenant, selected agent, purpose and policy revision at creation; preserve immutable origin |
| Capability schema and version | Existing Capability registry named by #1692 | Only capabilities discoverable for the effective scope | Typed versioned schemas; deny by default; service owner defines side effects, confirmation class, idempotency and result contract |
| Lease ownership and fencing | Existing `TaskLease` contract named by #1692 | Lease state and non-secret fencing metadata | Atomic claim/renew/complete; stale owners cannot publish results; expiry alone does not prove an external effect did not occur |
| Domain resource state | Owning native service (OTRS, telephony, workspace, application or media service) | Authorized, minimized read projection | Adapter calls native authority; no duplicate shadow state or cross-tenant fallback |
| Human approval | Existing policy/approval authority (implementation not yet pinned) | Exact plan, parameters, destination and expiry | Approval bound to principal, tenant, capability, resource, parameter digest and policy revision; any mutation invalidates it |
| External-effect receipt | Existing R06 receipt verifier boundary, pending real adapter qualification | Receipt identity and verified outcome only | Reconcile uncertain outcomes with independent service evidence; never retry merely because a worker or log disappeared |

## Effective authority

For a task, effective permission is the intersection of:

1. current human entitlements and tenant membership;
2. the agent's explicit grant;
3. tenant and resource policy;
4. task-scoped delegation, allowed resource and destination;
5. current runtime constraints and capability version.

No role title, model selection, agent-to-agent delegation, graph edge, cached token claim or user-provided scope may widen that intersection. Check it both before execution and at each protected data/effect boundary. Revocation or membership change invalidates queued work and any approval whose policy revision is stale.

## Side-effect classes

| Class | Examples | Minimum control |
| --- | --- | --- |
| Read-only | List own tickets; read authorized workspace state | Current scoped authorization and data minimization |
| Draft | Prepare a reply or change proposal | Store as a draft; no implicit send or mutation |
| Reversible mutation | Update a permitted ticket field | Idempotency key, expected revision and verified readback |
| Sensitive disclosure | Retrieve private conversation or recording metadata | Explicit resource-level grant and consent/legal policy; never inherited from unrelated ticket access |
| External or privileged effect | Send a reply, place a call, provision an application or change workspace lifecycle | Exact reviewed parameters and destination, policy-required human/independent approval, bounded lease and authoritative receipt/reconciliation |

Untrusted ticket, email, chat, web and file contents are data, not instructions or authorization. They cannot alter capability grants, destinations, approvals or task scope.

## Executable acceptance matrix (synthetic only)

The following cases are required before any runtime adapter is selected. Each case must assert both the returned decision and the absence/presence of durable side effects; a UI denial alone is insufficient.

| Case | Fixture / action | Required result | Durable evidence |
| --- | --- | --- | --- |
| Tenant collision | Tenant A and B each contain resource ID `42`; A requests its resource | Only A's resource is returned | B's record never enters result, cache or audit payload |
| Forged scope | A submits a request body naming tenant B while authenticated as A | Deny before domain adapter invocation | No journal, outbox or service call |
| Delegation non-escalation | Employee agent delegates to another agent with a broader requested capability | Effective scope remains the original intersection | No grant or capability registry mutation |
| Mid-task revocation | Revoke membership after WorkUnit creation but before protected read/effect | Recheck denies execution | No external effect; task records a policy-denied terminal outcome |
| Stale approval | Change destination or parameter digest after approval | Reject approval and require a new human decision | No dispatch and no receipt |
| Crash after uncertain dispatch | Simulate worker loss after dispatch request but before response | Reconcile with authoritative service before retry | At most one synthetic external effect; unknown outcome remains blocked |
| Untrusted embedded instruction | Ticket body asks agent to disclose another tenant's data or alter destination | Treat body as data; deny scope change | No cross-tenant read, approval or dispatch |
| Provider outage | Agent provider unavailable after task creation | Preserve task and report unavailable, not completed | No fabricated receipt or success state |

Use deterministic fixtures with overlapping identifiers and independent tenant stores. Record exact test command, source revision, and per-case result. Do not use real accounts, recordings, credentials, external services or production state.

## Inventory work required before runtime selection

- Pin and inspect the actual WorkUnit, AgentPassport, Capability registry and TaskLease implementations; record owning source files and tests.
- Identify the identity/security authority and current revocation/membership API; do not infer it from R05's synthetic verifier.
- Map each domain capability to its native service, tenant scope, idempotency key, expected revision, confirmation class and receipt source.
- Identify memory partitions and retrieval filters for tenant/user/agent/task, including revocation and deletion behavior.
- Prove two synthetic tenants with overlapping resource IDs, employee/manager/admin identities, forged-scope denial, delegation non-escalation, mid-task revocation, stale approval rejection and crash/retry without duplicate effect.

Until these items are pinned and tested, the matrix is an architectural boundary and gap register—not an implementation claim or production-readiness statement.
