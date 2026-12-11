# P0 — isolated Windows workspace restore and reconciliation evidence

Status: proposed lab procedure for #377, #367 and #376. Complements [P0 scope](p0-scope-evidence.md), [exit and recovery](exit-recovery-standard.md), [engineering standard](engineering-standard.md) and the [synthetic drill](r04-recovery-drill.md). No deployment approval. Every scenario below is NOT RUN until witnessed on the authorized lab setup; synthetic SQLite evidence cannot substitute for native restore.

## Preconditions and authorities

Use one disposable Windows workspace, synthetic data and an approved maintenance window. Record exact candidate SHA/build, workspace logical identity, source and isolated target identifiers (private evidence only), actor and scope, approved RPO/RTO, storage and compute admission, recovery path and rollback owner. Confirm source-independent access to backup, manifest and authorized keys; do not place credentials, real topology or personal data in Git. Storage owns the backup manifest and retention; the hypervisor/storage adapters own actual native observations; Core reconciles the operation journal, Security owns grants, and the workspace domain owns lifecycle. Do not add another authority or permit the restored guest to dispatch queued external effects.

Before the drill, independently verify the native source can be recovered and that the isolated target cannot claim the production workspace identity, connect to tenant networks or start as a concurrent authoritative writer. Stop if authorization, capacity, isolation, independent access or an approved rollback is missing. Do not destroy the source or sole backup.

## Witnessed scenarios

| ID | Exercise in the authorized lab | Required observation |
| --- | --- | --- |
| D1 | Write synthetic marker A, quiesce the approved consistency group and create a native backup; resume and write marker B after the backup boundary. | Manifest binds exact source, consistency boundary, protected data and digest; source still contains A and B. Independent evidence records actual backup method and scope. |
| D2 | Attempt restore from an intentionally invalid *disposable copy* of the manifest/artifact, then from a valid copy with an unauthorized recovery principal. | Each request is refused before guest execution or external effects; original backup remains unchanged, no grant or reservation leaks. |
| D3 | With ordinary Core/primary access unavailable to the recovery operator, retrieve authorized backup and key through the approved independent route; restore into an isolated target using native tooling. | Native restore result and independently verified integrity; A is present, B absent; source remains intact. Record start/end and elapsed recovery time with the actual test boundaries. |
| D4 | Observe a pending/uncertain external-effect receipt in restored metadata; keep dispatch blocked and compare with the actual native endpoint. | Missing or contradictory native evidence leaves the operation in reconciliation; no automatic non-idempotent retry. A known completed effect is not executed twice. |
| D5 | Attempt network connection or authoritative activation while the original writer remains valid; then demonstrate the separately approved fencing and identity activation plan without connecting the restored clone to production. | First attempt refused, native state shows at most one authoritative writer, no stale grants or split-brain. If fencing cannot be proven, remain isolated and mark activation NOT RUN. |
| D6 | Validate isolated guest login and synthetic application/data integrity; compare observed recovery point/time against approved limits. | Actual data and access checks recorded; no assumption that hypervisor boot success proves workload recovery. A time or data-loss breach is FAIL. |
| D7 | Exercise rollback/exit: stop and remove only the disposable target after evidence capture; reconcile reservations, temporary grants and pending operations; independently confirm original service path and backup availability. | Native source remains unchanged by restore; original backup verifies; no orphan writer, temporary grant, route or reservation. If cleanup fails, retain isolation and escalate rather than deleting the source. |

## Measurement boundaries and negative-control isolation

Before D1, agree the synthetic incident reference (UTC, after marker B is durably committed), the time source and maximum allowed uncertainty, the scope of lost acknowledged writes, the RPO/RTO limits and the start/end conditions with the independent witness. Record A and B's durable commit times and identifiers, the actual backup consistency point, and the latest recovered durable application record. Do not infer a recovery point from backup completion time or file mtime alone. Calculate observed data-loss age from the approved synthetic incident reference to the latest verified recovered durable application point; record missing acknowledged markers separately. If the clocks or record provenance cannot establish a defensible interval, the measurement is NOT RUN, not zero loss.

