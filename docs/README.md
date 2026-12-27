# EmergMesh documentation

[English overview](../README.md) · [Русское введение](../README.ru.md) · [Український вступ](../README.uk.md)

## Project and presentation

| Document | Purpose |
| --- | --- |
| [Status and evidence](public/STATUS.md) | Exact revisions, what is implemented and what remains unqualified |
| [Roadmap](public/ROADMAP.md) | Active workstreams and their next evidence gates |
| [Native UI and media provenance](public/MEDIA_PROVENANCE.md) | Real 0.5.0 frames, both themes, topology, Zephyr and exact hashes |
| [Credits](public/CREDITS.md) | Founder, confirmed Git author contributions and acknowledgements |
| [Third-party notices](public/THIRD_PARTY_NOTICES.md) | Actual component scope and retained notices |

## Implementation guides on their source revisions

The audited default branch contained the project introduction. These links intentionally lead to implementation pins on separate workstreams; those files are not silently presented as part of main.

| Direction | Entry point |
| --- | --- |
| R03 architecture | [Architecture and offline model](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/architecture-r03.md) |
| Lab engineering rules | [AGENTS.md](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/AGENTS.md), [Lex Mechanicus](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/engineering-standard.md) |
| Offline acceptance | [Lab README](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/README.md), [acceptance template](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/offline-lab-acceptance-record.md) |
| Persistent core | [R04 storage](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r04-persistent-core.md) |
| Workspace gateway | [R05 contract](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r05-workspace-gateway.md) |
| Outbox / receipts | [R06 contract](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r06-outbox-receipts.md) |
| Native Companion 0.5.0 | [Build, launch and demo boundaries](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/README.md), [native architecture](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/docs/architecture.md) |

## Motes and delegated execution

[TaskLease acceptance matrix](motes-tasklease-acceptance.md) defines offline authority, fencing, receipts, cancellation and recovery evidence. It is a proposed test contract, not production acceptance.

## Graphic sources and history

[Brand assets](assets/brand) provide light/dark SVG and social images. [Screenshot sources](assets/screenshots) retain actual pixels and the provenance manifest. [Generation source and fonts](../design/public-identity) remain editable in the repository.

The [prior README](history/README-before-public-identity-20261218.md) is preserved verbatim from main `d187d56b63a7de0ce175f09f823c956796c05e2d`, including its Russian and English development philosophy. The new English, Russian and Ukrainian introductions carry equivalent project content.
