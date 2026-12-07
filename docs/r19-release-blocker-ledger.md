# R19: release blocker ledger and epic traceability

Status: proposed consolidation for [R19 #377](https://github.com/Garyu-tt/EmergMesh/issues/377). This is a decision aid, not a release or a live-lab authorization. Baseline for this inventory: `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9` on `architecture/r03-simulator`. Do not treat this parent as a newly accepted candidate.

Use the [delivery plan](delivery-plan-2026-12-09.md), [P0 scope/evidence checklist](p0-scope-evidence.md) and [offline handoff](offline-candidate-handoff.md) as the controlling procedures. This ledger maps epics to those procedures; it does not introduce a second authority or duplicate a state machine. Names in the owner column describe proposed domain responsibility, not a human assignment or a new runtime.

| Epic | Domain owner | Dependency for limited human workspace pilot | Unresolved evidence or disposition |
| --- | --- | --- | --- |
| [#363](https://github.com/Garyu-tt/EmergMesh/issues/363) Motes | Motes | Optional | Keep off the P0 critical path; no dependency on distributed AI or agent scheduling. |
| [#364](https://github.com/Garyu-tt/EmergMesh/issues/364) Estate | Core / native recovery adapters | Only independent recovery and workload identity | Private approved inventory and native recovery access required; no estate-wide cutover in P0. |
| [#365](https://github.com/Garyu-tt/EmergMesh/issues/365) Atlas | Atlas read-only resolver | Scoped read-only inventory | Authenticate inventory queries, resolve references against authoritative domains, demonstrate isolation; graph edges grant no access. |
| [#366](https://github.com/Garyu-tt/EmergMesh/issues/366) Access client | Network / workspace access adapters | Secure network and remote desktop | Authorized real client and selected tunnel mode, isolation, disconnect and reconnect evidence. Advanced adaptive failover deferred. |
| [#367](https://github.com/Garyu-tt/EmergMesh/issues/367) Workspaces | Workspace lifecycle | Required | Stable identity, scoped provisioning, connect/freeze/thaw where in scope, graceful stop and recovery on disposable Windows workspace. |
| [#368](https://github.com/Garyu-tt/EmergMesh/issues/368) Storage | Storage | Required | Independent copy/restore with observed integrity, retention decision, measured recovery objectives and effect reconciliation. |
| [#369](https://github.com/Garyu-tt/EmergMesh/issues/369) Security | Security | Required | Real scoped authentication, grant/revoke, network policy, negative isolation and safe rollback; no synthetic booleans as native evidence. |
| [#370](https://github.com/Garyu-tt/EmergMesh/issues/370) Node | Node runtime | One standalone node | Reproducible authorized setup, capability observation, native maintenance access and safe rollback. Fleet/HA deferred. |
| [#371](https://github.com/Garyu-tt/EmergMesh/issues/371) Scheduler | Scheduler | Basic resource admission | Approved resource inventory, explicit floors, capacity refusal and bounded recovery admission. Elastic fleet placement deferred. |
| [#372](https://github.com/Garyu-tt/EmergMesh/issues/372) Media | Media / guest companion | Basic microphone and SIP | Actual end-to-end microphone and SIP checks recorded separately; advanced voice processing deferred. |
| [#373](https://github.com/Garyu-tt/EmergMesh/issues/373) Observability | Domain owners / observability projection | Basic diagnostic and recovery evidence | Exact build, observed failures and operator-readable evidence. Autonomous remediation deferred. |
| [#374](https://github.com/Garyu-tt/EmergMesh/issues/374) Control center | UI / authorized API | Simple administration | Authorized read and lifecycle controls with audit; UI cannot become independent authority. Broad UX deferred. |
| [#375](https://github.com/Garyu-tt/EmergMesh/issues/375) Bootstrap | Node runtime / bootstrap adapter | Single-node reproducible lab setup | Pinned prerequisites, clean install, explicit rollback; staged estate deployment deferred. |
| [#376](https://github.com/Garyu-tt/EmergMesh/issues/376) Recovery | Storage / independent recovery adapters | Required | Independently witnessed restore and recovery access when primary control path is unavailable. Estate-wide disaster drills deferred. |

## Decision procedure

1. Pin the proposed candidate and collect exact-head CI, offline evidence, independent review and rollback instructions. A preview or green parent is not the candidate. Missing evidence remains NOT RUN.
2. Resolve the P0 owner and dependency decisions (including network implementation, retention, capacity and licensing); do not infer that this ledger settles them.
3. Obtain separate explicit permission for an isolated disposable lab. Record the approved scope and environment privately. Do not put real inventory, credentials or tenant data in this repository.
4. For every applicable pilot dependency, record PASS, FAIL, NOT RUN or an explicitly justified OUT OF SCOPE in the existing pilot checklist. Each PASS needs actual evidence, exact build, verifier and date. An omitted dependency is not automatically out of scope.
5. If any required dependency is FAIL or NOT RUN, record NO-GO for that pilot. An offline candidate may still be delivered with its precise limits; never turn offline success into deployment authority.

No pilot results are asserted here. No real environment was accessed for this inventory. Until the necessary evidence and explicit decisions exist, the pilot cannot be declared GO by this document.

Compatibility: documentation only; no schema, API, dependency, or runtime change. Rollback: revert this document. Acceptance: independently review the mapping against #363–#377 and the actual proposed scope.
