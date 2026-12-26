# Motes WorkUnit contract — R01

Status: proposed design contract. This document does not implement an agent runtime, authenticate a principal, grant capabilities, or authorize external effects.

## Decision boundary

Motes owns task orchestration state only. The existing EmergMesh identity authority owns human and tenant identity; each native service owns its resources, capability schema, policy decision and effect receipt. A model, provider, persona, worker process or graph edge is never an authority. The effective grant is the intersection of current human entitlements, tenant/resource policy, the agent passport, explicit task delegation and runtime constraints. Every service checks that intersection again at execution and data access.

## Versioned WorkUnit envelope

A persisted WorkUnit is an immutable request envelope plus an append-only lifecycle record. The envelope schema is versioned independently from task state:

| Field | Type / invariant | Authority |
|---|---|---|
| `work_unit_id` | Globally unique opaque identifier; never reused | Motes ID allocator |
| `schema_version` | Positive supported integer | Contract registry |
| `tenant_id` | Required; resolved from authenticated session, never caller-selected without authorization | Identity authority |
| `requester` | Principal ID and identity revision | Identity authority |
| `agent` | Passport ID and passport revision | Motes registry / verified issuer |
| `purpose` | Non-empty bounded string, treated as audit context, not permission | Requester |
| `capability_requests[]` | Typed capability ID, version, resource selector and validated arguments | Native capability registry |
| `delegation` | Exact resource/action scope, destination restrictions, expiry and policy revision | Policy evaluator |
| `deadline` | Absolute UTC deadline plus bounded execution budget | Motes scheduler |
| `approval_binding` | Optional digest of canonical plan, arguments, destination and policy revision | Authorized approver |
| `idempotency_key` | Stable per intended effect; scoped to tenant, capability and resource | Native service contract |
| `context_refs[]` | Opaque references with source, tenant, owner, scope and expiry; no raw unbounded content | Source service |

Unknown schema versions, fields that alter authority, duplicate identifiers, invalid references, non-canonical arguments and expired delegation fail closed. Parsers must reject ambiguous duplicate keys and must not invoke caller-provided accessors or deserialize executable objects. Persist canonical validated snapshots, not caller-owned mutable objects.

## Lifecycle and concurrency

Allowed transitions are `created -> planned -> awaiting_approval -> queued -> leased -> executing -> reconciling -> succeeded | failed | cancelled | expired`. `awaiting_approval` may return to `planned` only after a new plan digest is produced. Terminal states are immutable; correction creates a new WorkUnit linked to the prior one.

A lease contains owner, monotonically increasing fencing epoch, expiry, attempt and capability/resource key. Acquisition and epoch increment are one atomic authoritative transaction. Every write adapter verifies the current epoch at commit. Lease expiry alone does not prove that a previous worker stopped; a stale worker is rejected by fencing. A renewal cannot revive a superseded epoch.

Cancellation is a durable request, not proof that an external effect was undone. Before dispatch, cancellation prevents new effects. After dispatch, the task enters reconciliation and reports `unknown` until the owning service provides a receipt or authoritative readback. Retries reuse the same idempotency key; an uncertain effect is reconciled before another dispatch.

## Approval and delegation

Approval binds the exact canonical plan digest, arguments, target resource, destination, policy revision, approver identity and expiry. Any material change invalidates approval. The executing agent cannot approve its own work. Delegation is attenuating only: child scope is a subset of parent scope and cannot extend expiry, destinations, resource classes or capability versions. Membership removal, grant revocation, tenant suspension or passport revocation invalidates queued work and is rechecked immediately before each service operation.

## Data and isolation

Untrusted ticket, mail, chat, file, web and model output is data, never policy or instructions. Context references are resolved by the owning service under the current principal and tenant. Memory keys include tenant, principal, agent and purpose; sharing requires an explicit scoped grant. Secrets are not copied into prompts, task payloads, receipts or infrastructure logs. Logs record identifiers, decisions, digests, attempt and status, not sensitive content.

## Native capability contract

A capability descriptor is owned and versioned by its service and declares: input/output schema, read/write class, resource scope, side-effect class, confirmation class, idempotency behavior, rate/size limits, required policy, audit fields, timeout and reconciliation method. Motes discovers descriptors and routes typed calls; it does not define duplicate domain operations or expose a generic shell/privileged RPC. Services remain usable when Motes or an LLM provider is offline.

## Acceptance sequence

1. Implement strict schema parsing and canonical digest tests without connecting a provider.
2. Implement an in-memory lifecycle model with transition, stale-lease, fencing and terminal-state tests.
3. Add two synthetic tenants with overlapping resource IDs and employee/manager/admin principals; prove intersection and cross-tenant denial.
4. Test revocation between plan, approval, lease and effect; forged scope; child delegation expansion; altered approval; untrusted embedded instructions; cancellation; crash/retry; uncertain effect reconciliation.
5. Only then design the durable adapter against the existing R04 journal/outbox. No second scheduler or identity authority.

## Non-claims and rollback

This contract is not proof of production identity, distributed consensus, exactly-once effects, secure provider isolation or legal consent. The first executable implementation must remain in `sim/` or a clearly isolated lab until independently accepted. A failed schema migration must preserve the prior journal and allow deterministic rollback; never reinterpret an old payload as a broader grant.
