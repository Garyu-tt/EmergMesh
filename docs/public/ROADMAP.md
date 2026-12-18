# Roadmap

Snapshot: 18 December 2026. The roadmap describes engineering outcomes, without release-date or production-readiness promises. Runtime work continues in its existing branches; this documentation does not replace them.

| Direction | Next concrete outcome | Current reference |
| --- | --- | --- |
| Native Companion | Complete review, dependency availability, source packaging and acceptance of the shared ExoUI candidate | [#1573](https://github.com/Garyu-tt/EmergMesh/pull/1573), [#1576](https://github.com/Garyu-tt/EmergMesh/pull/1576) |
| Interaction and topology | Shared motion/feedback, usable topology and an isolated trusted R05 read path with explicit source boundaries | [Draft #1577](https://github.com/Garyu-tt/EmergMesh/pull/1577) |
| Accessibility and hardware | Windows UI Automation/screen-reader evidence, keyboard fixes and independent monitor/DPI trials | Candidate limits in [Status](STATUS.md) |
| Storage and gateway | Continue testing uncertain rollback/close outcomes, tenant scope, replay and independent recovery | [Lab source](https://github.com/Garyu-tt/EmergMesh/tree/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d), active [pull requests](https://github.com/Garyu-tt/EmergMesh/pulls) |
| External effects | Introduce one authoritative adapter with explicit identity, permissions, idempotency, readback and reconciliation | [R06 contract](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/r06-outbox-receipts.md) |
| Voice experiments | Preserve consent scope and measure each deployment separately from infrastructure readiness | [Draft #1571](https://github.com/Garyu-tt/EmergMesh/pull/1571) |
| Operational recovery | Verify independent copies, keys, fencing, restore procedure and real RPO/RTO on an approved target | [Architecture and pilot gates](https://github.com/Garyu-tt/EmergMesh/blob/2e2bbc8b0c1253c52c75f2c3449fa9ee581d569d/docs/architecture-r03.md) |

## Longer-term direction

Build toward a modular system connecting isolated workspaces, identity, network, audio, support and recovery through typed contracts. Native services should remain authorities; Noosphere supplies graph/index context, and Companion supplies the human interface. The running data plane must remain independent of dashboard or agent availability.

Integration candidates in the architecture are proposals rather than a list of supported production backends. Enrollment, multi-host ownership, resource guarantees, live audio and disaster recovery need real implementations and measurements beyond the current synthetic model.

Use [Status](STATUS.md) for precise achieved scope. Preserve the native 0.5.0 design during further interaction work, with new source pins and fresh evidence for any changed behavior.
