# Motes: first read-only workspace capability slice

Status: design and source-mapped qualification only. This document does not add an agent runtime, scheduler, capability grant, network listener or production integration.

Owner scope: [Motes epic #1692](https://github.com/Garyu-tt/EmergMesh/issues/1692). Authority inventory: [#1958](https://github.com/Garyu-tt/EmergMesh/pull/1958). Existing implementation boundary: [R05 workspace gateway](r05-workspace-gateway.md).

## Decision

The first candidate capability is a read-only projection over the existing R05 workspace gateway:

- `workspace.list`: list only assigned workspaces for the currently verified tenant;
- `workspace.get`: read one workspace only when the current principal has an explicit `workspace.get` grant.

Do not introduce a second workspace repository, tenant resolver, policy engine, agent queue or task scheduler. The gateway and its ControlStore remain authoritative for this slice. A future Motes adapter may call this interface only after the actual AgentPassport, WorkUnit, capability registry and TaskLease implementations have been pinned and their owners approve the adapter boundary.

## Source-mapped contract

Implementation inspected on base `r06/walkthrough-thaw-grant-current-110`:

- `api/workspace-gateway.mjs`: `openWorkspaceGateway(path, {initial, verifyPrincipal})`, `handle(context, input)`, `close()`.
- `core/store.mjs`: persistent control state and transaction owner used by the gateway.
- `tools/verify-workspace-walkthrough.mjs`: synthetic two-tenant walkthrough, replay, revocation and cross-tenant denial.

The gateway accepts exact version-1 request shapes. The read-only surface is:

| Request | Required fields | Result projection |
| --- | --- | --- |
| `workspace.list` | `version`, `kind` | Sorted, deduplicated `workspaceId`, `epoch`, `active` entries for explicit current `workspace.get` grants |
| `workspace.get` | `version`, `kind`, `workspaceId` | One `workspaceId`, `epoch`, `active` projection |

The current verifier returns an authenticated principal with `id`, `tenant` and bounded explicit grants. This is an injected host contract, not an implemented network identity provider. Request-body identity, agent-supplied tenant, model/provider identity and cached task claims must never substitute for it.

## Effective authority for this slice

A read is permitted only when all of the following hold:

1. The trusted host verifier resolves the current principal and tenant for this invocation.
2. The principal has an explicit `workspace.get` grant for the requested workspace (or that grant is present in the list projection).
3. The workspace's authoritative tenant matches the verified tenant.
4. The gateway validates the exact request shape and returns only the existing public projection.

The current R05 gateway re-runs the injected verifier on each request, so a host policy change can remove a grant without restarting the gateway. This is not proof of distributed revocation, identity-provider freshness or agent delegation; those remain unimplemented.

## Agent adapter constraints

When a Motes adapter is eventually implemented:

- It must accept a trusted task context from the existing WorkUnit/AgentPassport authority, not caller-supplied `tenant`, `actor` or grant fields.
- It may call only the two read operations above in this first slice.
- It must not expose freeze/thaw, outbox reservation, receipt completion, arbitrary store access or generic shell operations.
- It must preserve the gateway's denial behavior and must not add cross-tenant fallback, global counts, hidden resource fields or broader list queries.
- It must record a minimized evidence reference and truthful read result; it must not claim task completion solely because a request was acknowledged.
- It must fail closed when the verifier, gateway or owning service is unavailable.

No WorkUnit, AgentPassport, capability-registry or TaskLease runtime integration is claimed by this document. Those source contracts and their owners still need pinning before an executable adapter is selected.

## Qualification before implementation

Use synthetic tenants with overlapping workspace identifiers and at least employee, manager and administrative principals. Required tests:

- explicit read grant succeeds; absent or revoked grant denies;
- same resource identifier in another tenant is denied;
- list returns only explicitly assigned readable workspaces and is deterministic;
- forged tenant, actor, agent identity or grant in the request is rejected or ignored;
- unknown fields, accessors, proxies and malformed version/kind are rejected without invoking domain state;
- policy revocation takes effect on the next request without restarting the gateway;
- gateway outage returns unavailable and never falls back to another tenant or a broader service identity;
- the Motes adapter cannot invoke write operations or any external effect.

Existing `tools/verify-workspace-walkthrough.mjs` already covers a subset of two-tenant read/list, revocation and denial behavior. It does not prove an agent adapter, identity-provider integration, capability discovery, durable task execution or production authorization. New adapter tests must be added only after the real source contracts are pinned.

## Explicit non-goals

No AI model selection, memory retrieval, chat history, ticket/recording access, telephony, provisioning, external send, approval workflow, lease scheduling or production deployment is included. Those domains retain their own authoritative services and acceptance gates.
