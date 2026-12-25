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

## Separate integration repositories located

Snapshot: **2026-12-25**. These are independent repositories, not submodules or
proof that their runtime is deployed inside EmergMesh.

### Motes — local workboard and opt-in provider workers

Repository: [Garyu-tt/motes](https://github.com/Garyu-tt/motes), inspected at
[622c554b](https://github.com/Garyu-tt/motes/commit/622c554b38e2bf2cef6b9b84c08fb21ea4a38176)
(2026-12-18).

- [workboard.py](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84c08fb21ea4a38176/workboard.py#L1-L104)
  stores work rows in SQLite. The row contains id, title, capability, payload,
  status, worker, lease_token, lease_until, attempts, timestamps and result.
  claim() defaults to a 120-second lease, expires old leases back to queued,
  and returns a token. submit() checks the exact worker/token and an unexpired
  lease before moving the item to review; review() is a separate owner
  acceptance/requeue step. The [R05 operational notes](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84c08fb21ea4a38176/docs/history/README_R05.md#L27-L33)
  explicitly warn that a provider call can outlive its lease and be duplicated
  after expiry; disabling stops future claims, not an in-flight call. Node
  heartbeat/revocation does not cancel an already running remote process. This
  is a useful local WorkUnit lifecycle, not a distributed/fenced TaskLease
  service with renewal or cancellation.
- [agent_runtime.py](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84c08fb21ea4a38176/agent_runtime.py#L1-L92)
  keeps provider runtime and daily-usage rows. tick() claims only the
  llm.text capability and requires a payload containing exactly prompt and
  external_allowed: true; it bounds prompt length, reserves the configured
  provider budget, and submits a bounded result for review. That boolean is an
  explicit execution gate in the worker protocol, not a human identity,
  policy decision or capability grant.
- [catalog.py](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84c08fb21ea4a38176/catalog.py#L1-L27)
  bootstraps 17 provider slots and creates agent-{provider} records described
  as draft passports that are not enabled. No typed AgentPassport object or
  complete principal/tenant/capability/expiry/revocation schema is present in
  this inspected snapshot.
- [compute_nodes.py](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84c08fb21ea4a38176/compute_nodes.py#L1-L78)
  has owner-issued node identities and scoped task claims, but its allowlist is
  currently only voxel.anatomy. This is not a generic shell or general-purpose
  employee tool registry.
- [server.py](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84c08fb21ea4a38176/server.py#L35-L48)
  and [its listener](https://github.com/Garyu-tt/motes/blob/622c554b38e2bf2cef6b9b84fb21ea4a38176/server.py#L195-L204)
  show a loopback-only HTTP admin surface and a first-run admin/admin credential
  that requires rotation. It must not be exposed as a network-wide authority or
  embedded as a shared credential.

### Agora — BYOK Android client and optional tools

Repository: [Garyu-tt/Agora](https://github.com/Garyu-tt/Agora), inspected at
[5b4a8bcd](https://github.com/Garyu-tt/Agora/commit/5b4a8bcdaed19547837353fbc2da1662237f728d)
(2026-12-01; upstream author newo-ether).

- The [README](https://github.com/Garyu-tt/Agora/blob/5b4a8bcdaed19547837353fbc2da1662237f728d/README.md#L31-L53)
  describes a BYOK Android client. Conversations are app-managed locally;
  requests go directly to the selected provider. Optional capabilities include
  MCP, Tasks/Loops, search, memory, local models, remote shell/files and durable
  Conch jobs.
- The [architecture guide](https://github.com/Garyu-tt/Agora/blob/5b4a8bcdaed19547837353fbc2da1662237f728d/ARCHITECTURE.md#L353-L361)
  separates tool providers by capability. Its
  [remote-shell boundary](https://github.com/Garyu-tt/Agora/blob/5b4a8bcdaed19547837353fbc2da1662237f728d/ARCHITECTURE.md#L427-L444)
  supports Conch HTTP jobs and direct SSH with host-key trust. Conch uses
  signed ephemeral-key/AES-GCM application-layer protection when an API key is
  configured; without one, the endpoint receives plain JSON and relies on HTTPS.
  The [persistence notes](https://github.com/Garyu-tt/Agora/blob/5b4a8bcdaed19547837353fbc2da1662237f728d/ARCHITECTURE.md#L397-L401)
  also say Android Keystore AES-GCM is the normal secret envelope, but legacy
  plaintext values and an encryption-failure plaintext fallback remain possible;
  do not treat at-rest encryption as unconditional.
- The [MCP contract](https://github.com/Garyu-tt/Agora/blob/5b4a8bcdaed19547837353fbc2da1662237f728d/development/mcp-tools.md#L9-L16)
  says MCP is disabled by default. When enabled, the client exposes fixed
  list/search/call operations; a call uses an exact registry tool_id, and the
  remote server remains responsible for validating its tool-specific schema.
  The client does not route caller-supplied URLs, credentials or remote names.
- The [development invariants](https://github.com/Garyu-tt/Agora/blob/5b4a8bcdaed19547837353fbc2da1662237f728d/development/README.md#L27-L57)
  make Room the durable source of truth, use a mailbox/reducer as the
  in-process transition authority, and bind provider/tool work to an exact
  durable Run. Those are strong client lifecycle controls, not a cross-product
  identity provider or Security Fabric.

### Integration decision

Motes is the existing candidate for WorkUnit scheduling and provider-worker
reuse; Agora is an optional BYOK interaction/tool client. Neither should be
treated as the authority for EmergMesh resource permissions. Before connecting
them, the design still needs a formal AgentPassport schema, an explicit
capability registry, lease fencing/heartbeat/cancellation semantics, live human
identity and membership checks, and a Security Fabric decision that is
revalidated at the native service boundary. Motes' external_allowed field,
Agora's tool toggles, provider identity and model-generated text are not
substitutes for that decision.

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
| Motes / Agora | Separate source repositories are now located and pinned below | Motes provides a SQLite workboard, short task leases and an opt-in LLM worker; Agora is a BYOK Android client with optional MCP and remote-shell tools. Neither supplies the missing cross-tenant Security Fabric or a complete employee authorization contract. |

## Authority matrix for the proposed task flow

| Concern | Authoritative owner | Companion/Motes rule |
|---|---|---|
| Human identity and current membership | Existing identity authority (to be identified during deployment inventory) | Never accept identity, tenant or role from task text or a client payload. |
| Agent identity/persona/provider | Motes agent_runtime and catalog records (draft; no formal AgentPassport type in the inspected pin) | Persona and model selection do not grant access; a draft provider record is not an enabled principal. |
| Effective permission | Existing Security Fabric/policy authority, after its live contract is identified | Compute the intersection of current human entitlements, agent grants, tenant/resource policy, explicit delegation and runtime limits. Default deny. |
| Resource state and ownership | Native service owner for the resource; graph is a scoped discovery/index | Re-read authoritative state and current ownership at execution; do not infer permission from graph edges. |
| Task lifecycle and scheduling | Motes SQLite workboard with capability string, worker, lease token/expiry and owner review | Reuse the lifecycle rather than adding a scheduler; add fencing, heartbeat and cancellation before treating it as a production distributed lease. |
| External side effects | Native service API plus its own audit/receipt | Bind approval to exact capability, arguments, destination and policy revision; use idempotency and reconcile uncertain outcomes. |
| UI and user confirmation | Companion | Show pending, approved, executing, succeeded, failed and uncertain as distinct states; acknowledgement is not completion. |
| Evidence and audit | Service owner plus existing durable journal/receipt boundaries | Record principal, agent, capability, resource scope, policy decision, approval and observed result; keep sensitive content out of infrastructure logs. |

## Required inventory before runtime implementation

1. Motes and Agora repositories are now located and pinned above. Finish the remaining contract inventory: formal AgentPassport, capability grants, TaskLease fencing/heartbeat/cancellation, identity and Security Fabric enforcement.
2. Locate the current identity and Security Fabric implementations; distinguish design documents, synthetic adapters and live authority. Record where membership changes and revocation are enforced.
3. Inventory Companion's task/chat surfaces and its native service adapters. Keep the accepted visual baseline; do not create another employee client.
4. Map each proposed capability to exactly one native service owner, schema/version, read/write class, confirmation class, idempotency key, audit receipt and rollback/reconciliation procedure.
5. Record missing contracts explicitly. Do not fill a gap with caller-supplied identity, a privileged generic shell, a second scheduler, shared credentials, or model-side policy.

## Staged implementation and acceptance

- **Stage 0 — inventory:** Motes and Agora source pins and current contracts are recorded above. Finish native service ownership, live identity and Security Fabric inventory; no runtime changes until those live authorities are identified.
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

The repository already documents useful graph, scoped-gateway, transactional-store, outbox/receipt and Companion interaction boundaries. Those are foundations, not a complete agent authority plane. Motes and Agora are now located: Motes supplies a local SQLite workboard and an explicitly opted-in LLM worker; Agora supplies a BYOK Android client with optional MCP and remote-shell tools. Neither is a complete cross-tenant employee authorization plane. The next gate is a versioned authority ADR grounded in live identity, Security Fabric and native-service owners; implementation should extend existing contracts rather than invent replacements.
