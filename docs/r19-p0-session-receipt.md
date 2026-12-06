# R19 P0 session receipt

This is a blank acceptance record for gate G of the [R19 architecture](master-architecture-r19.md), not a deployment runbook or permission to create a lab. G is **NOT RUN**; the real pilot remains **NO-GO**. Keep the December 7 offline handoff separate: the pinned package, its CI and a local verifier result do not establish this session.

## Bind the evidence before checking the gates

Record one authorized disposable environment, one exact candidate Git SHA, one stable synthetic workspace ID, and the session/run ID and UTC interval. Use opaque references to private evidence instead of credentials, endpoint details, recordings or real inventory. Record the operator and independent reviewer separately. An absent, stale, mismatched or simulated receipt cannot pass a real gate.

| Gate | Authority and evidence required in this one session | Status |
| --- | --- | --- |
| F | Scheduler and workspace adapter: bind reservation and native workspace observation to the same stable workspace ID. Security supplies scoped identity and evidence that ordinary reads and lifecycle requests use that scope. | NOT RUN |
| T | Telemetry and native adapters: attach a fresh workspace/session observation before remote access, an observation after reconnect, and diagnostics distinguishable from requested state. | NOT RUN |
| M | Media owns the basic session: attach an authorized microphone and basic audio check without AI processing; record SIP only if required by the approved scope. Client state is presentation, not authority. | NOT RUN |
| G | Authorized operator: one disposable Windows workspace; record applicable VPN profile, remote desktop connection and reconnect to the same workspace, basic audio continuity or measured interruption, and observed lifecycle result. | NOT RUN |
| Recovery | Storage and recovery operator: join a verified backup and restore receipt to that workspace and capture the outcome of the agreed rollback; independent access must not depend on Core or an online vault. | NOT RUN |

Earlier DAG dependencies of F/T/M still apply. All five rows above are required. Record an owner-approved exclusion only at the optional subcheck level (for example SIP within M), with the scope decision reference, reason and reviewer. An excluded optional subcheck does not make its parent row OUT OF SCOPE and cannot clear a required dependency. The reviewer records PASS, FAIL or NOT RUN for each required row, links evidence for every applicable subcheck, verifies that identifiers match, and records the review time in UTC. A row cannot pass if a required subcheck lacks matching evidence. If any required row is not PASS, or independent review is absent, do not advance the pilot. Even a complete receipt does not authorize production rollout.
