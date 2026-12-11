# R19 P0 — gate E Core and gate T telemetry rehearsal

Status: **NOT RUN / NO-GO**. Proposed procedure for a separately authorized disposable lab only. No authority to deploy or operate real infrastructure. Complements [R19 architecture](master-architecture-r19.md), #370, #373, #377 and the [gate G receipt](r19-p0-session-receipt.md).

## Preconditions and authority

Gate E requires accepted B, C and D; T requires E and F. The operator and independent reviewer must record those dispositions at the exact candidate, the disposable node and workspace identities, authorized scope, expected revisions, private evidence destination, abort criteria, allowed downtime, observation freshness limit and recovery time budget before any trial. If any prerequisite or native capability is unavailable, stop and record NOT RUN; do not substitute simulator evidence or select an unapproved production backend.

Core owns the durable operation journal and coordinates desired state. Node Runtime and native adapters own observation and execution; Security owns scoped authorization; Enginseer/telemetry records observations and incidents, not desired state. UI and AI are not required to sustain an existing native session. Use only synthetic data, a disposable tenant and maintained native interfaces. No real endpoint, secrets, inventory or raw private diagnostics in Git.

## Gate E — standalone Core and Node Runtime

| ID | Required native observation / acceptance condition | Status |
| --- | --- | --- |
| E1 | Verify exact candidate, approved node and tenant identities, current authorization, healthy prerequisite services, independent recovery route and isolated disposable target before any write. Record actual native identity and capability, not only Core registration. | NOT RUN |
| E2 | Submit one approved reversible operation through the scoped API. Bind actor, target, operation ID, revision and intended effect; independently observe the actual native result and durable receipt. Verify requested and observed state remain distinguishable. | NOT RUN |
| E3 | In the lab only, submit an out-of-scope target or stale revision using a restricted principal. Confirm refusal before native mutation; inspect the target and durable journal. Keep a separately authorized positive control. | NOT RUN |
| E4 | Exercise a bounded interruption around the selected native call on a disposable target. After Core restart, reconcile the actual target and durable journal; an uncertain outcome must not be blindly retried or reported as success. Verify no second unintended native effect and retain the recovery path. | NOT RUN |
| E5 | Verify standalone restart and the approved rollback via the independently accessible native interface. Record actual target state, journal reconciliation, elapsed time and reviewer verdict. Stop if the sole writer or authorization is uncertain. | NOT RUN |

## Gate T — minimal observed telemetry

| ID | Required native observation / acceptance condition | Status |
| --- | --- | --- |
| T1 | With E and F separately accepted, observe the same stable disposable workspace and session through the native adapter before remote access; include observation timestamp, source and scope. Compare against requested state without treating it as evidence. | NOT RUN |
| T2 | Exercise a bounded delayed or unavailable observation in the isolated lab. Confirm stale/unknown status is explicit, no fabricated healthy state, no automatic lifecycle action based solely on missing telemetry, and diagnostic scope contains no unrelated tenant data. | NOT RUN |
| T3 | Restore the observation path, reconnect to the same workspace and session where supported, and verify fresh native state and separate outage/recovery diagnostics. Compare timestamps and observed identities with the receipt; record an actual interruption if continuity was lost. | NOT RUN |
| T4 | Verify that the approved existing native session does not require UI or AI for basic operation during a separately authorized presentation-layer interruption. Restore presentation and confirm state matches native observation, without implicit writes or broadening scope. | NOT RUN |

## Evidence, stopping and handoff

Keep the private record of each row's PASS, FAIL or NOT RUN, exact candidate, scoped authorization, operator and distinct reviewer, target/session identity, UTC interval, native observations, journal/operation IDs, freshness and elapsed time, failure and rollback verdict, and opaque evidence references. A required row that is not PASS blocks its gate. T's evidence must be tied to the same actual workspace and session as the G receipt; E is a prerequisite, not a substitute for any receipt row. An offline checker or green CI cannot prove these native observations.

Stop on unknown outcome, wrong identity, stale authority, loss of independent access, unexpected effects or failure to reconcile. Preserve the original access and state; do not blindly retry, promote an isolated writer, widen grants, or clean up by guessed names. Reconcile first, then roll back only the verified disposable target under the approved plan; preserve evidence and escalate if rollback cannot be verified.

Rollback of this documentation-only proposal: revert its commit. No native operations, commands, configuration or production changes are included.
