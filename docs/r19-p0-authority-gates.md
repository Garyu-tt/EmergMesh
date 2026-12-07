# R19 P0 authority, dependencies and evidence ledger

Status: proposed consolidation for [#377](https://github.com/Garyu-tt/EmergMesh/issues/377), not an acceptance record or deployment approval. Baseline: `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9` on architecture/r03-simulator. Review the exact integration candidate again before release. No real topology or credentials belong here.

## Authority and traceability

These are contract boundaries, not claims that adapters exist. Atlas resolves the authoritative graph; it does not own domain state. Core coordinates leases and commands; it does not replace the domain owners. The external Noosphere application is not the internal graph.

| Epic | Authoritative owner / contract | P0 disposition and next evidence |
| --- | --- | --- |
| [#363](https://github.com/Garyu-tt/EmergMesh/issues/363) | Motes: agent identity, work-unit state; Core leases and Scheduler reservations | Optional after P0; prove no LLM or messaging dependency for recovery. |
| [#364](https://github.com/Garyu-tt/EmergMesh/issues/364) | Estate inventory and domain owners: workload passport, placement and writer provenance | P0 read-only authorized inventory; actual inventory stays private. |
| [#365](https://github.com/Garyu-tt/EmergMesh/issues/365) | Atlas: scoped resolver over IDs and observed routes; Security owns authorization | P0 read-only resolver with stale/denied/ambiguous results; verify independent routes. |
| [#366](https://github.com/Garyu-tt/EmergMesh/issues/366) | Access client: session presentation; Security owns VPN/exit policy; adapters own observed routes | P0 actual split/full tunnel where authorized; verify no leak or unsafe fallback. |
| [#367](https://github.com/Garyu-tt/EmergMesh/issues/367) | Workspace lifecycle: durable assignment, epochs and lifecycle; directory owns identity | P0 one disposable workspace, current grants, actual connect/freeze/thaw/recovery. |
| [#368](https://github.com/Garyu-tt/EmergMesh/issues/368) | Storage: dataset/backup manifest, consistency and retention | P0 independent restore; approve RPO/RTO and retention, verify keys available. |
| [#369](https://github.com/Garyu-tt/EmergMesh/issues/369) | Security: scoped grants, trust policy, secret references | P0 real identity, revocation and isolation; native enforcement and rollback. |
| [#370](https://github.com/Garyu-tt/EmergMesh/issues/370) | Node Runtime: enrollment and native capability observations | P0 standalone node and authenticated typed adapter; no duplicate host/guest capacity. |
| [#371](https://github.com/Garyu-tt/EmergMesh/issues/371) | Scheduler: admission, reservations and protected floors | P0 one admitted workspace plus recovery headroom; measure and refuse insufficient capacity. |
| [#372](https://github.com/Garyu-tt/EmergMesh/issues/372) | Media: session and audio policy; adapters own native endpoint evidence | P0 basic microphone, playback and SIP independent of AI/GPU; advanced voice optional. |
| [#373](https://github.com/Garyu-tt/EmergMesh/issues/373) | Observability: timestamped observations and incidents; domain owners authorize actions | P0 health and evidence sufficient for operator decision; automatic healing staged later. |
| [#374](https://github.com/Garyu-tt/EmergMesh/issues/374) | Control Center: scoped presentation and command client, never an authority | P0 minimal operator interface; graph-rich UX later. |
| [#375](https://github.com/Garyu-tt/EmergMesh/issues/375) | Bootstrap: versioned plan and receipts; adapters own native effects | P0 reproducible isolated bootstrap with native independent access and rollback. |
| [#376](https://github.com/Garyu-tt/EmergMesh/issues/376) | Recovery: recovery orchestration, verified backup and restricted independent access | P0 owner-approved isolated restore and rollback; multi-host HA staged separately. |

## Acceptance dependency DAG

Arrows below are evidence prerequisites, not runtime imports. In particular, recovery bootstrap must not need Core, online vault, Atlas live service, Motes, or the workspace it is recovering. Restricted local trust and independently recoverable keys are prerequisites for recovery access, not evidence that those keys are present.

| Gate | Prerequisites | Evidence required (all currently NOT RUN for real pilot in this ledger) |
| --- | --- | --- |
| G0 | none | Explicit owner scope, disposable lab, native access, independently recoverable trust/key plan. |
| G1 | G0 | Independently bootstrappable recovery path and rollback test; document shared failure domains. |
| G2 | G1 | Standalone node, read-only inventory and native capability observations. |
| G3 | G1, G2 | Real scoped identity and enforcement, revocation, tenant isolation, no management lockout. |
| G4 | G2, G3 | Atlas resolves permitted verified routes from authoritative observations, never guessed endpoints. |
| G5 | G2, G3 | Admission with measured capacity, protected floors and recovery headroom. |
| G6 | G4, G5 | One disposable workspace and authorized access, stable ID, actual remote desktop, lifecycle and VPN. |
| G7 | G6 | Actual basic media/microphone/SIP with no dependency on advanced AI. |
| G8 | G1, G3, G5, G6 | Independent backup, isolated restore, reconciliation and rollback with approved RPO/RTO. |
| G9 | G7, G8 | Exact candidate CI, independent technical and operator acceptance, owner go/no-go. |

The offline gates in [P0 scope evidence](p0-scope-evidence.md) and [handoff](offline-candidate-handoff.md) are additional prerequisites, not substitutes for G0–G9. Capture exact SHA, environment, verifier, time and evidence location for each real PASS. A missing prerequisite is NOT RUN; do not mark a dependent gate PASS. A failure or missing real pilot gate implies NO-GO for a scope that depends on it.

## Release blockers and decisions

| Blocker | Resolution owner (role, not assignment) | Closure evidence |
| --- | --- | --- |
| Candidate stack selection | Maintainer + independent reviewer | Pin exact candidate; reconcile overlapping PRs, passing actual-head CI, record rollback and independent approval. |
| Network backend decision | Security / Access | ADR comparing maintained WireGuard, NetBird and NetBind interfaces; actual endpoint support, policy, recovery, licensing. |
| Retention and capacity | Storage / Scheduler / owner | Private inventory and approved RPO/RTO, backup retention and measured capacity with protected floors. |
| Native adapters / identity | Node / Security / Workspace | Authorized disposable lab evidence G0–G6, never infer from simulator booleans. |
| Basic media | Media / operator | G7 on actual supported client and guest, including independent microphone and SIP. |
| Recovery and exit | Recovery / Storage / operator | G8 including recoverable keys, independently witnessed restore and rollback. |

No new runtime or authority is introduced by this ledger. The operator evidence and owner decision remain separate. Rollback: revert the document; no migration or infrastructure changes.
