# Status and evidence

Snapshot: 31 December 2026. **Design, offline laboratory and native UI candidates; no established production deployment.** The source branches are separate workstreams, not a single assembled operational system.

## Source ledger

| Scope | Exact revision at audit | What it establishes |
| --- | --- | --- |
| Default branch `main` | [`d187d56b63a7de0ce175f09f823c956796c05e2d`](https://github.com/Garyu-tt/EmergMesh/commit/d187d56b63a7de0ce175f09f823c956796c05e2d) | Project definition and development philosophy; implementation is not present in this main snapshot |
| `architecture/r03-simulator` | [`2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d`](https://github.com/Garyu-tt/EmergMesh/tree/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d) | R03 simulation, R04 SQLite store, R05 in-process gateway, R06 outbox/receipt model and offline checks |
| Native 0.4.0, #1573 | [`c5191fabb9ac7c5959fbd38d16b6f1777541ff59`](https://github.com/Garyu-tt/EmergMesh/pull/1573) | Native baseline; earlier visual treatment superseded by 0.5.0 |
| Native 0.5.0, Draft #1576 | [`4be6f012ab45310113a9019e81b32fd0b968196f`](https://github.com/Garyu-tt/EmergMesh/pull/1576) | ExoUI-based native candidate; stacked on #1573 |
| Native 0.6, Draft #1577 | [`88f2fd1589fefc8098b58e6b73c7ffcc21647159`](https://github.com/Garyu-tt/EmergMesh/pull/1577) | Shared interaction/topology and isolated R05 read work; stacked on #1576 |
| Distributed voice, Draft #1571 | [`343fe82326c7855b59086853906d63e895ffc9f8`](https://github.com/Garyu-tt/EmergMesh/pull/1571) | Separate consent-scoped R02 experiment; not a shipped subsystem |

Open review branches continue moving. These pins identify the material inspected, not a promise that a branch has stopped receiving changes.

## Laboratory boundaries

The [R03 architecture](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/architecture-r03.md) describes the wider system and synthetic models. Injected fencing or membership evidence is test input, not a production security mechanism.

The [R04 store](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/core/store.mjs) uses Node's built-in SQLite. It checks transactional control state, journal/outbox consistency, replay and reopening. The [R05 gateway](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/api/workspace-gateway.mjs) exposes scoped synthetic operations through an injected verifier. Freeze/thaw change desired state and record intent; they do not stop or start a VM. The [R06 contract](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r06-outbox-receipts.md) handles durable reservations and receipt identity without dispatching external effects.

The audited lab pins Node **22.16.0** in `.node-version`. Its seven-stage acceptance runner is documented, but no new full laboratory run is claimed by this presentation change. The [offline acceptance record](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/offline-lab-acceptance-record.md) is deliberately an unfilled template. It must not be quoted as a successful independent acceptance.

## Companion 0.5.0 evidence

| Record | Result / scope |
| --- | --- |
| Windows UI | 72/72 checks on actual Intel Iris Xe hardware, 120 DPI, software fallback disallowed |
| Installer | 225 assertions, exit 0 |
| Presented frames | 33 native client frames; four unmodified selections are included in [media provenance](MEDIA_PROVENANCE.md) |
| Binary identity | Final R5 application, setup and three native test executables match R4 SHA-256 and length |
| Application CI | [Run 50381539876](https://github.com/Garyu-tt/EmergMesh/actions/runs/50381539876): blocked before compilation by unavailable private ExoUI dependency access; not a green application build |
| Library CI | ExoUI [run 50381201502](https://github.com/Garyu-tt/ExoUI/actions/runs/50381201502): Windows 6/6 CTest, Ubuntu 5/5, external Exoboot consumer 6/6; library repository access is restricted |
| Publication | No GitHub release existed at audit; implementation PRs remain separate review workstreams |

Source: [public final identity and runtime receipt](https://github.com/Garyu-tt/EmergMesh/pull/1576#issuecomment-7852503705). Original capture pins are `eb5ac365` / `7c966710`; final source pins are `4be6f012` / `4f3e8574`. Evidence is carried through exact binary identity, not relabeled as another physical Windows run.

The receipt records engineering visual review and, at its publication time, pending owner aesthetic approval. This presentation preserves the owner's selected native 0.5.0 visual baseline. That design choice does not merge an implementation PR or complete outstanding runtime checks.

## Remaining limits

The 0.5.0 model has four synthetic roles, explicit modeled session consent and revocation. Live transport is disconnected. Remote desktop, terminal, files and VPN in that candidate do not establish live service integration.

Known candidate limits include scroll gutter overlap, immediate large-page/panel transitions, a secondary untranslated preset label, repeated Enter submit in a single-line input, incomplete Windows UI Automation, and physical coverage limited to one monitor at 125% scaling. Touch/gamepad and a Linux graphics host are separate work. See the [native guide](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/README.md) and [PR #1576](https://github.com/Garyu-tt/EmergMesh/pull/1576).

Actual enrollment, trusted identity, consensus/ownership fencing, real VM actions, external outbox reconciliation, audio integration and independently measured recovery remain explicit gates. Passing the offline suite or drawing a network graph cannot establish these capabilities.


## Motes design drafts — 31 December 2026

The following open changes extend the design/acceptance record for issue [#1692](https://github.com/Garyu-tt/EmergMesh/issues/1692). They are **Draft, stacked review branches**, not merged implementation or production evidence:

| Draft | Exact head | What it adds | Evidence boundary |
| --- | --- | --- | --- |
| [#2004](https://github.com/Garyu-tt/EmergMesh/pull/2004) | `be0e580b0b73000f356aad7b0c9f0407ee234239` | Durable Motes task lifecycle states, versioning, approval digest and lease fencing | Design contract only; no runtime implementation |
| [#2005](https://github.com/Garyu-tt/EmergMesh/pull/2005) | `9fbfa660dc612975dc038d857b1f5b8fd9b2d258` | Lifecycle conformance cases for stale versions/leases, revocation, cancellation and replay | Acceptance criteria only; no independent acceptance recorded |
| [#2006](https://github.com/Garyu-tt/EmergMesh/pull/2006) | `e749a66bd1b7e84c5fb6befb3cfc0bcb8a4d400c` | Tenant/user/agent/task memory isolation and retrieval-time authorization/cache rules | Design contract only; no production memory store or deletion pipeline claimed |

These branches are stacked and must be reviewed in dependency order. Their presence does not change the audited implementation pins above. The default branch remains a presentation/design snapshot; the Motes drafts do not authorize live actions, production data access or deployment. No merge or independent approval is implied by this status entry.
