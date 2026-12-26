# Motes authority inventory — R01

Status: design inventory only; no runtime or production authorization is implied.

## Scope and method

This inventory was prepared against the `architecture/r03-simulator` workstream. It covers the checked-in `api/`, `core/`, `sim/` and architecture documents, not private deployments, other repositories or untracked agent workspaces. The mandatory engineering standard is `docs/engineering-standard.md`.

## What exists today

| Area | Existing contract | What it does not establish |
| --- | --- | --- |
| R03 membership (`sim/membership.mjs`) | Synthetic invitations, node identity, roles, capability strings, readiness and workload placement | Authenticated principal, signed agent passport, durable delegation or production enrollment |
| R03 access/autonomy (`sim/access.mjs`, `sim/autonomy.mjs`) | Synthetic scoped grants, consent, expiry, revocation and modeled agent workspace access | A production execution identity, tool adapter or service-side authorization boundary |
| R04 store (`core/store.mjs`) | Single-node SQLite state, command journal and outbox transaction boundaries | Agent task lifecycle, distributed leases, provider execution or exactly-once external effects |
| R05 gateway (`api/workspace-gateway.mjs`) | In-process workspace operations with authorization before replay | A generic agent API, remote authentication or a privileged command channel |
| R06 delivery (`core/delivery.mjs`) | Durable reservation/reconciliation and receipt checks | Permission delegation or proof that a third-party side effect occurred exactly once |

The checked source contains no production `WorkUnit`, `AgentPassport` or `TaskLease` implementation. Existing capability identifiers are model inputs; they are not yet versioned service-owned schemas with side-effect and confirmation metadata.

## Authority matrix for the proposed Motes integration

| State / decision | Authoritative owner | Motes may do | Motes must not do |
| --- | --- | --- | --- |
| Human identity and current entitlements | Existing EmergMesh identity/security authority | Bind requester and tenant references to a task | Mint or infer human identity |
| Agent identity and passport | Motes registry, backed by an independently verified issuer | Present a verified agent identity and lifecycle state | Treat model/provider/persona as authority |
| Effective task scope | Policy evaluator at execution and resource access | Carry a bounded, versioned delegation envelope | Expand scope through agent-to-agent delegation |
| Capability contract | Owning native service | Discover and invoke typed, versioned operations | Expose arbitrary shell or generic privileged RPC |
| Resource state | Native service / workspace authority | Request scoped reads or reviewed transitions | Make graph reachability or cached UI state an authorization grant |
| Approval | Human or independent authorized approver | Bind approval to exact plan, parameters, destination and policy revision | Approve its own task or reuse approval after material mutation |
| External effect | Target service plus its receipt/reconciliation contract | Record attempt and verified receipt | Claim completion from acknowledgement or timeout alone |
| Audit and memory | Tenant-scoped audit/memory authorities | Store minimal provenance and permitted task context | Mix tenants, secrets, recordings or private conversations |

## Required execution envelope

A future `WorkUnit` must bind at least: immutable task ID; authenticated requester; tenant and selected organization; agent passport/version; delegated capability and resource scope; purpose; allowed destinations/recipients; policy revision; deadline and budget; approval provenance; idempotency key; cancellation state; and result/evidence references. The executor must re-evaluate effective authority at dispatch and at each protected data access. Membership change, grant revocation, expiry or policy revision invalidates queued work unless a fresh evaluation succeeds.

A `TaskLease` must be atomic, time-bounded and fenced by a monotonic generation. A stale worker must not commit a result or external action after lease replacement. Retries reuse the same idempotency identity and reconcile uncertain outcomes before dispatching again. Cancellation prevents new effects but must report already-issued effects as uncertain until the owning service reconciles them.

## Acceptance sequence

1. Confirm the real Motes registry and passport issuer locations and owners; this repository inventory alone cannot prove their existence or contracts.
2. Define versioned `AgentPassport`, `WorkUnit`, `CapabilityDescriptor`, `TaskLease`, `ApprovalReceipt` and `EffectReceipt` schemas with compatibility and revocation rules.
3. Implement policy evaluation as the intersection of current human entitlement, tenant/resource policy, agent grant, task delegation and runtime constraints. Default deny; no service-principal fallback.
4. Prove two synthetic tenants with overlapping IDs, employee/manager/admin identities, delegated scope intersection, revocation during queueing, forged scope denial, prompt-injection-as-data, stale approval rejection, lease fencing, cancellation, provider outage and retry without duplicate effect.
5. Demonstrate the existing Companion client with truthful queued/running/awaiting-approval/uncertain/complete states. Keep native services useful when Motes is offline.
6. Require exact-head CI, independent review, rollback evidence and a separate explicit authorization before any production adapter or live side effect.

## Explicit non-claims

This document does not claim that Motes is implemented, that current simulator grants are production security, that an LLM is an authority, or that external effects are exactly-once. It is an inventory and staged contract proposal for issue #1692.
