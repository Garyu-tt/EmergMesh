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

## Task lifecycle state machine

The task record is authoritative; client labels and provider callbacks are projections only. Transitions below must be compare-and-swap against the current task version and, after lease acquisition, the current fencing epoch.

| State | Allowed next states | Transition guard | Durable evidence |
|---|---|---|---|
| `submitted` | `rejected`, `planned`, `cancelled` | Authenticated requester, tenant and organization resolved; schema version accepted | Request ID, principal binding, tenant and request digest |
| `planned` | `rejected`, `awaiting_approval`, `ready`, `cancelled` | Capability schema and resource scope validated; policy evaluated against current entitlements | Plan digest, capability versions, policy revision and decision |
| `awaiting_approval` | `rejected`, `ready`, `cancelled` | Required approver authorizes the exact plan digest, destination and policy revision | Approval identity, digest, expiry and policy revision |
| `ready` | `running`, `cancelled`, `expired` | Fresh policy check passes; deadline and quota valid; no stale approval | Dispatch intent and policy decision |
| `running` | `succeeded`, `failed`, `uncertain`, `cancelling` | Current lease epoch/fencing token; service adapter validates typed command and idempotency key | Attempt ID, lease epoch, adapter receipt or explicit error |
| `cancelling` | `cancelled`, `uncertain` | Worker confirms no new effect can begin; in-flight external effect reconciled | Cancellation generation and final observation |
| `uncertain` | `succeeded`, `failed`, `cancelled` | Owning service readback resolves the idempotency key; never blind-retry an external effect | Authoritative receipt/readback and reconciliation decision |
| `succeeded`, `failed`, `rejected`, `cancelled`, `expired` | none | Terminal states are immutable; correction creates a new task linked to the prior task | Terminal result and audit reference |

### Transition invariants

- A state transition is persisted before it is reported to Companion. A client acknowledgement is never evidence of execution.
- Every dispatch checks the current principal membership, agent passport lifecycle, capability grant, resource policy, task deadline and approval digest. A task's submission-time decision is not reusable authorization.
- Lease renewal increments or preserves the authoritative epoch according to the TaskLease contract. A worker with an older epoch cannot begin another side effect, even if it still holds local task data.
- Idempotency keys are stable across retries of the same logical effect and are scoped by tenant, service capability and task. A changed payload or destination must use a new approval and must not reuse the old key.
- If dispatch may have reached a service but its receipt was lost, the task enters `uncertain`; reconcile by the service's idempotency/readback API before deciding whether another attempt is safe.
- Cancellation prevents future dispatch. It does not claim rollback of an already accepted external send, call or provisioning operation.
- Terminal result reporting requires an owning-service receipt or readback reference. Provider text, tool-call output and simulator-only evidence cannot produce `succeeded`.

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


## Executable lifecycle conformance cases

The following cases are release-blocking for a runtime implementation. They are intentionally expressed as observable state/evidence requirements so they can be implemented against the existing WorkUnit and TaskLease owners without introducing a second scheduler.

| Case | Setup | Required outcome | Forbidden outcome |
|---|---|---|---|
| Stale task version | Two workers read version N; worker A commits N+1 before worker B | B's compare-and-swap fails; B reloads authoritative state | Both transitions commit |
| Stale lease epoch | Worker A pauses; lease expires and worker B acquires a newer fencing epoch | A cannot begin another side effect after resuming | Local lease data authorizes A |
| Revocation before dispatch | Capability or membership is revoked after planning but before dispatch | Fresh policy evaluation denies dispatch and records the decision | Submission-time grant is reused |
| Approval drift | Plan arguments, destination, approval digest or policy revision changes | Approval is invalidated and task returns to an approval-required/rejected path | Old approval authorizes changed parameters |
| Lost receipt | Adapter accepted an idempotent effect but caller lost the response | Task becomes uncertain; adapter readback resolves the same idempotency key | Blind second external send |
| Cancellation race | Cancellation arrives while an adapter call is in flight | No later dispatch starts; in-flight outcome is reconciled | Cancellation is reported as rollback |
| Terminal replay | A terminal task receives a delayed worker callback | Callback is rejected or recorded as stale evidence without changing terminal state | Terminal state is reopened |
| Duplicate completion | Same adapter receipt is delivered twice | One terminal transition and one audit result are persisted | Duplicate operation/outbox result |

### Required evidence per case

