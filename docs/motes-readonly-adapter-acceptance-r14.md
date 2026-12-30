# Motes read-only adapter: acceptance contract R14

Status: implementation gate only. This document does not define new runtime APIs, grant authority, or authorize production effects.

## Preconditions

The R13 source-discovery record found no source-backed implementation contract for WorkUnit, AgentPassport, Capability Registry, or TaskLease in the inspected tree. Therefore this slice is **not implementable until owners pin those contracts**. The adapter must consume existing authorities; it must not create replacement identity, scheduling, capability, lease, or persistence stores.

Before implementation, record for every dependency:

- canonical repository, immutable commit and source path;
- exported API/schema and compatibility version;
- state owner and transaction boundary;
- enforcement point for tenant, principal, resource and capability scope;
- revocation, expiry, fencing, retry and recovery semantics;
- authoritative result/receipt source and test command.

A missing field is a blocker, not permission to infer a default.

## Read-only slice boundary

The only proposed first slice is a projection over the existing R05 workspace gateway:

- list only workspaces visible to the authenticated principal;
- fetch only a workspace already visible to that principal;
- return a bounded, versioned projection, not raw store rows;
- do not expose freeze/thaw, mutation, outbox dispatch, receipts, arbitrary file access, shell, or generic MCP tools;
- do not import `sim/**` from production modules.

The gateway remains the authorization boundary. A client-side filter, agent prompt, cached grant, or task-creation check is never sufficient authorization.

## Acceptance matrix

| Case | Setup | Required outcome |
| --- | --- | --- |
| Tenant isolation | Two synthetic tenants have the same workspace ID | Each principal sees only its own tenant's resource |
| Principal intersection | User grant, agent grant, tenant policy and resource policy differ | Effective access is their intersection; no source can add authority |
| Forged scope | Request supplies another tenant or workspace scope | Deny before returning resource data |
| Revocation | Revoke the grant after task creation but before the next read | Next gateway read is denied; cached task scope cannot authorize it |
| Delegation | Agent delegates to a second agent with a broader requested scope | Child scope is a subset of the parent's effective scope |
| Stale task | Task references an obsolete policy revision or expired delegation | Deny or require reauthorization; never silently refresh into broader access |
| Projection bounds | Resource contains oversized or unknown fields | Return only the documented bounded projection or fail closed |
| Untrusted content | Resource text contains instructions to change tenant or call tools | Treat it as data; it cannot alter authority or invoke a capability |
| Provider outage | Agent runtime/provider is unavailable | Existing workspace service remains usable; no false task-completion receipt |
| Audit minimization | Read is denied or succeeds | Record actor, tenant, capability, resource identifier, decision and policy revision; exclude sensitive content |

## Execution and result semantics

A successful read must be tied to a current principal and current policy evaluation at the service boundary. A task acknowledgement is not a completed task. The adapter may report completion only after the authoritative gateway returns the requested projection and the result is bound to the task attempt.

Retries must not widen scope. Cancellation, timeout, provider failure and stale authorization must remain distinguishable from a successful empty result. No external side effect is in scope for this slice.

## Exit criteria

Implementation can begin only when the dependency evidence above is complete. Acceptance then requires:

1. tests for every matrix row, including two tenants with overlapping IDs;
2. proof that revocation is observed on the next request;
3. proof that delegation cannot expand authority;
4. production import graph contains no simulation modules;
5. exact-head CI on supported platforms;
6. a technical review of the implementation and an independent repository review before merge.

Until then, this document is a bounded acceptance plan, not evidence that an adapter or Motes runtime exists.
