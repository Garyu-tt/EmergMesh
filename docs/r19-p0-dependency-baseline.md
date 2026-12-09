# R19 — proposed P0 dependency and authority baseline

Status: proposal for review under [#377](https://github.com/Garyu-tt/EmergMesh/issues/377). Not deployment authorization, a replacement for the existing architecture, or evidence that any native adapter works. This narrows the first vertical slice rather than expanding the estate rollout.

## Authority and traceability

| Contract | Authoritative owner | Native observation/effect | Epic |
| --- | --- | --- | --- |
| Workload passport and desired assignment | Workload/lifecycle domain; application retains its business data | Existing runtime inventory, read-only initially | [#364](https://github.com/Garyu-tt/EmergMesh/issues/364), [#367](https://github.com/Garyu-tt/EmergMesh/issues/367) |
| Identity, grant and policy | Security; AD remains directory identity source | Sigil / native policy adapters | [#369](https://github.com/Garyu-tt/EmergMesh/issues/369) |
| Graph route and observation view | Atlas resolver over the authoritative graph; no second inventory or authority over native observations | Read-only adapter observations, with freshness and provenance | [#365](https://github.com/Garyu-tt/EmergMesh/issues/365) |
| Node passport and lifecycle | Node runtime domain; Core coordinates leases and durable commands | Proxmox/native runtime | [#370](https://github.com/Garyu-tt/EmergMesh/issues/370) |
| Reservation and admission | Scheduler | Node resource observations; no double counting | [#371](https://github.com/Garyu-tt/EmergMesh/issues/371) |
| Dataset and backup manifest | Storage; application remains authoritative writer of its data | Native storage / Reliquary | [#368](https://github.com/Garyu-tt/EmergMesh/issues/368) |
| Session route and VPN policy | Workspace access domain; Security owns grants | Fabric and selected maintained VPN/desktop clients | [#366](https://github.com/Garyu-tt/EmergMesh/issues/366) |
| Audio and call session | Media | Vox / native transport and SIP | [#372](https://github.com/Garyu-tt/EmergMesh/issues/372) |
| Health and incident evidence | Observability; no independent mutation authority | Native exporters and adapter readback | [#373](https://github.com/Garyu-tt/EmergMesh/issues/373) |
| UI | Presentation only | Scoped reads and typed commands | [#374](https://github.com/Garyu-tt/EmergMesh/issues/374) |
| Bootstrap/cutover plan | Bootstrap domain; Core coordinates execution | Maintained provisioning adapters | [#375](https://github.com/Garyu-tt/EmergMesh/issues/375) |
| Recovery plan and evidence | Recovery domain; Storage owns backup manifests, Security owns grants | Independent native access and restore adapters | [#376](https://github.com/Garyu-tt/EmergMesh/issues/376) |
| Agent task state | Motes application domain, not infrastructure control plane | Scoped Core capabilities | [#363](https://github.com/Garyu-tt/EmergMesh/issues/363) |

## P0 implementation order

The following dependencies are prerequisite gates, not runtime call edges or permission inheritance. An absent gate cannot be satisfied by a simulated result.

| Gate | Prerequisites | Exit evidence in authorized disposable lab |
| --- | --- | --- |
| G01 Independent access | none | Existing native recovery route works independently of proposed mesh; permission and rollback plan recorded |
| G02 Inventory | G01 | Read-only native inventory, stable IDs, observed freshness and unknown states |
| G03 Scoped Core API | G02 | Real authentication and grant/revocation checks, durable command/replay with tenant isolation |
| G04 Standalone node | G01, G02, G03 | Reproducible setup, native maintenance access and bounded reservation; no HA claim |
| G05 Workspace | G03, G04 | One uniquely identified disposable Windows workspace, verified readback, graceful lifecycle and separate freeze/thaw |
| G06 Network and desktop | G03, G05 | Approved split/full tunnel policy tests, real remote desktop, revoke and fail-closed behavior |
| G07 Media | G06 | Actual microphone and SIP results separately recorded; no AI or GPU prerequisite |
| G08 Restore and rollback | G01, G04, G05 | Source-independent verified restore, key recovery, reconciliation, rollback without dual ownership |
| G09 Pilot decision | G01, G02, G03, G04, G05, G06, G07, G08 | Exact candidate, independently accepted evidence, explicit owner disposition |

G08 is not contingent on media success; develop recovery in parallel once a workspace exists. G01 remains usable when Core, Atlas, VPN or UI is unavailable. Full independent multi-host recovery, fleet migration, advanced Motes/AI, HA, and rich UI remain separate milestones; a single-node P0 cannot certify those. No new service, credentials, ports or private inventory are assumed.

## Blocker ledger

All real-lab gates above start as NOT RUN in this proposal. Reuse the [scope checklist](p0-scope-evidence.md) to record exact evidence without treating the proposal as an acceptance record. G01 needs explicit permission and a private inventory; G02 needs an approved read-only adapter and schema; G03 needs real identity integration, not fixture grants. G04–G08 need authorized disposable equipment and measured evidence. G09 remains NO-GO until the applicable requirements are independently accepted and the owner decides.

Open decisions: clarify internal graph vs external Noosphere naming without merging their authorities; select NetBird/NetBind/WireGuard route integration after compatibility review; set retention/capacity and RPO/RTO from approved inventory and measured evidence; select maintained microphone transport after Windows driver/licensing review. Do not infer any of these decisions from this document.

Validation of this proposal: each gate dependency must refer to an earlier gate; the pilot gate must transitively depend on all P0 gates; every epic #363–#376 must appear exactly once in the authority map. Check the referenced contracts against [engineering policy](engineering-standard.md), [architecture](architecture-r03.md), [delivery plan](delivery-plan-2026-12-09.md) and [recovery standard](exit-recovery-standard.md). Rollback: revert this documentation change; no runtime or migration effect.
