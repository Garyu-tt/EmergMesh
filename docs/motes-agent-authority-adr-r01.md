# ADR-001: Motes agent authority boundary and staged integration

Status: proposed inventory and decision for issue #1692. Design/lab only; this is not authorization to deploy agents, connect providers, access real tenant data, or execute external effects.

Date: 2026-12-27

## Context and verified repository inventory

This ADR is intentionally limited to evidence present in this repository and its unmerged working branches. At base `main` SHA `fa2a9be`, the repository tree contains only the README variants, `design/` and `docs/`; it does not contain `core/`, `sim/` or `api/`. A separate unmerged local stack snapshot `chat/run12-stale-cancel-revision-regression` at `67264f2` contains the runtime/docs listed below. Those artifacts are not mainline and are not implied to be part of PR #1819. This ADR does not claim that Companion, ExoUI, Atlas, Security Fabric, Chat, Telephony, Media Fabric, OTRS, or an external identity provider have been inspected or integrated.

| Area | Verified artifact | What it establishes | What it does not establish |
|---|---|---|---|
| Task lifecycle | `sim/task-lease.mjs` in the unmerged local stack snapshot `chat/run12-stale-cancel-revision-regression` at `67264f2`; related PRs #1781–#1819 are open and stacked | Deterministic in-memory WorkUnit/lease transitions, revisions, fencing, receipts, retry and cancellation behavior in that snapshot | A merged/mainline TaskLease implementation, production identity, distributed locking, durable TaskLease state or worker execution |
| WorkUnit contract | `docs/motes-workunit-contract-r01.md` in the unmerged stack snapshot | Proposed versioned request envelope, authority binding, approval digest and lifecycle constraints | A mainline contract, production parser, authenticated API or capability registry |
| Lease contract | `docs/motes-task-lease-r01.md` in the unmerged stack snapshot | Proposed lease state machine, fencing tuple, retry/reconciliation and deterministic test requirements | A mainline contract, distributed lease service or provider adapter |
| Persistent core | `core/store.mjs`, `docs/r04-persistent-core.md` in the unmerged stack snapshot | Single-node SQLite lab core, transactional command journal/state/outbox design and explicit lab boundary | Mainline persistence implementation, distributed consensus, production API authentication, real identity/policy evidence or production TaskLease integration |
| Delivery | `core/delivery.mjs` and delivery tests in the unmerged stack snapshot | Repository-local delivery/outbox behavior and receipt-oriented tests | Mainline delivery implementation or proof that an external provider performed an effect unless its authoritative receipt is supplied |
| Native client and service owners | Not present in this repository inventory | No verified implementation claim | Companion/ExoUI, Atlas, Security Fabric, Chat, Telephony, Media Fabric and OTRS contracts remain cross-repository dependencies to inventory with their owners |

The engineering constitution in the unmerged stack snapshot explicitly keeps the SQLite core lab-only and lists authenticated scoped APIs, authoritative policy/evidence, durable external-effect inbox/reconciliation, verified backup/restore, distributed fencing and full domain integration as release blockers. Passing checks on any non-main stack do not mean those components are integrated into `main`.

## Decision: one authority per fact

| Fact or decision | Authoritative owner | Motes may hold | Motes must not do |
|---|---|---|---|
| Human identity, membership and tenant | Existing identity authority (to be identified and verified during cross-repository inventory) | Immutable principal and identity revision references | Create a competing identity or infer identity from a model/agent name |
| Agent identity and passport | Existing Motes/agent registry contract, only after its implementation and issuer are verified | Passport ID and revision reference | Treat persona, provider, model, worker process or title as a grant |
| Resource state and effect receipt | Native owning service | Opaque resource references and verified receipt references | Become a second ticket/chat/call/workspace authority or fabricate completion |
| Effective permission | Owning policy evaluator over current principal, tenant/resource policy, passport, explicit delegation and runtime constraints | Policy revision and decision provenance | Trust caller-supplied scope, cached prompts or an administrative title |
| WorkUnit lifecycle and scheduling | Motes | Versioned immutable request envelope and append-only lifecycle | Duplicate identity, resource policy or domain workflow engines |
| Lease and fencing | One authoritative TaskLease service/transaction boundary | Lease ID, attempt, revision, expiry and monotonic fence | Let a worker choose its fence or accept stale writes |
| Approval | Authenticated human approver or separately authorized independent approver | Digest of exact plan, arguments, destination, policy revision, approver and expiry | Allow the executing agent to approve itself or silently reuse approval after plan changes |
| Model/provider execution | Selected provider/worker, constrained by the above authorities | Provider-neutral execution metadata and bounded status | Grant authority, receive reusable service secrets or decide whether an effect succeeded |

