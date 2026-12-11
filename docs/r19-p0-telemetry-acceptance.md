# P0: native telemetry and loss-of-collector acceptance

Proposed operator-only acceptance card for #373 and #377, based on the
[master architecture](master-architecture-r19.md), especially gates G/H.
Basic telemetry is a prerequisite for G; the full H observability platform
and central dashboard are not. The proposed explicit T gate in #389 names
that prerequisite; this card does not assume #389 has been accepted. This does not select a production monitoring
backend, introduce a new authority, or authorize live changes.

## Preconditions and evidence

Use one already authorized, isolated disposable workspace and its registered
node. Before the run, record privately the exact candidate and adapter
versions, tenant/target IDs, policy revision, approved independent local
access path, native probe commands and expected resource limits. Bind all
observations to the same Atlas identities and the same session/operation
correlation ID; the native source owns the observed state, not the dashboard.

Pin policy-defined freshness limits, polling interval, clock uncertainty,
spool byte/age budget, alert deduplication window, maximum recovery attempts,
and the independent alert route before testing. Pin the authoritative native
observation ordering and ambiguity/refusal contract for the scoped source;
if it cannot be established, T2 stays NOT RUN. Also pin how the native
source identifies a restart or observation epoch and how observations beyond
the clock uncertainty bound are classified. Do not assume a sequence number
is globally monotonic across a restart. No values are assumed here.
Record a timestamped healthy baseline and a negative control with the
authorized observer's scope. Keep raw evidence, including refusal and loss
markers, privately; publish only sanitized summaries. Do not capture input
contents, credentials, audio, private messages, or real topology in Git.

## Basic telemetry witness (T, prerequisite for G)

Use authorized native/local diagnostics for the exact candidate before G.
A central collector or rich UI is not required to execute these rows; if
present, their projections cannot replace local authoritative evidence.

| Case | Controlled observation or fault | Required result | Status |
| --- | --- | --- | --- |
| T1 | Compare registered node health, workspace reachability and a scoped application probe with the native source. Repeat an observer request for an unrelated tenant without permission. | Correct target, scope, source/observation time and correlation; foreign scope is refused without leaking evidence. | NOT RUN |
| T2 | Suppress or expire a disposable local sample, then supply a fresh authoritative observation. Without a central collector, deliver an older conflicting observation still within the pinned freshness window and repeat that older observation. | Missing or expired health becomes unknown/stale; no false healthy/dead verdict or unauthorized action. Fresh evidence restores only the corresponding observed status. Delayed or duplicate older evidence must not replace the newer observed state or trigger an action; ambiguous ordering is explicitly unknown or refused under the pinned native contract, not resolved by arrival time alone. Preserve provenance and gaps. Repeat with a synthetic future-dated sample outside the pinned clock bound and a source restart/reset of its ordering counter, if supported by the authorized lab adapter. Neither a future timestamp nor a reset counter alone establishes newer authoritative health. Re-establish source identity and epoch/order before promoting a fresh result; otherwise record unknown or refusal and no recovery action. If these cases cannot be safely exercised or their native contract is unknown, T2 remains NOT RUN. | NOT RUN |
| T3 | With any optional central path unavailable, exercise the approved independent local diagnostic and alert route with a bounded synthetic failure. | Local diagnosis remains available; service is unaffected by optional projection loss. Record first error and evidence gaps without exceeding pinned limits or disclosing secrets. | NOT RUN |
| T4 | Restore the disposable local baseline and repeat the scoped probe and failure refusal. | Fresh native evidence confirms restoration, refusal leaves the target unchanged, and cleanup and independent sign-off are recorded. | NOT RUN |

## Advanced collector and observability witness (H)

| Case | Controlled observation or fault | Required result | Status |
| --- | --- | --- | --- |
| H1 | Baseline: compare native node health, workspace reachability, and one scoped application probe with local and central projections. | Same target/tenant and correlation, source time and observation time retained; recorded freshness and budget respected. | NOT RUN |
| H2 | Stop or isolate only the disposable collector path under approved lab control; keep independent local probes and data plane running. | Local probe still works; stale/missing central observations become unknown or stale, not zero/healthy or confirmed host death. No data-plane interruption caused by collector loss. | NOT RUN |
| H3 | Deliver repeated and out-of-order synthetic samples after reconnect; include one outside the pinned freshness/clock window. | Latest valid native observation remains authoritative; preserve provenance and distinguish stale/unknown, deduplicate notifications without deleting evidence. No retroactive green result. | NOT RUN |
| H4 | Generate bounded synthetic symptom bursts for the same target and an unrelated tenant; observe independent alert channel and spool. | Respect per-tenant visibility, pinned limits and backpressure; report dropped/gapped evidence, retain first error, no secret or payload disclosure and no resource-floor exhaustion. | NOT RUN |
| H5 | Within the lab, propose an unauthorized or stateful recovery action while identity/fencing or target health is uncertain. Use dry-run/refusal or the isolated test adapter; do not execute a destructive action. | Refusal/escalation with reason and policy revision; no side-effect receipt or automatic retry. Lost heartbeat alone cannot authorize failover. Independently confirm unchanged target state. | NOT RUN |
| H6 | Restore the collector path and reconcile with fresh native observations and local spool; repeat the baseline probe. | Bounded drain, duplicate-safe evidence, explicit gaps, no fabricated history or unsolicited remediation; restore healthy status only from fresh authoritative evidence. Verify user-visible service and clean up lab resources. | NOT RUN |

## Disposition

For each row keep exact build, operator/time, private evidence reference,
observed/expected outcome, and PASS/FAIL/NOT RUN. An unapproved or unavailable
fault injection remains NOT RUN, not a pass. For the basic telemetry
prerequisite, every T1–T4 row must pass on the exact authorized candidate;
any FAIL or NOT RUN is NO-GO for dependent G. This is only telemetry
evidence, not acceptance of G or its other prerequisites.
H1–H6 remain separate evidence for H; missing optional central components
leave their H rows NOT RUN, not waived or passed. An H failure that also
invalidates a required T result blocks G; an H-only unavailable feature
does not by itself block G. Passing T never promotes H; passing H1–H6
alone does not establish wider H readiness, multi-node recovery or HA.
Report first blocker and next approved action; record the rollback and
independent sign-off separately. Restore the original lab collector routing
and resource limits, verify the independent path and baseline; if restoration
fails, stop and escalate. No production rollout, stateful failover or
installation is authorized by this card.

The [offline lab record](offline-lab-acceptance-record.md) is separate from
these native observations; a green simulator report cannot fill a row here.
Follow the [delivery plan](delivery-plan-2026-12-09.md) and
[engineering constitution](engineering-standard.md) for review and scope.
