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
| Standalone node and native independent access | Authorized disposable deployment; successful setup, maintenance and access independently of the workspace path |
| Real authentication and network boundary | Explicitly authorized identity and network configuration; observed scope, revocation and isolation with approved lab identities |
| One human workspace and remote desktop | [Disposable lab drill](p0-workspace-media-drill.md), W1/W2/W3/W4: provision, connect, isolate, disconnect and recover an actual lab session; record the client/platform and any limits |
| Workspace freeze/thaw (where in scope) | W3: record authorized freeze and thaw native effects separately from ordinary reconnect; explicit owner disposition if excluded |
| Microphone | M1 and W4: authorized synthetic signal, denied and revoked capture, bounded stop and independent recovery; no real recordings |
| SIP | S1/S2 and W4: authorized isolated registration, signaling, bidirectional synthetic audio, route refusal and teardown; no public calls |
| Recovery and rollback | Independently witnessed isolated restore, reconciliation of pending effects, and a documented rollback/exit path with measured evidence for the proposed scope |
| Owner and operator approval | Supported scope, licensing and inventory confirmed; independent operator sign-off and explicit owner disposition |

If a dependency is **FAIL** or **NOT RUN**, the pilot that depends on it is **NO-GO**. Keep the offline result separate and record the missing evidence and the next decision or test that would resolve it. Never infer pilot approval from a green CI run, a checksum, a mock, or this checklist.
