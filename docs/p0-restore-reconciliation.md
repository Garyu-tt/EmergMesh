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

## Evidence and decision

For each ID record PASS, FAIL, NOT RUN or explicitly approved OUT OF SCOPE; retain private immutable evidence references, timestamps, operator and independent witness, candidate build, exact native operation/result, source/target isolation proof and residual risks. Record observed backup point and recovered data point separately from elapsed time; do not claim measured RPO/RTO beyond the exercised scope. A discrepancy between journal and adapter evidence is a reconciliation blocker, not a pass.

D1–D7 are required for the proposed restore-dependent pilot unless the owner explicitly changes scope and no dependency remains. Missing native evidence is NOT RUN; failed negative controls or recovery/cleanup are NO-GO. The [delivery plan](delivery-plan-2026-12-09.md) governs owner disposition; this procedure authorizes neither live migration nor activation. Rollback of this documentation change is a revert; rollback of a future drill is its independently approved native exit plan above.
