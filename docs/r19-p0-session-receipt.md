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

## Structural receipt preflight (synthetic development tool)

`tools/check-p0-session-receipt.mjs` exports `checkSessionReceipt(json)`. Input is bounded compact `JSON.stringify` output (not pretty-printed JSON or a cryptographic canonicalization standard). Version 1 has candidate (40 lowercase hex characters), environment, workspace, session, start/end (UTC with millisecond precision), authorizationRef, operator, reviewer, rows, and sip. Identifiers are opaque ASCII tokens of at most 128 characters. The five rows F/T/M/G/Recovery each have status and an evidence array; every evidence entry has ref, candidate, environment, workspace, session and observedAt. A required SIP row has required:true, status and evidence; explicitly omitted SIP has required:false, status:"OUT OF SCOPE", scopeApprovalRef.

The checker verifies structure, matching identities, dates, scope and different operator/reviewer identifiers. `allRowsReportedPass` means only that the supplied rows report PASS and have consistent references; it cannot establish evidence authenticity, authorization, independence, freshness relative to a real run, or correct gate-specific observations. It must never be interpreted as go/no-go approval. All real gates remain NOT RUN. Run standalone synthetic tests using `node --test tools/check-p0-session-receipt.test.mjs` on Node 22.16.0; no private receipt should be committed. Existing offline gate order and deployment policy are unchanged.

A single evidence `ref` identifies one observation within a receipt. The same reference may be shared by rows (including SIP), but its `observedAt` must be identical wherever it occurs; distinct observations require distinct opaque references. This is a structural consistency rule, not proof that the referenced evidence exists or was independently collected.