- Assert the authoritative task version and TaskLease fencing epoch before and after the attempted transition.
- Assert the owning service's effect count and idempotency record, not only the Companion response.
- Assert the audit record identifies the actor, capability, resource scope, policy revision and adapter receipt without copying secrets or full prompt contents.
- Run each concurrency case with both completion orders and with a restart between dispatch and reconciliation where the storage contract permits it.
- Label simulator-only receipts as simulator evidence; they cannot satisfy production acceptance.

These cases qualify transition behavior only. They do not establish distributed exactly-once delivery; that claim requires the owning adapter's durable idempotency/readback contract and fault-injection evidence.

## Memory partition conformance cases

Memory retrieval is an independently authorized data access, not a side effect implicitly covered by task creation or by an agent's conversational context. The following cases are required before any persistent memory adapter is enabled:

| Case | Setup | Required outcome | Forbidden outcome |
|---|---|---|---|
| Same-tenant user isolation | User A writes a private memory; User B in the same tenant queries an overlapping topic | B receives no A-owned memory unless an explicit sharing grant covers that memory and purpose | Tenant membership alone exposes another user's memory |
| Agent isolation | Agent A writes task-scoped context; Agent B runs a task for the same requester | B receives only memory explicitly shared with B and the current task scope | Shared requester identity implicitly shares every agent memory |
| Task isolation | Two tasks for the same user run with different purposes and resource scopes | Retrieval filters by the current task's authorized purpose and resource scope | A prior task's attached records silently flow into a new task |
| Revoked sharing | A memory-sharing grant is revoked after indexing but before retrieval | Retrieval denies the item and records the current policy decision | Cached index membership remains an authorization grant |
| Deletion/retention | A user or tenant requests deletion or retention expiry is reached | Retrieval and future indexing exclude the deleted item; deletion evidence is recorded by the owning store | Search caches or derived indexes continue serving deleted content |
| Cross-tenant collision | Two tenants use identical user, agent and task identifiers | Each tenant resolves only its own partition and encryption/key scope | Identifier equality crosses a tenant boundary |

### Required memory evidence

- Assert the resolved tenant, requester, agent, task and purpose tuple at the storage adapter boundary.
- Assert the effective sharing grant and policy revision at retrieval time, not only at write/index time.
- Test both direct lookup and semantic/vector retrieval paths against the same negative fixtures.
- After revocation or deletion, test warm caches, rebuilt indexes and process restart; label any adapter path that cannot prove exclusion as unavailable.
- Audit the decision and stable memory reference without copying memory text, secrets or prompt contents into infrastructure logs.

These cases define an acceptance boundary; they do not claim that the current repository contains a production memory store or that indexing, deletion and cryptographic erasure are already implemented.


### Retrieval authorization and cache protocol

A memory adapter must apply the following order for every retrieval request:

1. Resolve the requester, tenant, agent passport, task and purpose from authenticated execution context. Ignore tenant or principal identifiers supplied only in the query payload.
2. Ask the existing policy authority for the current read decision and sharing scope. A decision cached at task submission or index time is not reusable.
3. Construct the storage partition from the authoritative tenant and owner scope. Apply task/resource filters before returning candidate identifiers to the caller.
4. Revalidate the current grant for each candidate before materializing its content. A vector-search match is a candidate, never an authorization decision.
5. Return only authorized records and attach a minimal provenance reference: memory ID, owner scope, policy revision and retrieval decision ID.
6. Record denied cross-scope attempts without logging the memory text, embedding, prompt or secret-bearing metadata.

Cache rules:

- Cache keys must include the complete authoritative scope tuple and the policy/grant revision; a user ID or tenant ID alone is insufficient.
- Revocation must invalidate or bypass positive authorization cache entries before the next retrieval. If the policy authority is unavailable and freshness cannot be established, fail closed.
- Deletion creates an authoritative tombstone before asynchronous index cleanup begins. Retrieval checks the tombstone on both direct and semantic paths, including during index rebuild.
- Rebuilt indexes must consume the tombstone/deletion watermark before becoming queryable. A stale replica or warm cache cannot resurrect a deleted record.
- Cross-tenant deduplication may share immutable storage bytes only if access control, encryption-key scope, retention and deletion semantics remain tenant-isolated. Deduplication metadata must not disclose another tenant's existence.

Acceptance must inject revocation and deletion between candidate selection and content materialization, then repeat against warm cache, cold cache, rebuilt index and process restart. The required result is denial with no content bytes exposed. If an adapter cannot enforce this ordering, persistent memory retrieval remains disabled.
