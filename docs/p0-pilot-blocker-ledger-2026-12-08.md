# December 8 P0 pilot blocker ledger

Status: evidence inventory only; NO-GO for a pilot depending on the unverified P0 capabilities. This is not independent acceptance or deployment authority. See [#377](https://github.com/Garyu-tt/EmergMesh/issues/377), [engineering standard](engineering-standard.md), [pilot scope](p0-scope-evidence.md) and [delivery plan](delivery-plan-2026-12-09.md). Snapshot as of 2026-12-08; re-evaluate at the December 9 decision checkpoint.

## Pinned offline baseline

- Working-branch baseline: `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9` on `architecture/r03-simulator`. This is an observed candidate, not a designation of an independently accepted release.
- Exact-SHA [push workflow](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475): successful. [Linux](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475/job/145445543965) and [Windows](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475/job/145445543579) both successful.
- [PR workflow](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448972425): successful, but not a substitute for push or independently transferred-source evidence.
- Independent transferred-source receipt and operator disposition: NOT RUN / not established by this review. Complete the [offline lab acceptance record](offline-lab-acceptance-record.md) with actual evidence; do not infer these results from CI.
- Subsequent PRs or this documentation change do not inherit the above exact-SHA CI result.

## Critical path for the proposed pilot

Authority names below are contract owners, not assignments to named people. NOT RUN means no qualifying evidence established by this review, not a claim that no one has ever run a test. Do not use actual inventory or operator credentials in this repository.

| Dependency / authority | Pilot evidence status | Next evidence / decision |
| --- | --- | --- |
| Core: durable coordination and journal | NOT RUN | Record authorized isolated deployment and restart/reconciliation; confirm production migration and power-loss recovery, not just synthetic SQLite tests. |
| Security: scoped identity and network boundary | NOT RUN | Approved lab identities and network configuration; verify isolation, revocation and separate read/write scopes. |
| Node adapter: standalone setup and independent native access | NOT RUN | Owner authorizes disposable node; demonstrate native maintenance access even when the workspace connection fails. |
| Workspace domain and adapters: one actual workspace and remote desktop | NOT RUN | Record stable workspace ID, provision/connect/disconnect/recover, supported client and actual effects of lifecycle controls. |
| Media/telephony adapters: microphone and SIP | NOT RUN | Observe authorized audio and calls independently of synthetic session state; record platform and limits. |
| Storage: verified backup/restore and exit | NOT RUN | Independently witnessed restore without the source, reconciliation of pending effects, rollback procedure and measured recovery evidence. |
| Owner and independent operator: supported scope and rollout authorization | NOT RUN | Confirm licensing, private inventory, agreed scope and independent sign-off; record explicit go/no-go. |

The smallest useful next step is to complete the exact-candidate offline handoff and obtain explicit permission for an isolated standalone node and native-access recovery test. Do not start real provisioning, networking, audio, or migration until the relevant authorization exists. The pilot is NO-GO while any required row is NOT RUN or FAIL. OUT OF SCOPE is an explicit owner decision and only valid when the pilot has no dependency on that row.

## Change contract

This ledger adds no new state authority, dependency, runtime behavior, or credentials. It separates verified CI from unavailable pilot evidence; no production change or readiness claim. Review exact SHA and job links, compare rows with the P0 checklist, and reject any unsupported PASS. Rollback: revert the documentation commit. Keep live evidence and personal/inventory data outside the repository.
