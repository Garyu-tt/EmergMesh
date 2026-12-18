# Credits

## Founder and architectural direction

**Mirbi (Garyu-tt)** is the founder, author of the project concept and owner of its architectural direction, requirements and quality criteria. This attribution is stated by the project owner. The owner coordinates human-led development with LLMs and autonomous agents and remains responsible for the system.

## Confirmed contributions

The audit inspected the default branch and relevant lab/native workstreams. Author labels below are preserved as they appear in Git; they are not guesses about legal names or personal identities.

| Identity in the record | Confirmed contribution | Evidence |
| --- | --- | --- |
| Garyu-tt / Mirbi | Project definition, architecture coordination, lab integration and native Companion publications | [Main history](https://github.com/Garyu-tt/EmergMesh/commits/d187d56b63a7de0ce175f09f823c956796c05e2d), [native ExoUI integration](https://github.com/Garyu-tt/EmergMesh/commit/eb5ac365d83a36e3e685984bfdf040ce22391e2e) |
| Yukine | Offline operator handoff/recovery evidence and receipt handling checks | [Handoff consolidation](https://github.com/Garyu-tt/EmergMesh/commit/a3d33d90568b299d4042000dcc728b8d20da0469), [failed PowerShell receipts](https://github.com/Garyu-tt/EmergMesh/commit/eab2789c69f6fbe2868eeec08f8f4aecc2b0792e), [POSIX recipe normalization](https://github.com/Garyu-tt/EmergMesh/commit/ea525ad907dfa1778b26d8f0cab54aa2cf25afe8) |
| Mechanicus Chat QA | Build-cache provenance requirement for ExoUI release packaging in a separate active workstream | [Commit 22280b6](https://github.com/Garyu-tt/EmergMesh/commit/22280b6c40daad91ee78aafda89f3d690ea1da7a) |
| ExoUI contributors | Shared native components, shell, Windows host and corresponding-source materials | Public [component notice](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/LICENSES/ExoUI-THIRD_PARTY.md) and retained MIT notice |
| Mirbi-directed AI agents | Research, implementation, optimization, debugging, testing, documentation and this presentation work | Owner's explicit development-method statement and traceable history; no attribution of third-party code to an agent |

Many changes are committed through the owner account. Git metadata alone cannot allocate every action among a person and the tools they directed. The multi-agent methodology is explicit; individual attribution is limited to evidence. Physical-run records, software test results and artistic presentation are separate contributions.

## Nix / Никс

No specific source file, commit or original material in the audited EmergMesh history establishes a contribution by **Nix (Никс)**. Attribution remains pending a traceable source; no role is invented. Nix must not be conflated with **Nyx**, the distinct upstream interface name in the Exoboot ecosystem.

## Acknowledgements

- **Lucide Icons and Contributors**, and **Cole Bemis / Feather**, for the vector icon sources retained in the native UI. Complete original ISC and MIT notices accompany the copied media.
- **The Work Sans Project Authors** for the presentation font under SIL OFL 1.1.
- **Exoboot contributors** for historical UI/artwork reference and compatibility material. The old renderer was removed from the 0.5.0 candidate, and its historical notices remain in the native source.
- Contributors to **Node.js and SQLite** for the runtime/database used by the lab; **LLVM/MinGW-w64/winpthreads, CMake and Python** for native build and verification tools. Their licenses and authorship remain their own.
- The communities behind the infrastructure projects cited in [R03](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/architecture-r03.md), including Authentik, Samba, NetBird, WireGuard, Proxmox, Moonlight, MeshCentral, OPSI and Node-RED. They are design/integration references, not all active dependencies or proven integrations.

See [Third-party notices](THIRD_PARTY_NOTICES.md) for actual component/license scope and [Media provenance](MEDIA_PROVENANCE.md) for the real native screenshots.
