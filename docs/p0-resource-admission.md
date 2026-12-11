# P0 resource admission: one disposable Windows workspace

Status: proposed operator procedure, not a capacity claim or permission to deploy. Refs #377. Use before the [P0 pilot scope](p0-scope-evidence.md) decision and in addition to the [delivery plan](delivery-plan-2026-12-09.md). Never substitute synthetic resources for native observations. Keep actual inventory, licenses, tenant identifiers and evidence references in the approved private operator record, not Git.

## Contract and authority

Use the existing [workspace resource contract](workspace-access-standard.md) and [placement policy](economy-standard.md). The native node adapter observes available capacity and health; Scheduler owns reservations and admission; Security owns grants; Storage owns backup and retention policy; Core coordinates. Atlas and UI display those authoritative results. This procedure does not add a scheduler, grant or inventory database.

One approved node and one disposable Windows workspace only. Reserve resources for the node, control plane, network, storage and independent recovery before admitting the workspace. Do not count overcommit, KSM savings, thin-provisioned logical size or expected compression as guaranteed physical capacity. CPU entitlement, RAM, physical storage, I/O and network are separate constraints; a surplus in one does not compensate for a deficit in another. Do not count an unavailable GPU or missing license as capacity.

## Private evidence to collect before admission

| Item | Record and acceptance |
| --- | --- |
| Scope and observation | Exact candidate, authorized node and workspace profile, timestamp, authoritative native source, freshness bound and responsible operator; reject stale or missing observations. |
| CPU | Compatible virtualization and guest architecture, allocatable CPU entitlement, existing commitments, host/service and recovery reserve, requested guaranteed workspace entitlement; record scheduling/latency constraints separately. |
| RAM | Physical allocatable bytes, committed floors, protected service and recovery reserve, requested workspace floor; no credit for anticipated deduplication. |
| Storage | Physical allocatable bytes per relevant volume, commitments, minimum guest writable space, image/cache growth, backup staging and recovery reserve; check both source and independently recoverable destination, including configured I/O limits. |
| Network | Measured path and available bandwidth in each applicable direction, existing commitments and reserve, applicable latency/loss and isolation policy; test remote desktop and microphone against separately agreed criteria. |
| GPU if required | Native device/profile capability, available compatible allocation and applicable driver/license constraints; if not required, explicitly exclude from approved workspace profile. |
| Software and service rights | Owner confirms applicable Windows/guest, virtualization, remote-access and selected application/service entitlements for this exact intended use and duration; record private evidence and expiry. Unknown entitlement blocks dependent use; no assumed grant from a successful install. |
| Backup and retention | Owner-approved retention and deletion policy, measured backup/staging footprint, independent destination and recovery access; verify isolated restore and capacity needed by that restore. Unknown retention or restore reserve blocks dependent admission. |

Use consistent units within a resource dimension. For each independently constrained pool, subtract existing guaranteed commitments and any protected reserve not already excluded from allocatable capacity; the remainder must cover the new workspace floor. Document what the native allocatable value already excludes to avoid double subtraction. Do not add incompatible pools or compare physical bytes to logical provisioned bytes. Separately satisfy compatibility, freshness, measured QoE, policy and recoverability; the arithmetic alone is not an admission grant.

## Authorized disposable-lab acceptance

1. **Baseline:** record native observations and approved floors/reserves before provisioning. Agree on measurable thresholds and the test window; keep independent native access available.
2. **Admit:** with valid authorization and all prerequisites satisfied, request exactly one workspace via the supported path. Compare actual reservation and observed placement with the approved profile; check that protected service and recovery headroom remains.
3. **Refuse:** using a disposable test profile, request a floor above an applicable available dimension, or use stale/unknown evidence. Expect explicit refusal or queue with reason, no unauthorized reservation or workspace creation, and no reduction of existing guarantees. Do not exhaust a live host to test refusal.
4. **Recheck:** before start or retry, obtain fresh native evidence and confirm the reservation still applies to the same node/profile. Changed eligibility requires a new admission decision; never silently relocate or overcommit.
5. **Recover and release:** stop and remove only the authorized disposable workspace using the supported lifecycle; reconcile reservations against native state, verify protected headroom is restored and preserve required recovery evidence. Use the [exit and recovery standard](exit-recovery-standard.md).

6. **Competing admission and replay:** after step 5 releases the original reservation, use two authorized synthetic requests for one remaining workspace slot in the disposable lab, with distinct request IDs and a constrained test quota (never exhaust real resources). Each request individually fits but their combined floors do not. Synchronize submissions after the same initial observation through the supported Scheduler boundary. Require exactly one committed reservation if both requests remain eligible, an explicit refusal or queue for the other, and native observations consistent with the winning reservation. Replay the winner with the same identity, ID and payload; require the existing result, no additional allocation and unchanged protected reserves. Reuse its ID with a changed floor; require explicit conflict without modifying the reservation. Capture authoritative reservation IDs and before/after allocation in private evidence. Release the winner before retrying the losing request with fresh evidence; confirm admission if all constraints still hold, then repeat step 5 cleanup. Never provision two workspaces. If atomic admission or replay cannot be exercised on the native path, record NOT RUN and block the dependent pilot; a synthetic race alone is diagnostic.

Record each step PASS, FAIL or NOT RUN with exact candidate, scope, verifier, timestamp and private evidence reference. OUT OF SCOPE is only valid for an explicitly excluded dependency not required by this pilot. If a prerequisite is absent or an invariant fails, stop new admission, retain recovery access, reconcile through the supported owner, and record NO-GO for dependent use. No automatic procurement, license changes, resource reclamation, or production workload disruption.

No capacity numbers, entitlement confirmations, actual lab results or owner approval are asserted by this document. Rollback of the document is a Git revert; any actual lab rollback requires its separately authorized lifecycle and recovery procedure.
