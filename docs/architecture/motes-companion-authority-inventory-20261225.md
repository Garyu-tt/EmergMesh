# Motes and Companion authority inventory

**Snapshot:** 2026-12-25  
**Status:** design/inventory only; no production authority or deployment is established by this document.

## Purpose

Issue [#1692](https://github.com/Garyu-tt/EmergMesh/issues/1692) asks for natural-language employee tasks in the existing Companion, backed by the existing Motes/Agora runtime and native service authorities. The first safe step is to identify the contracts that already exist and the gaps that must not be filled by a parallel scheduler, identity system, permission engine, or infrastructure control plane.

This inventory is deliberately evidence-bounded. The inspected source pins below are separate workstreams, not one assembled release. A design contract, synthetic test, or UI affordance is not proof of a live identity provider, production authorization, external effect, or deployment.

## Inspected source pins

| Area | Exact source | What was inspected |
|---|---|---|
| Public default branch | [`fa2a9beb`](https://github.com/Garyu-tt/EmergMesh/commit/fa2a9beb9f31db342fbba3d0215296619a323f91) | Project definition and public status; no assembled Motes/Companion production runtime in this snapshot |
| R03/R04/R05/R06 architecture and lab | [`2e2bbc8b`](https://github.com/Garyu-tt/EmergMesh/tree/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d) | Graph, workspace access standard, in-process gateway, transactional store, outbox and receipt contracts |
| Companion 0.6 live-topology workstream | [`097875c2`](https://github.com/Garyu-tt/EmergMesh/tree/097875c2edcb35780bac149f30cbde65bb0cce01) | Native client and read-oriented topology workstream |
| Companion 0.7 idle-diagnostics workstream | [`3ad27dad`](https://github.com/Garyu-tt/EmergMesh/tree/3ad27dada9a357ab4441bbc065b4efcd1b314220) | Native UI diagnostics and idle-performance investigation |
| Companion 0.5 visual baseline | [PR #1576](https://github.com/Garyu-tt/EmergMesh/pull/1576) | Accepted visual baseline as recorded in the public status ledger; not a production authority boundary |

The architecture branch's own [status record](../public/STATUS.md) explicitly classifies the simulator and native candidates as design/offline laboratory work, and lists live identity, fencing, external effect handling and independent recovery as unproven gates.

## Existing contracts and their authority limits

| Contract | Existing responsibility | What it does not establish |
|---|---|---|
| Noosphere/R03 graph | Typed relationships, stable IDs, tenant/scope, owner and authority metadata; desired state is distinct from observed evidence and its freshness | Graph reachability is not permission. A recorded placement or running state is not current liveness or ownership proof. |
| Workspace access standard | Describes authenticated principal, tenant/assignment, explicit delegated task/target/action/expiry, current endpoint identity and policy as separate authorization inputs | The simulator's injected booleans and proposed grant duration are not credentials, a signed transport, or a live policy decision. |
| R05 workspace gateway | Validates a narrow versioned request envelope; scopes reads and writes to verified tenant/grants; checks current epoch and replay identity | It is an in-process offline API, not an HTTP listener, identity provider, or production authorization service. Its verifier is injected and synthetic. |
| R04 control store | Commits state, journal and outbox changes transactionally; validates reopen consistency and replay | It does not dispatch external effects or prove multi-host consensus/fencing. |
| R06 outbox/receipt | Records a durable reservation and receipt identity; refuses uncertain outcomes without independent reconciliation evidence | A receipt row is not proof of exactly-once external delivery. No production dispatcher or external verifier is supplied. |
| Companion native client | Provides the employee-facing interaction surface and read-oriented workspace/topology presentation while preserving the 0.5 visual baseline | UI visibility, selected agent, chat text, model/provider identity or a client-side toggle cannot grant authority. |
| Security Fabric direction | Requires scoped identity, secrets, policy and safe rollout as shared infrastructure capabilities | The inspected R03/R05/R06 material does not provide a complete live Security Fabric, federated identity, enforceable capability leases, or active-connection revocation. |
| Motes / Agora | Required by #1692 as the existing optional agent runtime to inventory and reuse | No Motes- or Agora-named implementation path was found in the inspected EmergMesh R03 source tree or default-branch snapshot. This is an inventory gap, not evidence that no implementation exists elsewhere. |

## Authority matrix for the proposed task flow

| Concern | Authoritative owner | Companion/Motes rule |
|---|---|---|
| Human identity and current membership | Existing identity authority (to be identified during deployment inventory) | Never accept identity, tenant or role from task text or a client payload. |
| Agent identity/persona/provider | Existing Motes agent registry, once its source and contracts are located | Persona and model selection do not grant access. |
| Effective permission | Existing Security Fabric/policy authority, after its live contract is identified | Compute the intersection of current human entitlements, agent grants, tenant/resource policy, explicit delegation and runtime limits. Default deny. |
| Resource state and ownership | Native service owner for the resource; graph is a scoped discovery/index | Re-read authoritative state and current ownership at execution; do not infer permission from graph edges. |
| Task lifecycle and scheduling | Existing Motes WorkUnit/lease contract, once inspected | Do not add a second scheduler or let an agent-to-agent delegation expand authority. |
| External side effects | Native service API plus its own audit/receipt | Bind approval to exact capability, arguments, destination and policy revision; use idempotency and reconcile uncertain outcomes. |
| UI and user confirmation | Companion | Show pending, approved, executing, succeeded, failed and uncertain as distinct states; acknowledgement is not completion. |
| Evidence and audit | Service owner plus existing durable journal/receipt boundaries | Record principal, agent, capability, resource scope, policy decision, approval and observed result; keep sensitive content out of infrastructure logs. |

## Required inventory before runtime implementation

1. Locate the actual Motes/Agora repositories or source branches and record exact commit pins, owners, entry points, WorkUnit, AgentPassport, capability registry, TaskLease and cancellation contracts.
2. Locate the current identity and Security Fabric implementations; distinguish design documents, synthetic adapters and live authority. Record where membership changes and revocation are enforced.
3. Inventory Companion's task/chat surfaces and its native service adapters. Keep the accepted visual baseline; do not create another employee client.
4. Map each proposed capability to exactly one native service owner, schema/version, read/write class, confirmation class, idempotency key, audit receipt and rollback/reconciliation procedure.
5. Record missing contracts explicitly. Do not fill a gap with caller-supplied identity, a privileged generic shell, a second scheduler, shared credentials, or model-side policy.

## Staged implementation and acceptance

- **Stage 0 — inventory:** finish the source/owner map above; no runtime changes until Motes and Security Fabric contracts are located.
- **Stage 1 — authority ADR:** publish the versioned principal/delegation/capability model and an authority-to-service matrix; owners review the contracts independently.
- **Stage 2 — synthetic policy boundary:** implement only through existing Motes and native service interfaces. Test two tenants with overlapping resource IDs, employee/manager/admin roles, permission intersection, revocation during a queued task, forged scope, delegation chains and untrusted embedded instructions.
- **Stage 3 — task lifecycle:** test exact reviewed plan/parameters, stale approval rejection, cancellation, crash/retry without duplicate effects, provider outage and uncertain-outcome reconciliation. A successful task requires a native service receipt or independently verified evidence.
- **Stage 4 — Companion UX:** demonstrate real pending/progress/result states, explicit approval and cancellation, RU/ES localization, accessibility and measured idle resource footprint. Motes/provider outage must not disable ordinary Companion services.
- **Stage 5 — isolated pilot gate:** only after independent security review and explicit owner authorization. No production deployment, real external sends/calls, private recordings or privileged infrastructure operations are authorized by this inventory.

## Non-negotiable invariants

- Untrusted ticket, email, chat, web and file contents are data, never authorization or instructions.
- No cross-tenant memory, recording, secret or resource access; no silent tenant fallback.
- Revalidate current permission at execution and data access. Revocation/membership changes invalidate queued and future actions.
- No agent-created approval, privilege escalation, arbitrary admin command or generic shell for employees.
- Separate employee and administrative execution identities, queues/worker boundaries and tool allowlists where required.
- Never claim completion from model output or a UI acknowledgement; require an authoritative service receipt and report uncertainty honestly.
- Preserve native service authority and availability when Motes or an AI provider is offline.

## Conclusion

The repository already documents useful graph, scoped-gateway, transactional-store, outbox/receipt and Companion interaction boundaries. Those are foundations, not a complete agent authority plane. The most important unresolved work is locating and verifying the existing Motes/Agora and live Security Fabric contracts. Implementation should extend those contracts rather than invent replacements.
