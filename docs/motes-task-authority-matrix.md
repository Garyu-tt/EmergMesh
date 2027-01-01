# Motes task authority and revocation matrix

## Status and scope

This is a design and acceptance artifact for the Motes/Companion laboratory workstream. It does not establish production authorization, identity enrollment, external dispatch, or a deployed policy decision point.

## Authority is an intersection

A task may execute only within the intersection of all applicable constraints:

- authenticated human principal and current tenant membership;
- selected organization/workspace and resource scope;
- agent identity and its explicitly granted capabilities;
- task delegation, purpose, deadline, and execution budget;
- current service-owned resource policy;
- runtime and worker isolation constraints.

Agent persona, model, provider, worker, or organizational title is not an authority source. Agent-to-agent delegation can narrow scope but cannot expand it.

## Enforcement matrix

| Boundary | Required binding | Deny condition | Evidence |
| --- | --- | --- | --- |
| Task creation | principal, tenant, target, purpose | missing or ambiguous identity/scope | accepted request record |
| Queue claim | WorkUnit, lease/fence, capability revision | stale lease, revoked membership, exhausted budget | claim decision |
| Data read | tenant, resource, field/data class | cross-tenant or ungranted resource | service read receipt |
| Draft creation | capability schema, destination scope | invalid args or destination outside delegation | draft identifier |
| External effect | exact parameters, destination, approval | stale/altered approval, revoked grant, uncertain prior dispatch | idempotency key and service receipt |
| Reconciliation | reservation, tenant, service receipt | mismatched identity or unverified outcome | reconciliation record |
| Result projection | requester and visibility scope | result contains unauthorized data | scoped result receipt |

## Revocation rules

1. Membership, grant, resource-policy, or capability-schema changes invalidate queued work that relied on the previous revision.
2. Re-evaluate authority immediately before each data access and each externally visible effect.
3. Approval binds to a canonical digest of capability, arguments, destination, resource scope, policy revision, and expiry. Any change invalidates it.
4. Revocation before dispatch prevents dispatch. Revocation after dispatch cannot prove the effect did not occur; retain an uncertain state and reconcile with the owning service.
5. Lease expiry is not evidence that a worker stopped or an effect was not delivered. Fencing must be enforced by the resource-owning boundary.

## Untrusted content

Ticket, email, chat, web, file, and model output are data, never authorization. Structured arguments must be schema-validated; destinations and returned data must be checked against the task's effective scope. Prompt text cannot grant capabilities, approve actions, change tenant, or override policy.

## Acceptance scenarios

- Two synthetic tenants with overlapping resource and WorkUnit identifiers.
- Employee, manager, and administrator personas with deliberately different effective grants.
- Membership and capability revocation after queueing but before claim and before dispatch.
- Agent-to-agent delegation that attempts to widen scope.
- Approval replay after changing one argument, destination, or policy revision.
- Prompt-injection strings embedded in ticket, file, and web content.
- Worker crash before dispatch, after dispatch, and before receipt persistence.
- Cross-tenant reads, memory retrieval, recording access, and secret access all denied.
- Service unavailable: task remains pending/uncertain and is never reported complete without authoritative evidence.

## Non-goals

This matrix does not authorize shell access, unrestricted administration, private conversation/recording access, production deployment, or real external effects. Native service owners remain authoritative for their domains.
