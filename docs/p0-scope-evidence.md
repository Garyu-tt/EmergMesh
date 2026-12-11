# P0 evidence and pilot scope

Use this checklist to explain what an exact candidate can support. It does not replace the [December 7 offline procedure](offline-candidate-handoff.md), the [lab acceptance record](offline-lab-acceptance-record.md), or the owner's December 9 decision in the [delivery plan](delivery-plan-2026-12-09.md). It does not authorize test traffic, access to a service, or deployment.

## What the synthetic candidate can prove

| P0 area | Evidence to record against the exact candidate | What it does not prove |
| --- | --- | --- |
| Core authority and durable journal | Storage and gateway gate: atomic state/journal/outbox, restart and nonduplicating replay | Host or multi-node fencing, production durability |
| Scoped operator API and workspace lifecycle | [Gateway](r05-workspace-gateway.md) and operator walkthrough: list/read isolation, separate freeze and thaw permissions, stale-epoch refusal, revocation and replay | Live identity integration, an actual workspace session or effects on a real machine |
| Backup and restore | [Recovery drill](r04-recovery-drill.md): copied artifact, source-independent restore, integrity, pending work stays in reconciliation | Actual power loss, offsite retention, live recovery time or authorization to replay external effects |
| Reproducible source and operator receipt | Exact branch push runs on both platforms, trusted digest of the transferred copy, verified extraction and the seven stages in the completed [record](offline-lab-acceptance-record.md) | A release package, installation on a real standalone node, or independent sign-off by itself |

Use the evidence actually present at that commit. A later gate, a passing parent or a PR preview is not evidence of the exact candidate. Record an absent prerequisite or check as **NOT RUN**, not **PASS**.

## Separate pilot decision

Record each row as **PASS**, **FAIL**, **NOT RUN**, or **OUT OF SCOPE** for the proposed pilot. For **PASS**, cite who verified it, when, the exact build and authorized environment, and the evidence location. **OUT OF SCOPE** requires an explicit scope decision and no dependency on that feature; it is not a pass.

| Pilot dependency | Evidence needed before use |
| --- | --- |
| Standalone node and native independent access | Authorized disposable deployment; successful setup, maintenance and access independently of the workspace path; all applicable [native inventory rehearsal](p0-native-inventory-rehearsal.md) gates I1–I6c (including I5a–I5c and I6a–I6c separately) and the independently recorded rollback, with independent evidence and no inherited PASS |
| Real authentication and network boundary | Explicitly authorized identity and network configuration; observed scope, revocation and isolation with approved lab identities |
| One human workspace and remote desktop | Provision, connect, freeze/thaw where in scope, disconnect and recover an actual lab session; record the client/platform and any limits |
| Microphone and SIP | Authorized end-to-end lab checks within the applicable network and permissions, with observed audio and call results recorded separately |
| Recovery and rollback | Independently witnessed isolated restore, reconciliation of pending effects, and a documented rollback/exit path with measured evidence for the proposed scope |
| Owner and operator approval | Supported scope, licensing and inventory confirmed; independent operator sign-off and explicit owner disposition |

If a dependency is **FAIL** or **NOT RUN**, the pilot that depends on it is **NO-GO**. Keep the offline result separate and record the missing evidence and the next decision or test that would resolve it. Never infer pilot approval from a green CI run, a checksum, a mock, or this checklist.

## Pilot disposition record (operator handoff, not deployment permission)

Use one record per proposed pilot and exact candidate. Keep this record with the [lab acceptance record](offline-lab-acceptance-record.md); do not place live identifiers, credentials or sensitive evidence in Git.

| Field | Required entry |
| --- | --- |
| Candidate identity | Full Git SHA, verified artifact digest and actual runtime versions; link to the exact candidate's offline evidence |
| Authorized scope | Disposable lab environment reference, approved test window and permitted dependencies; explicit exclusions and their owner decisions |
| Dependency disposition | Each pilot dependency above has its own status, verifier, timestamp, evidence reference and residual limits; no inherited PASS from another build or environment |
| Recovery and stop conditions | Named operator responsible for stopping; independent native access, verified rollback/restore reference, unresolved safety or isolation defects |
| Independent acceptance | Operator/reviewer identity, reviewed candidate and scope, date, evidence references, and any unresolved findings; author self-review is not independent acceptance |
| Owner decision | Explicit dated GO or NO-GO for the same candidate and scope; record the decision reference, not a presumed approval |
| Final disposition | NO-GO by default until all applicable dependencies and independent acceptance are PASS and owner GO is recorded |

Decision rules:

- An absent, stale, conflicting or unverifiable item is NOT RUN or FAIL as appropriate; either blocks the dependent pilot. OUT OF SCOPE is permissible only with an explicit owner decision and a demonstrated absence of dependency. It cannot waive security, isolation or recovery needed by the actual scope.
- A later candidate, changed environment, expanded permissions or changed dependency invalidates the affected evidence and the previous GO. Re-evaluate the affected rows and obtain a new disposition before use.
- A GO records readiness only for the named scope. It does not itself authorize a deployment or a live operation. Follow the separate owner authorization and native recovery requirements in the [delivery plan](delivery-plan-2026-12-09.md) and [engineering standard](engineering-standard.md).
- If NO-GO, record the first blocking prerequisite, responsible owner/operator and the next bounded test or decision. Do not execute that test against live infrastructure without explicit authorization.

No pilot disposition is asserted by this template.
