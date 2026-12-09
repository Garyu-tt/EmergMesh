# December 9 P0 checkpoint — pilot disposition candidate

Technical recommendation: **NO-GO** for a live pilot depending on any unverified P0 capability. This is a documentary checkpoint, not an owner decision, independent acceptance, or permission to operate infrastructure. See [master issue #377](https://github.com/Garyu-tt/EmergMesh/issues/377), [delivery plan](delivery-plan-2026-12-09.md) and [P0 evidence contract](p0-scope-evidence.md). It updates the December 8 draft ledger's assessment, not the system's state or release authority.

## Verified baseline, December 9

The observed integration candidate is `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9` on `architecture/r03-simulator`. It is not independently accepted by this checkpoint.

- Exact-head [push run 47448965475](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475): completed successfully. [Linux job](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475/job/145445543965) and [Windows job](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475/job/145445543579) both report success for prerequisite check, offline acceptance gates and repeat from clean source.
- [PR run 47448972425](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448972425) also reports success; it does not replace exact push evidence.
- Independent archive transfer and operator acceptance are **NOT RUN** in this checkpoint: no operator receipt, trusted transferred-archive digest or independent sign-off has been established here. Use the [handoff](offline-candidate-handoff.md) and [acceptance record](offline-lab-acceptance-record.md). CI does not establish these results.
- The above evidence is for the pinned baseline, not for later PRs or the commit containing this document.

## Ordered path to a pilot decision

Status is relative to the proposed pilot; NOT RUN means that qualifying evidence has not been established in this review. A synthetic pass is not a pilot pass. Actual identities, inventory and evidence stay in approved private storage. Authority names are roles, not appointments.

| Gate | Owner / authority | Status | Required exit evidence |
| --- | --- | --- | --- |
| A — Offline candidate | Core, independent operator | NOT RUN | Exact accepted SHA, trusted transferred tar digest, clean extraction, all seven stages and independent receipt. |
| B — Permission and independent recovery access | Owner, node adapter | NOT RUN | Explicit isolated lab permission, authorized disposable standalone node, native administration tested independently of the workspace; approved rollback and supported licenses. |
| C — Scoped access and durable control | Security, Core | NOT RUN | Authorized real identity/network tests including revocation and cross-tenant refusal; restart and reconciliation with no duplicate external effect. |
| D — One real human workspace | Workspace domain, adapters | NOT RUN | Stable ID, provision, remote desktop, authorized lifecycle controls, disconnect and recover; verify actual effects rather than desired state. |
| E — Media and telephony | Media/telephony adapters | NOT RUN | Observe microphone and SIP independently using approved test identities and endpoints. |
| F — Recovery and exit | Storage, independent operator | NOT RUN | Restore without source, reconcile pending effects, verify exit/rollback and record measured recovery; test the proposed scope. |
| G — Pilot authorization | Owner, independent operator | NOT RUN | Reviewed exact candidate, agreed scope, private inventory, licenses, risks, actual evidence and explicit owner disposition. |

A and permission planning can proceed independently. Obtain B before real lab actions; C precedes exposed workspace access; D precedes claims about end-to-end workspace media; F can be rehearsed in parallel after B, but must qualify the actual proposed scope before G. A blocked gate must remain blocked; no implicit acceptance by a downstream check. OUT OF SCOPE requires explicit owner decision and no dependency on that capability. A required NOT RUN or FAIL means NO-GO.

## Immediate next action

Complete the independent offline handoff against one reviewed exact candidate and request only the isolated-node/native-access test authorization needed for B. Do not access real infrastructure, initiate SIP calls, migrate data, deploy, or change the supported scope based on this record. No claim of a December 7 checkpoint or a December 9 operator sign-off is made.

## Review and rollback

Documentation only: no new authority, dependency, runtime behavior, secrets, or gate change. Verify exact SHA, workflow event, job statuses, local document links, and alignment with the P0 evidence contract. Reject any unsupported pilot PASS. Rollback by reverting this document commit; retain the historical evidence in Git.
