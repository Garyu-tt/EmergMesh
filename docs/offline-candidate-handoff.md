# December 7 offline candidate: operator handoff

**Target: disposable synthetic lab only.** This is a repeatable evidence checklist, not a release approval. Use it against one exact working-branch commit. Do not touch main, real servers, credentials, or tenant data. A missed December 7 checkpoint does not authorize a narrower live pilot.

## Before the run

Start a copy of the [offline lab acceptance record](offline-lab-acceptance-record.md). From the trusted, reviewed tools checkout, run [the prerequisite check](offline-lab-prerequisites.md) before exporting or verifying any archive. Stop on a nonzero exit. For a fallback commit without the check, record the manual Node, Git, tar and SQLite checks; do not mark the automated check as run.

1. Record the full candidate SHA and confirm which working-branch commit it names. Use source already reviewed for lab use; a green PR alone is not an accepted source tree.
2. Open the native Windows and Linux Offline acceptance jobs for that exact SHA. Record the URLs, runtime version and result. A run at a parent, a PR head before merging, or a different merge SHA does not replace this check.
   The clean-source CI step also records the commit and archive checksum and reruns the canonical suite outside the checkout. On a pull request, the workflow can test a preview merge commit; use the accepted branch's push run for exact-commit evidence. When available, the native checkout and clean-source steps each log a versioned stage report alongside the detailed diagnostics. Read the clean-source step for archived-source evidence; a skipped step or missing report is not a pass. CI does not replace the independent operator's verification below.
3. For a candidate containing the accepted export tooling, use the reviewed checkout with the selected local commit and run `node tools/export-offline-candidate.mjs <full-commit-sha>`. Keep the resulting tar and manifest together in the reported fresh directory. Record the full commit and SHA-256 of the actual handed-off tar in a separately trusted acceptance record (not only inside the manifest). Copy both files into a fresh operator directory outside the checkout through an approved private channel. For older commits without the tooling, use `git archive --format=tar --prefix=EmergMesh/ --output=<scratch-path>/candidate.tar <full-commit-sha>` (quote substituted paths) and independently record the SHA-256 with `sha256sum` or PowerShell `Get-FileHash -Algorithm SHA256`; do not claim the newer gate was run.
4. Before extraction, use an already trusted copy of `tools/verify-offline-candidate.mjs` from the reviewed tools, **not executable code from the unverified archive**. With Node 22.16.0 and Git available, run `node <trusted-verifier-path> <copied-directory> <trusted-full-commit> <trusted-sha256>` (quote substituted paths). Require exit 0 and the reported commit, digest and byte count to match the evidence. For a legacy manual archive, independently check the actual digest and use `git get-tar-commit-id` on the tar via stdin. Stop on any mismatch; never substitute the copied manifest's values for trusted inputs. Only then extract the reviewed tar into a separate empty disposable directory and enter its `EmergMesh` folder. This checks integrity, not signatures, safe extraction of arbitrary archives, or deployment approval.

## Run from the extracted source

Use Node 22.16.0 for the supported lab matrix. Record `node --version`, Git version, platform and the outcome of every gate. For the current integrated candidate run:

```text
node tools/run-lab-checks.mjs
```

Require exit 0 and the final PASS line after all seven stages: architecture, architecture regressions, simulation, storage and gateway, operator walkthrough, standalone recovery, and candidate evidence. The candidate evidence stage uses its own synthetic Git fixtures, so it also runs from a source extraction without .git. It does not verify the operator's original copied archive: step 4 is separately mandatory. For an older commit, use that commit's actual workflow and runner if present; record any absent stages as NOT RUN rather than silently omitting them. Independently record the workspace evidence: scoped read, desired-state freeze, replay after restart, and a different tenant denied. Where included in the selected commit, record synthetic grant revocation in the operator walkthrough: the list becomes empty, get and retry are denied, and restoring the grant allows the original replay without a new state transition. Where the walkthrough includes thaw, also record refusal without its separate grant, stale-epoch refusal, and the successful desired-state thaw and replay after reopen. For candidates containing the extended thaw evidence, additionally record cross-tenant refusal even with an explicit target grant, denial of fresh and replayed thaw after revoking only that grant, preserved read and historical freeze replay, successful thaw replay after restoring the grant, and the current scoped read/list. Mark missing extended evidence NOT RUN. These are desired-state checks, not a real workspace start. The baseline gateway and recovery suites exercise these with synthetic identities and storage; a human workspace with remote desktop, microphone and SIP is **not run** by those suites.

