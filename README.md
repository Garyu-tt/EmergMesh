[**English**](README.md) · [Русский](README.ru.md) · [Українська](README.uk.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/emergmesh-banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/emergmesh-banner-light.svg">
  <img alt="EmergMesh — infrastructure with explicit state and recovery" src="docs/assets/brand/emergmesh-banner-dark.svg" width="100%">
</picture>

# EmergMesh

A research project for graph-driven infrastructure orchestration: isolated workspaces, identity, network, audio, support and recovery, with explicit ownership of state.

[![Stage: design and offline lab](https://img.shields.io/badge/stage-design_%2F_offline_lab-65CFFF?style=flat-square&labelColor=131A24)](docs/public/STATUS.md)
[![Companion: native Windows candidate](https://img.shields.io/badge/Companion-Windows_candidate-8DE1D3?style=flat-square&labelColor=131A24)](https://github.com/Garyu-tt/EmergMesh/pull/1576)
[![Data: synthetic](https://img.shields.io/badge/data-synthetic-9DAFC3?style=flat-square&labelColor=131A24)](docs/public/STATUS.md)

[Documentation](docs/README.md) · [Status](docs/public/STATUS.md) · [Roadmap](docs/public/ROADMAP.md) · [Native UI and provenance](docs/public/MEDIA_PROVENANCE.md) · [Credits](docs/public/CREDITS.md)

**Current scope: design, offline simulation and native Companion candidates. No production deployment is established.** The audited default branch is [`d187d56`](https://github.com/Garyu-tt/EmergMesh/commit/d187d56b63a7de0ce175f09f823c956796c05e2d); implementation lives in separate workstreams, not in that main-branch snapshot.

## Why I am building it

I want infrastructure that can explain what should exist, what has actually been observed and who has authority to change it. A useful control surface must preserve those distinctions when a service becomes unavailable, a connection drops or an operation has an uncertain outcome.

EmergMesh brings that work into one architecture. The direction is to connect existing services through explicit adapters, keep workspaces isolated and make recovery independent of the dashboard. The graph provides relationships and context; permissions come from a trusted authority, and operational claims need evidence.

## Architecture and principles

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/emergmesh-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/emergmesh-architecture-light.svg">
  <img alt="EmergMesh architecture with separate Companion and laboratory workstreams, and planned infrastructure adapters" src="docs/assets/brand/emergmesh-architecture-dark.svg" width="100%">
</picture>

The [R03 architecture](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/architecture-r03.md) separates desired configuration, observed evidence and an append-only action journal. Native services remain authoritative for their own state. The proposed system covers identity, network fabric, compute, resource allocation, audio, support and independent recovery; the laboratory models only part of that design.

- **Explicit authority:** a graph edge or visible control does not grant permission to act.
- **Isolation:** tenant and workspace scope travel with commands and read projections.
- **Independent operation:** the data plane should not require the UI or an AI agent to stay alive.
- **Recovery with evidence:** losing a heartbeat is not proof that the old owner has stopped. Fencing and a verified recovery copy are separate requirements.
- **Measured capacity:** resource floors, placement constraints and restore results must be checked on the actual target system.

These are architectural requirements. The simulator does not implement production enrollment, consensus, fencing or infrastructure adapters.

## Implemented workstreams

| Workstream | What exists | Boundary |
| --- | --- | --- |
| R03 offline model | Synthetic topology, membership, local-autonomy, resource and recovery scenarios | Injected evidence and toy workloads; no live infrastructure |
| R04 persistent core | SQLite control state, journal/outbox transactions, reopen checks and recovery tools | Laboratory storage prototype |
| R05 workspace gateway | Scoped list/get/freeze/thaw requests, authorization-before-replay and desired-state changes | In-process API; freeze does not stop a VM |
| R06 delivery model | Durable outbox reservations, reconciliation state and receipt checks | No external dispatch or exactly-once effect guarantee |
| Companion 0.5.0 | Native Windows shell, shared ExoUI components, local settings, installer and isolated demo model | [Draft #1576](https://github.com/Garyu-tt/EmergMesh/pull/1576), stacked on [#1573](https://github.com/Garyu-tt/EmergMesh/pull/1573) |
| Companion 0.6 / voice | Interaction and topology work; separate consent-scoped voice experiments | [Draft #1577](https://github.com/Garyu-tt/EmergMesh/pull/1577), [Draft #1571](https://github.com/Garyu-tt/EmergMesh/pull/1571); not a shipped integration |

Sources: [lab branch at the audited pin](https://github.com/Garyu-tt/EmergMesh/tree/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d), [R05 contract](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r05-workspace-gateway.md), [R06 contract](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r06-outbox-receipts.md). [Status](docs/public/STATUS.md) records exact revisions and review boundaries.

## Native Companion

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/companion-0.5.0-home-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/companion-0.5.0-home-light.png">
  <img alt="Actual native EmergMesh Companion 0.5.0 Home screen with synthetic demonstration data" src="docs/assets/screenshots/companion-0.5.0-home-dark.png" width="100%">
</picture>

Actual presented Windows client frame: **Companion 0.5.0**, Intel Iris Xe, 120 DPI. All people, devices and infrastructure values are synthetic demo data. The pixels are unchanged. [Both themes, topology, Zephyr and provenance](docs/public/MEDIA_PROVENANCE.md) are stored in the repository.

The desktop candidate uses C++20 and the shared **ExoUI** library, with D3D11, DXGI, Direct2D and DirectWrite on Windows. The five sections are Home, Devices, Network, Organization and System. Zephyr provides the common side panel for quick controls, sessions and notifications. The 0.5.0 native design is the visual baseline preserved by this presentation work.

Four demo roles control synthetic projections and modeled actions. Session consent, revocation and reconnection have explicit states. The demo terminal accepts a fixed command set; remote desktop, file operations and VPN are demonstrations. Live transport remains disconnected and refuses operations until a trusted service is supplied. Selecting a UI role does not change Windows privileges. See the [pinned native guide](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/README.md).

The [public verification receipt](https://github.com/Garyu-tt/EmergMesh/pull/1576#issuecomment-7852503705) records **72 UI checks, 225 installer assertions and 33 presented frames** on actual Windows hardware. Final R5 application and installer bytes match the R4 binaries that were exercised. These are candidate-specific results; application CI at that pin was blocked before compilation by unavailable access to its private dependency. Automated capture and component checks do not establish full accessibility or broad hardware acceptance.

## Run the offline laboratory

For the audited lab revision, use **Node 22.16.0**, Git and tar. The prerequisite checker verifies the exact Node pin, built-in SQLite and Git archive support. This checkout is separate from the documentation-oriented default branch:

```sh
git clone https://github.com/Garyu-tt/EmergMesh.git
cd EmergMesh
git switch --detach 2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d
node tools/check-lab-prerequisites.mjs
node tools/run-lab-checks.mjs --report
```

The seven-stage suite covers architecture, regression checks, simulation, storage/gateway, an operator walkthrough, independent recovery and candidate evidence. Fixtures are synthetic. A successful lab run does not approve production deployment; an unfilled [acceptance record](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/offline-lab-acceptance-record.md) is a template, not a result.

For **Companion 0.5.0**, follow the [native build and launch guide](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/README.md). It requires the complete pinned ExoUI dependency, CMake 3.25+ and C++20; the library repository currently has restricted access. The prepared source archive includes that dependency, while a plain clone requires authorized submodule access. The [release page](https://github.com/Garyu-tt/EmergMesh/releases) is the publication location; there was no GitHub release at the audit date.

## Direction

The near-term work is to finish the reviewed native integration, improve interaction and accessibility, connect a narrowly scoped trusted read path, and strengthen the offline transaction and recovery evidence. Real adapters, identity enrollment, workspace execution, audio and externally verified recovery need their own integration gates. See the [roadmap](docs/public/ROADMAP.md) and [open pull requests](https://github.com/Garyu-tt/EmergMesh/pulls).

Source and examples stay separate from real inventory, credentials, tenant data and recovery keys. The engineering rules for the lab workstream are recorded in [AGENTS.md](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/AGENTS.md) and [Lex Mechanicus](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/engineering-standard.md).

## Development philosophy

I define the concept, architectural direction, requirements and quality criteria. I coordinate development and remain responsible for the result. LLMs and autonomous AI agents are an active part of the engineering method: they research alternatives, implement, optimize, debug, document and test.

Several independent agents work on separate tasks and review one another's assumptions and changes. Experiments, automated tests and trials on physical hardware produce evidence tied to versions and conditions. I have invested substantial personal funds, computing resources and time in this process. Quality means reproducible results, correct behavior and a working system in its target environment; the origin of changes is part of the project history.

## Ecosystem

| Project | Relationship |
| --- | --- |
| [ExoUI](https://github.com/Garyu-tt/ExoUI) | Shared native components used by the Companion candidate; repository access is restricted |
| [Noosphere](https://github.com/Garyu-tt/noosphere-lite-mcp) | Typed graph and federated-index direction; each native service retains its authority |
| [Exoboot](https://github.com/Garyu-tt/exoboot) | Boot/recovery project and historical interface reference; not an operational dependency of the lab |
| [Skrillex](https://github.com/Garyu-tt/skrillex) | Machine-code translation research in the same ecosystem; not a current infrastructure adapter |

## Credits and terms

**Mirbi (Garyu-tt)** founded the project and defines its concept and architectural direction. Git records work under Garyu-tt, **Yukine** and **Mechanicus Chat QA**; [Credits](docs/public/CREDITS.md) identifies concrete evidence and distinguishes author labels from inferred personal identities. [Acknowledgements](docs/public/CREDITS.md#acknowledgements) and [Third-party notices](docs/public/THIRD_PARTY_NOTICES.md) preserve upstream contributions.

License scope follows the component. The native Companion candidate is **GPL-2.0-only**, newly authored ExoUI implementation is MIT, and its icon geometry retains Lucide ISC / Feather MIT notices. The audited default branch and lab tree do not contain a repository-wide license grant; this presentation does not add one. See the [native notice](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/NOTICE.md).

The previous introduction and its development philosophy are preserved in [documentation history](docs/history/README-before-public-identity-20261218.md). Graphic sources, theme variants and unmodified screenshots are kept in the repository.
