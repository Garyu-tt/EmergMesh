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

Earlier DAG dependencies of F/T/M still apply. Every table row is required: record PASS, FAIL or NOT RUN for the row and cite evidence bound to the same candidate, workspace and session. Record OUT OF SCOPE only for a named optional check within a row, with the owner's approved scope and reason. For example, an approved pilot without SIP can mark **SIP** OUT OF SCOPE, but M still needs PASS on authorized microphone and basic audio. If SIP is in scope, missing SIP evidence prevents M from passing. If any required row is not PASS, or independent review is absent, do not advance the pilot. Even a complete receipt does not authorize production rollout.

## Proposed offline structural check

`sim/r19-p0-receipt-binding.mjs` exports `checkP0Receipt(parsedJson)` for the version-1 proposal. The synthetic fixture in the adjacent test file illustrates the fields. Run `node --test sim/r19-p0-receipt-binding.test.mjs` separately; this is not an additional accepted release gate.

The common binding is `environmentId, candidateSha, workspaceId, sessionId, startUtc, endUtc` (canonical UTC timestamps with milliseconds and a positive interval). The candidate is a lowercase 40-hex Git SHA for this repository. The receipt also carries operator/reviewer IDs, review and scope-approval references, and an explicit `sipRequired` boolean. Each F/T/M/G/Recovery row repeats the four identity fields, gives an interval within the session, PASS status, authorized-lab source label and opaque evidence reference. M additionally records SIP evidence or an approved out-of-scope reason reference. References and IDs are bounded opaque ASCII identifiers, not URLs or embedded evidence.

A `complete: true` result means only that these declared fields are structurally consistent. The checker cannot authenticate the source label or reviewer, resolve opaque references, verify timestamps against trusted observations, prove actual gate-specific behavior, or establish the earlier DAG dependencies. It is not a pilot authorization mechanism. Keep real records private; the test data is entirely synthetic. Revert the checker, test and this paragraph to roll back the proposal.
