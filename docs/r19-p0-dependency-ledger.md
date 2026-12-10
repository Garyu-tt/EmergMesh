# R19 — P0 dependency and release blocker ledger

Proposed consolidation of [#377](https://github.com/Garyu-tt/EmergMesh/issues/377), dated 2026-12-10. Scope: one authorized disposable standalone-node workspace, not estate migration or HA. This is a decision aid, not an approval, a new state store, or evidence of live testing. The owner must approve scope and lab access. Read [engineering rules](engineering-standard.md), [P0 evidence](p0-scope-evidence.md) and [delivery plan](delivery-plan-2026-12-09.md) first.

## Authority and scope trace

| Epic | Authoritative boundary / reuse | P0 treatment |
| --- | --- | --- |
| #363 | Motes owns agent/work-unit state; Core does not depend on an LLM or messaging | Optional, deferred |
| #364 | Native inventory adapters observe estate; domain owners define workload passports | Read-only approved inventory; no migration |
| #365 | Atlas is scoped resolver/view of existing graph (internal Noosphere); native sources remain authorities | Stable IDs, freshness, independent recovery access |
| #366 | Fabric network policy/enforcement adapters; client only presents authorized routes | Explicit desktop versus exit VPN policy; no insecure fallback |
| #367 | Directory owns principal identity; workspace domain owns allocation and lifecycle | One identity-bound desktop, safe freeze/thaw |
| #368 | Storage/Reliquary owns backup manifests; native tools own data effects | Verified independent restore, protected keys |
| #369 | Security/Sigil owns grants; native enforcement adapters apply policy | Scoped API, revocation, tenant isolation |
| #370 | Node runtime advertises observed capabilities; not a second scheduler | One standalone node, independent native access |
| #371 | Scheduler owns admission/reservations; no double counting | Hard floor and verified capacity for one desktop |
| #372 | Media/Vox owns sessions; audio independent of optional AI | Actual unprocessed mic and SIP; authorized guest companion |
| #373 | Observability owns evidence/incident correlation, not policy or lifecycle | Minimal health and auditable failure evidence |
| #374 | UI reads Atlas and calls typed gateway; never authoritative | Minimal authorized read-only/operator interface |
| #375 | Bootstrap orchestrates typed operations through existing adapters | Reproducible isolated install, rollback; no estate cutover |
| #376 | Recovery plane uses independent access, storage manifests and domain reconciliation | Restore/exit with independent access; HA deferred |

Issue numbers refer to this repository. Existing graph naming is provisional: Atlas is the resolver, internal Noosphere is the existing graph name; external Noosphere remains an independent application. Do not create another graph or scheduler. Fabric backend selection (NetBird/NetBind/WireGuard), retention, capacity and ownership vocabulary remain open decisions; see [R03](architecture-r03.md).

## Prerequisite DAG (AND dependencies, not runtime authority)

An arrow means the left gate must be evidenced before the right can be accepted for the proposed pilot. Independent native recovery access must not depend on the workspace or optional agents.

| Gate | Requires |
| --- | --- |
| A — owner-approved isolated scope, inventory access and licensing | none |
| B — independent native access, read-only inventory and recovery path | A |
| C — standalone node bootstrap and verified resource floor | B |
| D — real scoped authentication, Atlas and authorized read API | B |
| E — approved network routes, desktop/exit policy and revocation | C, D |
| F — identity-bound workspace provision, safe lifecycle and remote desktop | C, D, E |
| G — microphone and basic SIP through authorized session | F |
| H — source-independent restore, pending-effect reconciliation and rollback | B, C, D, F |
| I — exact candidate evidence and independent operator/owner decision | A, B, C, D, E, F, G, H |

No reverse dependency on UI, AI, fleet HA or the central service for B. Failure of any required predecessor blocks its successors. Do not replace a missing observed effect with a synthetic receipt.

## Release blocker ledger — initial evidence snapshot

Baseline integration SHA: `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9` on architecture/r03-simulator. Exact SHA [offline CI run 47448972425](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448972425) and [run 47448965475](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475) report Linux and Windows success. That evidence applies to this baseline only; it does not certify the proposed pilot or this document's commit.

| Gate | Status for actual pilot | Evidence to unblock / responsible boundary |
| --- | --- | --- |
| A | NOT RUN | Owner: explicit lab permission, supported scope, inventory access, licensing |
| B | NOT RUN | Recovery/Atlas: independent authorized console and read-only inventory; failure-domain dependency observed |
| C | NOT RUN | Node/Scheduler: disposable installation, pinned versions, measured capacity and hard admission floor |
| D | NOT RUN | Security/Gateway: actual identities, grants/revocation, tenant-separated read and audit; lab gateway tests alone insufficient |
| E | NOT RUN | Fabric: chosen supported backend, permitted routes, split/full isolation, DNS and failure behavior; never silently bypass |
| F | NOT RUN | Workspace: unique identity/image, actual remote session, lifecycle and failure reconciliation; simulator boolean is not fencing |
| G | NOT RUN | Media: signed/compatible guest component, observed raw microphone and SIP call, privacy and consent, failure without AI |
| H | NOT RUN | Storage/Recovery: authorized independently witnessed restore, pending effects held for reconciliation, measured recovery and rollback |
| I | NOT RUN | Owner/operator: exact SHA/artifact digest, complete evidence, independent acceptance and explicit go/no-go |

**Pilot disposition: NO-GO on available evidence.** NOT RUN denotes no verified actual evidence in this review, not a claim that no external work occurred. Record actual private evidence separately; only non-sensitive references, verified dates and disposition belong in public Git. Missing capacity/retention requirements, backend decision and independent approval are blocking until resolved for the selected scope. Do not declare an omitted P0 dependency out of scope without owner decision and proof that remaining scope does not depend on it.

## Review and rollback

Contract: this ledger is a proposed cross-reference, not a replacement for the existing [operator handoff](offline-candidate-handoff.md) or [acceptance record](offline-lab-acceptance-record.md). Record exact evidence against each gate; do not silently promote NOT RUN. Review: verify all 14 epic links and the acyclic gate order, verify referenced baseline CI and relative documentation links. Rollback: revert this documentation commit; no runtime, policy or data migration.
