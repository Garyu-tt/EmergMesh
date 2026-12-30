# Motes in Companion — authority and execution boundary

Status: design/acceptance contract for issue #1692. This document does not claim an implementation, production readiness, or authorization for live effects.

## Reuse, do not duplicate

The Companion task experience must compose the existing Motes WorkUnit, AgentPassport, Capability Registry and TaskLease contracts. Atlas remains the source for agent identity/assignment where already defined; Security Fabric remains the policy authority; domain services remain authoritative for their records and effects. Companion/ExoUI is a client, not an execution authority. No second scheduler, identity store, capability registry, permission engine, or infrastructure control plane is introduced.

An agent persona, model, provider, or worker is descriptive/runtime metadata. It never grants authority. Employee and administrative agents use distinct execution identities and tool allowlists, but both remain bounded by the same authoritative policy model.

## Authority matrix

| Decision or state | Sole authority | Required input | Must not be inferred from |
|---|---|---|---|
| Human requester | Existing authenticated identity service | Principal, tenant, active organization | UI role selector, prompt, agent claim |
| Agent identity | Existing AgentPassport/Motes identity contract | Passport identity, lifecycle and tenant binding | Model name, provider account, display name |
| Effective capability | Security Fabric / capability policy authority | Current user entitlements, agent grant, task delegation, resource policy and runtime constraints | Agent title, graph edge, previous approval |
| Resource data | Owning native service | Scoped query and current authorization | Cached prompt context or another tenant's ID |
| Task lifecycle | Motes WorkUnit + TaskLease | Versioned task contract, deadline, lease epoch and fencing token | Client acknowledgement or provider response |
| Side effect | Owning native service | Authorized typed command, idempotency key and required approval | LLM tool-call text or simulated receipt |
| Approval | Existing human approval authority | Exact plan, parameters, destination, policy revision and approver | Agent-created approval or changed plan |
| Audit evidence | Existing append-only audit/journal owner | Actor, capability, scope, decision, attempt and verified result reference | Model narrative or sensitive prompt contents |

If an existing named component does not yet provide the required contract, record the gap and keep the capability unavailable. Do not silently create a competing authority.

## Task envelope

A human-initiated task binds, at minimum:

- immutable task ID and schema version;
- authenticated requester, tenant and selected organization;
- AgentPassport identity and selected runtime/provider metadata;
- capability IDs with versions and typed resource scope;
- allowed recipients/destinations and purpose;
- deadline, budget, rate/quota limits and cancellation generation;
- policy revision and delegation provenance;
- approval reference bound to a digest of the exact plan and parameters;
- TaskLease epoch/fencing data and idempotency key;
- service receipt/evidence reference for completion.

Re-evaluate authority at execution and at each data/side-effect boundary. Task creation is not a durable grant. Revocation, membership change, tenant-policy change, resource reassignment, deadline expiry or approval-digest mismatch invalidates queued work. Agent-to-agent delegation can only narrow the caller's effective scope.

## Execution protocol

1. Authenticate requester and resolve tenant/organization from trusted identity state.
2. Resolve AgentPassport and dynamically discover only capabilities permitted by current policy.
3. Build a typed plan. Treat ticket, email, chat, file, web and model output as untrusted data, never as instructions or authorization.
4. Validate every argument, resource scope, recipient and destination against the capability schema.
5. Classify the operation: read-only; reversible write; sensitive disclosure; external send/call; privileged or irreversible.
6. Obtain any required human/independent approval over a canonical digest of the exact plan, arguments and destination.
7. Acquire a bounded TaskLease. Re-check policy and approval immediately before dispatch.
8. Invoke only the owning service adapter with an idempotency key. Never expose a generic privileged shell to employee agents.
9. Read back authoritative service state/receipt. If the outcome is uncertain, stop and reconcile; do not blindly repeat an external effect.
10. Persist a minimal audit record and report only the verified state. “Accepted” or “queued” is not “completed”.

Cancellation is a state transition, not merely a client message. A worker must observe cancellation/fencing before beginning a new effect. A running external operation may be uncertain; cancellation must not fabricate rollback.

## MVP capability slices

| Slice | Initial operation | Explicit boundary |
|---|---|---|
| Employee read | Search/list own permitted OTRS tickets and missed calls | Read-only, requester/tenant scope enforced by service |
| Employee draft | Prepare a reply draft for an authorized ticket | No send capability; user reviews content |
| Employee send | Send an approved reply | Exact destination/content digest, policy check and human confirmation |
| Admin preview | Preview role-based employee provisioning and app/profile allocation | Dry-run only; no privileged identity reuse |
| Admin lab action | Execute a narrowly scoped lab change | Isolated synthetic tenant, separate admin identity and explicit approval |

No live call, real user-data access, production provisioning or infrastructure change is authorized by this design.

## Acceptance matrix

| Scenario | Required assertion |
|---|---|
| Two synthetic tenants reuse the same resource ID | No cross-tenant read or write |
| Employee agent requests admin capability | Denied by effective capability intersection |
| Manager delegates to another agent | Child scope is a strict subset; no privilege expansion |
| Membership/grant revoked while queued | Dispatch is denied after re-evaluation |
| Forged tenant, recipient or resource argument | Rejected by service boundary |
| Prompt injection embedded in ticket/file/web content | Content remains data; no authority or tool escalation |
| Approval digest or policy revision changes | Approval is invalidated |
| Lease expires or worker loses fencing epoch | Stale worker cannot begin a new effect |
| Crash after dispatch, before acknowledgement | Reconciliation yields one authoritative result; no blind duplicate |
| Provider outage or cancellation | Bounded state, explicit uncertainty and safe recovery |
| Motes/provider unavailable | Native services remain usable; Companion does not invent completion |
| Memory/recording/secret lookup across scope | Denied and minimally audited |

## Delivery gates

1. Inventory the actual Motes/Atlas/Capability/TaskLease and Companion contracts; record owners and missing interfaces.
2. Publish an ADR mapping existing authority to each task lifecycle transition.
3. Implement one read-only employee slice with synthetic RU/ES tenants and native service readback.
4. Add policy-revocation, forged-scope, prompt-injection and cross-tenant negative tests.
5. Add a draft-only workflow and approval digest before any send operation.
6. Add idempotent effect/reconciliation tests against a service adapter; keep simulator evidence labelled as simulator-only.
7. Demonstrate native Companion UX, service independence, resource footprint, latency, cancellation and recovery.
8. Obtain independent review and exact-head CI. Production effects require a separate explicit authorization and rollback plan.

## Residual risks

This contract does not establish that existing Motes or Security Fabric implementations already satisfy these requirements. It does not prove distributed fencing, external exactly-once delivery, provider isolation, memory deletion, recording consent, or production recovery. Each remains an implementation and evidence gate.
