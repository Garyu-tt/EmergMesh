# Motes source evidence register

Status: acceptance worksheet; no runtime capability or deployment authorization.

Parent scope: [Motes epic #1692](https://github.com/Garyu-tt/EmergMesh/issues/1692) and [authority inventory](motes-authority-inventory.md).

## Purpose

The authority inventory intentionally names several contracts without asserting that their implementations are present or production-ready. This register is the required bridge from an architectural row to inspectable source evidence. Complete one record per implementation; do not fill a field from an issue title or design document when source evidence is required.

## Required record

| Field | Required evidence |
| --- | --- |
| Contract / capability | Exact public type, operation and version |
| Owning source | Repository-relative source path and line range |
| Revision | Full commit SHA containing the inspected implementation |
| State owner | Component that is authoritative for the state, not merely a cache or projection |
| Caller boundary | Trusted identity/scope source and how caller-controlled fields are excluded |
| Enforcement point | Exact check before protected read or effect; include the revocation/membership recheck |
| Persistence | Transaction/store owner, uniqueness constraints and rollback behavior |
| Replay / idempotency | Key scope, duplicate behavior and conflict behavior |
| Evidence | Test paths, exact commands, workflow run IDs and exact tested SHA |
| Limitations | Missing adapters, external authority, unsupported failure modes and deployment restrictions |

## Contract records to complete

### WorkUnit

- Required: immutable requester, tenant, selected agent, purpose, deadline and policy revision binding.
- Required: explicit lifecycle transitions and terminal outcomes.
- Required negative evidence: caller cannot rewrite identity, tenant or task origin after creation.
- Status: source owner and implementation revision not yet pinned.

### AgentPassport

- Required: identity provenance, tenant ownership, lifecycle/revocation and separation from model/provider/persona.
- Required negative evidence: changing persona/provider does not change effective authority.
- Status: source owner and implementation revision not yet pinned.

### Capability registry

- Required: versioned schema, service owner, side-effect class, scope, idempotency and result contract.
- Required negative evidence: unknown version, malformed arguments and stale policy fail closed before adapter invocation.
- Status: source owner and implementation revision not yet pinned.

### TaskLease

- Required: atomic claim/renew/complete, fencing token and stale-owner rejection.
- Required negative evidence: reentrant callbacks, clock failure, revocation and stale lease cannot publish a result.
- Status: source owner and implementation revision not yet pinned.

## Evidence rules

1. Record the full source SHA, not a moving branch name.
2. A test proves only the behavior it executes. A mock verifier does not prove a real identity provider or revocation feed.
3. A passing local test is not an independent review. A workflow pass must identify the exact tested commit.
4. A missing workflow, skipped test or unavailable service is **not tested**, not PASS.
5. Do not run against real tenants, credentials, recordings, external services or production state.
6. Keep each implementation record separate when ownership or persistence differs.

## Exit gate

Runtime adapter selection remains blocked until all four contract records identify source owners and exact revisions, and the synthetic two-tenant acceptance cases in the authority inventory pass at the protected execution boundary. Any unimplemented item must remain an explicit gap; this worksheet does not authorize filling it with a parallel identity, scheduler or permission system.
