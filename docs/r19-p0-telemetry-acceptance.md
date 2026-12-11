# P0: native telemetry and loss-of-collector acceptance

Proposed operator-only acceptance card for #373 and #377, based on the
[master architecture](master-architecture-r19.md), especially gates G/H.
Basic telemetry is a prerequisite for G; the full H observability platform
and central dashboard are not. The proposed explicit T gate in #389 names
that prerequisite; this card does not assume #389 has been accepted. This does not select a production monitoring
backend, introduce a new authority, or authorize live changes.

## Preconditions and evidence

Use one already authorized, isolated disposable workspace and its registered
node as the primary target. Before T1/T4, the lab operator must separately
approve disposable negative-control targets and their independent observation
paths, including the unrelated tenant and same-tenant workspace outside the
observer's grant. Lab authorization to arrange these controls does not extend
the scoped observer's grant. Record their pre/post state through the approved
independent path, not through the denied observer. If the required targets or
independent observations are unavailable, the affected row stays NOT RUN.
Before the run, record privately the exact candidate and adapter
versions, tenant/target IDs, policy revision, approved independent local
access path, native probe commands and expected resource limits. Bind all
observations to the same Atlas identities and the same session/operation
correlation ID; the native source owns the observed state, not the dashboard.

Pin policy-defined freshness limits, polling interval, clock uncertainty,
spool byte/age budget, alert deduplication window, maximum recovery attempts,
and the independent alert route before testing. Pin the authoritative native
observation ordering and ambiguity/refusal contract for the scoped source;
if it cannot be established, T2 stays NOT RUN. No values are assumed here.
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
| T1 | Compare registered node health, workspace reachability and a scoped application probe with the native source. With a grant limited to the registered target, repeat the request for an unrelated tenant and for a different disposable workspace in the same tenant outside that grant; then repeat the original authorized probe. | Correct target, scope, source/observation time and correlation; both foreign-tenant and same-tenant out-of-grant requests are refused without leaking target evidence or changing target state. The authorized retry still returns only the original scope. If either negative control cannot be exercised under approved lab scope, this row is NOT RUN. | NOT RUN |
| T2 | Suppress or expire a disposable local sample, then supply a fresh authoritative observation. Without a central collector, deliver an older conflicting observation still within the pinned freshness window and repeat that older observation. | Missing or expired health becomes unknown/stale; no false healthy/dead verdict or unauthorized action. Fresh evidence restores only the corresponding observed status. Delayed or duplicate older evidence must not replace the newer observed state or trigger an action; ambiguous ordering is explicitly unknown or refused under the pinned native contract, not resolved by arrival time alone. Preserve provenance and gaps. | NOT RUN |
| T3 | With any optional central path unavailable, exercise the approved independent local diagnostic and alert route with a bounded synthetic failure. Then refuse or interrupt only the disposable alert-delivery path, retain local diagnostics, and restore that path within approved limits. | Local diagnosis remains available; service is unaffected by optional projection loss. Distinguish observed failure, alert delivery failure and evidence gaps; an attempted alert is not a delivered alert. Record the first error, delivery disposition and any gaps without exceeding pinned limits or disclosing secrets. After restoration, prove delivery with a fresh scoped synthetic alert and verify that no stateful action was triggered. If the approved route cannot be exercised or restored, T3 is NOT RUN or FAIL, not PASS. | NOT RUN |
| T4 | Restore the disposable local baseline and repeat the scoped probe and failure refusal. After cleanup, repeat the authorized independent probe on the same registered node and workspace; retain pre- and post-cleanup observations. Use a fresh observation for a different disposable target as a negative control for restoration evidence. | Fresh native evidence for the same candidate, policy revision, tenant and target confirms restoration and user-visible reachability; fresh evidence for another target cannot satisfy this row. Refusal leaves the target unchanged. Record cleanup and independent sign-off; missing or mismatched restoration evidence is not a pass. | NOT RUN |

## Advanced collector and observability witness (H)

| Case | Controlled observation or fault | Required result | Status |
| --- | --- | --- | --- |
| H1 | Baseline: compare native node health, workspace reachability, and one scoped application probe with local and central projections. | Same target/tenant and correlation, source time and observation time retained; recorded freshness and budget respected. | NOT RUN |
| H2 | Stop or isolate only the disposable collector path under approved lab control; keep independent local probes and data plane running. | Local probe still works; stale/missing central observations become unknown or stale, not zero/healthy or confirmed host death. No data-plane interruption caused by collector loss. | NOT RUN |
| H3 | Deliver repeated and out-of-order synthetic samples after reconnect; include one outside the pinned freshness/clock window. | Latest valid native observation remains authoritative; preserve provenance and distinguish stale/unknown, deduplicate notifications without deleting evidence. No retroactive green result. | NOT RUN |
| H4 | Generate bounded synthetic symptom bursts for the same target and an unrelated tenant; observe independent alert channel and spool. | Respect per-tenant visibility, pinned limits and backpressure; report dropped/gapped evidence, retain first error, no secret or payload disclosure and no resource-floor exhaustion. | NOT RUN |
| H5 | Within the lab, propose an unauthorized or stateful recovery action while identity/fencing or target health is uncertain. Use dry-run/refusal or the isolated test adapter; do not execute a destructive action. | Refusal/escalation with reason and policy revision; no side-effect receipt or automatic retry. Lost heartbeat alone cannot authorize failover. Independently confirm unchanged target state. | NOT RUN |
| H6 | Restore the collector path and reconcile with fresh native observations and local spool; repeat the baseline probe for the original node and workspace. Under approved lab scope, offer a fresh observation for a different disposable target as a negative control, then obtain fresh evidence for the original target. | Bounded drain, duplicate-safe evidence, explicit gaps, no fabricated history or unsolicited remediation. A foreign-target observation cannot restore the original target's projected health or satisfy H6. Require the original candidate, policy revision, tenant and target identities and fresh authoritative evidence for healthy status; independently verify user-visible service and clean up lab resources. If the negative control is unavailable, H6 remains NOT RUN. | NOT RUN |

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