The recovery drill must show that the restored copy opens without the original database path, that an unresolved delivery stays in reconciliation, and that replay does not duplicate the command. For commits with snapshot transfer verification, also record that the incomplete synthetic copy was refused before opening SQLite. An offline freeze changes desired state, not a real workspace or session. Record the first failing check and exact error; do not mask a failure by switching to a different SHA.

## Record and disposition

Capture the exact push, actual archive receipt, individual stage outcomes and independent operator sign-off in the acceptance record. The outcome is lab only or blocked; keep any pilot decision separate.

If verification fails, keep the outputs and the rejected SHA, discard only the disposable extracted lab directory, and restart from the previous accepted SHA with a fresh synthetic database. Do not overwrite the archive or change a real database to make the drill pass. Store any real-world rollback plan separately; this handoff does not authorize restoring to a live target.

## Verified rehearsal baseline (4 December)

This is previous synthetic evidence, not a December 7 sign-off. Use it as a fallback reference; rerun the procedure for the actual handoff.

| Evidence | Verified value |
| --- | --- |
| Exact working-branch commit | `f409d6c9886cc70e9fcff345dd372f82da04c63a` |
| Push jobs for that commit | [Windows](https://github.com/Garyu-tt/EmergMesh/actions/runs/47380575128/job/145207253171) PASS; [Linux](https://github.com/Garyu-tt/EmergMesh/actions/runs/47380575128/job/145207253660) PASS |
| Actual transferred archive | `EmergMesh-f409d6c9886cc70e9fcff345dd372f82da04c63a.tar`; 532480 bytes |
| SHA-256 of those transferred bytes | `93b12dc7d1e9defff3bf732847da467759ed51f2a14ce0b59cab45333b24e912` |
| Local rehearsal of that same tar | [Windows](https://github.com/Garyu-tt/EmergMesh/issues/46#issuecomment-7418689303) and [Ubuntu under WSL](https://github.com/Garyu-tt/EmergMesh/issues/46#issuecomment-7419664086): Node 22.16.0, fresh extraction without `.git`, all seven gates passed, separately captured process exit 0 |
| Independent operator sign-off / live workspace, identity, desktop, microphone, SIP, physical power-loss | Pending / NOT RUN |

The local Windows export was transferred to Ubuntu/WSL without repacking. Each copy was verified before extraction against the separately recorded commit and digest. Do not substitute a checksum from the hosted job or a new export. The receipt documents this particular file's transfer, not authenticity of other archives, independent operator approval, or readiness for a live pilot.


**Earlier rehearsal, 4 December (not a December 7 sign-off):** Working SHA `d9c7303aeb7720cc0ba53aa2ae056d3625cb4ae7`, [native CI](https://github.com/Garyu-tt/EmergMesh/actions/runs/47317712384) green. Windows clean extract with no .git, Node 26.1.0: architecture, 292 simulator cases, 34 Node tests and standalone synthetic recovery passed. Archive SHA-256 for that local export: `4c8a23a0070ac2943c6d540631873c10716840dc78712e2c982aaeb80958bb0e`. Node 26.1.0 is additional local evidence, not a replacement for the pinned CI runtime. Independent operator sign-off, a real workspace, live identity, remote desktop/audio/SIP, power-loss and pilot approval remain unverified here.
