# Motes source discovery: R13 evidence

Status: source-discovery record for the R13 working branch. This document does not create a runtime contract, grant a capability, or authorize deployment.

## Revision and method

- Repository: `Garyu-tt/EmergMesh`
- Inspected revision: `57c7345cdae88fa7a5106e78b546e2b32a2cffac`
- Tracked tree: recursively enumerated from that exact revision.
- Text search: checked the tracked paths and the available GitHub code-search index for the owner-named contract `TaskLease`.
- Policy: `AGENTS.md` and `docs/engineering-standard.md` on the inspected revision.

The tracked tree contains no implementation path named or clearly dedicated to `WorkUnit`, `AgentPassport`, `CapabilityRegistry` / capability registry, or `TaskLease`. GitHub code search for `TaskLease` in this repository returned zero indexed matches. This is a bounded repository observation, not proof that no implementation exists in another repository, unindexed branch, private dependency, or external service.

## What is actually present

| Source | Verified responsibility | What it does not establish |
| --- | --- | --- |
| `api/workspace-gateway.mjs` | In-process R05 gateway; receives a host-injected principal verifier; validates an exact principal/grant envelope; exposes list/get and desired-state freeze/thaw operations. | Network authentication, production identity, membership lookup, expiry/revocation authority, agent passport, work scheduling or lease ownership. |
| `core/store.mjs` | SQLite control-state revision, operation journal, outbox and receipt persistence; synchronous trusted authorization/transition hooks. | Motes WorkUnit lifecycle, TaskLease fencing or distributed ownership. |
| `core/delivery.mjs` | Lab delivery reservation/receipt helpers used by the R06 store. | Exactly-once external effects or a general-purpose agent execution queue. |
| `sim/*.mjs` | Explicitly isolated simulation modules. | Production authority; repository policy forbids importing simulation into production modules. |

The R05 gateway's verifier is an injected function, not an identity provider. Its synthetic test principals are evidence for the local validation boundary only. The R06 outbox and receipts remain a single-node lab mechanism and must not be promoted into a Motes scheduler by renaming or wrapping them.

## Adapter decision

**Do not implement a Motes runtime adapter against guessed interfaces.** There is no source-backed owner/API/persistence contract for the four named components in the inspected repository revision. Building a second identity registry, capability registry, queue or lease store would duplicate authority and violate the repository's engineering constitution.

Before an adapter can be selected, the contract owner must provide for each component:

1. canonical repository and source revision;
2. public API/schema and compatibility/versioning rules;
3. sole state/persistence owner and transaction boundary;
4. authorization and tenant-scoping enforcement points;
5. expiry, revocation, fencing and crash/recovery semantics;
6. positive, denial, stale, concurrent and recovery tests;
7. the native domain service and receipt authority for each proposed capability.

## Next acceptance gate

The first implementation slice remains read-only workspace projection, and only if it can call the existing R05 gateway without introducing a second identity or state authority. Acceptance must prove two synthetic tenants with overlapping workspace IDs, forged tenant denial, revoked grant denial at the next request, bounded projection, and no simulator imports in production.

Until the source owners and contracts are pinned, this record is a verified gap report—not an implementation claim or production-readiness statement.