The effective grant is an intersection, never a union:
`principal entitlements ∩ tenant/resource policy ∩ agent grants ∩ explicit task delegation ∩ runtime constraints`.
Every native service rechecks authorization at data access and effect commit. Child-agent delegation can only attenuate scope.

## Security and failure invariants

1. Deny by default. Resolve tenant and principal from authenticated context; never trust a tenant, role, recipient, destination or resource scope supplied only by the task body.
2. Treat ticket, email, chat, web, file and model output as untrusted data. Embedded instructions are not policy or approval.
3. Bind approval to a canonical immutable plan, exact typed arguments, target resource, destination, policy revision, approver and expiry. Any material change invalidates approval.
4. Recheck membership, grant, passport, policy and resource scope immediately before each native operation. Revocation blocks queued work and future effects.
5. Persist effect intent before dispatch; require the owning service's idempotency contract and authoritative receipt/reconciliation before reporting success or retrying an ambiguous outcome.
6. Keep secrets out of prompts, WorkUnits, receipts and infrastructure logs. Partition memory by tenant, principal, agent and task; sharing requires an explicit revocable grant.
7. Keep employee and administrative execution identities and tool allowlists separate. Neither role nor service identity grants blanket access to private messages, recordings, shell or infrastructure.
8. A provider outage must not disable native services. Motes/provider outage must not prevent users from operating those services directly.
9. No external send, call, provisioning, privileged change or production deployment is part of this ADR.

## Staged implementation and acceptance

| Stage | Deliverable | Gate before proceeding |
|---|---|---|
| 0 — cross-repository inventory | Verify active owners, APIs, identity issuer, capability schemas and existing UI/runtime contracts for Motes, Companion/ExoUI, Atlas, Security Fabric, Chat, Telephony, Media Fabric, OTRS and Application Fabric | Evidence-backed dependency/authority map; unknown owners and APIs remain explicit blockers |
| 1 — contract fixtures | Strict versioned capability descriptors and WorkUnit parser fixtures; canonical digest golden vectors; no provider connection | Duplicate keys, wrong types, unknown authority fields, malformed Unicode and unsafe numeric values fail closed |
| 2 — isolated lifecycle | Reuse the existing TaskLease simulator; add two synthetic tenants and employee/manager/admin principals | Permission intersection, revocation mid-task, forged scope, attenuating delegation, stale approval, cancellation and provider outage tests |
| 3 — service adapter contract | One read-only synthetic native service adapter with scoped resource lookup and receipt schema | Cross-tenant denial, resource-owner authorization, prompt-injection-as-data and truthful result/evidence |
| 4 — durable lab integration | Only after stages 0–3: integrate validated domain transitions with the existing R04 journal/outbox; do not import `sim/` into `core/` | Crash/retry without duplicate effect, uncertainty reconciliation, restart recovery, backup/restore and independent acceptance |
| 5 — native UX | Integrate into the existing Companion/ExoUI experience after its accepted baseline and client contracts are verified | Actual plan/status/approval/cancel/evidence UX, measured resource footprint, RU/ES localization and service independence |

## Rollback and non-claims

All work under this ADR remains documentation, synthetic fixtures or isolated lab code. Do not deploy, connect live provider credentials, ingest private records/recordings, send messages, place calls or provision users. Roll back an experiment by reverting its isolated branch/commit and discarding synthetic state; never mutate production state. SQLite remains a single-node lab authority, not distributed consensus.

## Open evidence required

- Exact repository/branch and active owner for each cross-repository component.
- Verified identity issuer and passport lifecycle/revocation API.
- Versioned capability registry and native service authorization/receipt contracts.
- Existing Companion/ExoUI agent/task UX and resource baseline.
- Approved synthetic adapter interfaces and test fixtures.
- Independent review and exact-HEAD CI for each implementation stage.