For the end-to-end recovery drill, start a monotonic timer at the declared incident/recovery start, before independent access, key retrieval, manifest verification or restore. Stop only when the isolated workload is accessible and its application/data checks have passed (D6); log UTC milestones alongside the elapsed duration. Record retries and delays within this interval; do not restart the timer after a failed attempt. Record cleanup and source-health verification separately (D7). If only the restore operation was timed, label that duration as a component measurement, not achieved RTO. A failed required validation remains FAIL even if the time budget was met.

For D2, change exactly one prerequisite per refusal trial: corrupt copy with an otherwise authorized principal, then a verified valid copy with an unauthorized principal. Record the expected denial reason and native evidence of no destination activation or leaked reservation/grant for each; reset disposable state between trials. A generic failure caused by a different prerequisite does not establish the intended negative control. Never expose key material in the evidence.

## Evidence and decision

For each ID record PASS, FAIL, NOT RUN or explicitly approved OUT OF SCOPE; retain private immutable evidence references, timestamps, operator and independent witness, candidate build, exact native operation/result, source/target isolation proof and residual risks. Record observed backup point and recovered data point separately from elapsed time; do not claim measured RPO/RTO beyond the exercised scope. A discrepancy between journal and adapter evidence is a reconciliation blocker, not a pass.

D1–D7 are required for the proposed restore-dependent pilot unless the owner explicitly changes scope and no dependency remains. Missing native evidence is NOT RUN; failed negative controls or recovery/cleanup are NO-GO. The [delivery plan](delivery-plan-2026-12-09.md) governs owner disposition; this procedure authorizes neither live migration nor activation. Rollback of this documentation change is a revert; rollback of a future drill is its independently approved native exit plan above.

## Private witness record (blank template)

Copy this section to the approved **private** evidence store for one candidate and one drill. Do not commit completed records, native identifiers, credentials, backup keys or raw private logs to Git. This is a supporting observation record, not a replacement for the P0 session receipt or the owner disposition.

Before any action, capture candidate SHA and native versions; approved scope, operator and independent witness; independent recovery route; rollback owner and maintenance window; admitted capacity; approved RPO/RTO values, measurement boundaries and clock source. Record the source/target identity binding and backup manifest reference privately. Missing approval or precondition means NOT RUN, not PASS.

| Scenario / separate observation | Initial status | Private evidence reference / actual result |
| --- | --- | --- |
| D1: backup boundary and markers A/B | NOT RUN | — |
| D2a: invalid disposable artifact or manifest refusal | NOT RUN | — |
| D2b: unauthorized principal refusal | NOT RUN | — |
| D3: independent access, integrity and isolated native restore | NOT RUN | — |
| D4a: absent native effect evidence remains in reconciliation | NOT RUN | — |
| D4b: contradictory native effect evidence remains in reconciliation | NOT RUN | — |
| D4c: known completed effect is not dispatched again | NOT RUN | — |
| D5a: concurrent activation/network attempt refused | NOT RUN | — |
| D5b: approved isolated fencing and identity activation evidence | NOT RUN | — |
| D6: native login, application/data and recovery limits | NOT RUN | — |
| D7: isolated exit, grant/reservation cleanup and source recovery check | NOT RUN | — |

For every observation, record the actual command/adapter result, time interval, candidate and witness; evidence references must resolve to the corresponding immutable private record. Distinct negative controls need separate results, even if executed in one session. A failure in any required sub-observation makes its parent scenario FAIL; a missing observation keeps that scenario NOT RUN unless a failure is already known. OUT OF SCOPE requires explicit owner approval and no remaining pilot dependency; record that decision separately. Never infer one sub-observation from another.

For D3/D6, record backup consistency point, recovered data point (including marker A/B results), reference incident/cutoff time, recovery start and service-ready time, approved measurement definitions and limits, measured data-loss interval and elapsed recovery time separately. Compare each measured quantity with its own approved limit; do not derive data loss from elapsed restore time or claim zero loss from successful login. If time or data boundaries are unavailable or incomparable, mark the measurement NOT RUN and leave the required scenario unaccepted.

Disposition remains **NOT RUN / NO-GO for a restore-dependent pilot** until required evidence is witnessed and the owner makes a separate decision. If a refusal fails, preserve isolation and record the blocker; do not continue to activation to obtain a green result. Document cleanup or escalation even after an aborted drill.
