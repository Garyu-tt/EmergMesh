# December 7 offline candidate: operator handoff

**Target: disposable synthetic lab only.** This is a repeatable evidence checklist, not a release approval. Use it against one exact working-branch commit. Do not touch main, real servers, credentials, or tenant data. A missed December 7 checkpoint does not authorize a narrower live pilot.

## Before the run

1. Record the full candidate SHA and confirm which working-branch commit it names. Use source already reviewed for lab use; a green PR alone is not an accepted source tree.
2. Open the native Windows and Linux Offline acceptance jobs for that exact SHA. Record the URLs, runtime version and result. A run at a parent, a PR head before merging, or a different merge SHA does not replace this check.
   The clean-source CI step also records the commit and archive checksum and reruns the canonical suite outside the checkout. On a pull request, the workflow can test a preview merge commit; use the accepted branch's push run for exact-commit evidence. CI does not replace the independent operator's verification below.
3. Create a fresh empty scratch directory outside the checkout. From Git with the selected commit available locally, run `git archive --format=tar --prefix=EmergMesh/ --output=<scratch-path>/candidate.tar <full-commit-sha>`, substituting quoted paths as needed. Record the archive SHA-256 (`Get-FileHash -Algorithm SHA256` on PowerShell or `sha256sum` on Linux). Copy the archive and a trusted copy of the checksum to the lab operator through an approved private channel if a handoff is needed. The hash detects changes relative to that copy; it does not sign or authorize the archive.
4. In that new directory, verify the copied hash against the trusted checksum. Check the archive's embedded commit using `git get-tar-commit-id < candidate.tar` (Bash or Command Prompt; from PowerShell use `cmd /c "git get-tar-commit-id < candidate.tar"`). Require success and an exact match with the full candidate SHA recorded in step 1; stop if either check fails. Only then run `tar -xf candidate.tar` and enter the resulting `EmergMesh` folder. Do not extract arbitrary or unreviewed archives. The check must not depend on a sibling repository, working-tree changes, or .git metadata.

## Run from the extracted source

Use Node 22.16.0 for the supported lab matrix. Record `node --version`, platform, and the outcome of **every** gate in the extracted commit's `.github/workflows/offline-acceptance.yml`; stop on failure. For the baseline below the commands are:

```text
node tools/check-architecture.mjs
node sim/test.mjs
node --test core/store.test.mjs api/workspace-gateway.test.mjs core/wal-snapshot.test.mjs core/receipt-atomicity.test.mjs
node tools/verify-lab-recovery.mjs
```

If the selected commit uses a shared acceptance command, run that command instead of the baseline list. Do not assume proposed scripts exist. Independently record the workspace evidence: scoped read, desired-state freeze, replay after restart, and a different tenant denied. Where included in the selected commit, record synthetic grant revocation in the operator walkthrough: the list becomes empty, get and retry are denied, and restoring the grant allows the original replay without a new state transition. The baseline gateway and recovery suites exercise these with synthetic identities and storage; a human workspace with remote desktop, microphone and SIP is **not run** by those suites.

The recovery drill must show that the restored copy opens without the original database path, that an unresolved delivery stays in reconciliation, and that replay does not duplicate the command. An offline freeze changes desired state, not a real workspace or session. Record the first failing check and exact error; do not mask a failure by switching to a different SHA.

## Record and disposition

| Record | Minimum evidence |
| --- | --- |
| Source | Full accepted working-branch SHA, archive SHA-256, embedded commit ID and extraction platform |
| Native CI | Exact-SHA Windows and Linux jobs, runtime and pass/fail |
| Clean extraction | Runtime, commands, results and reviewer's independent sign-off |
| Scope | Which synthetic checks passed; **NOT RUN** for unverified live requirements |
| Disposition | Lab only / blocked; owner decision separate for any pilot |

If verification fails, keep the outputs and the rejected SHA, discard only the disposable extracted lab directory, and restart from the previous accepted SHA with a fresh synthetic database. Do not overwrite the archive or change a real database to make the drill pass. Store any real-world rollback plan separately; this handoff does not authorize restoring to a live target.

**Baseline evidence, 4 December (not a December 7 sign-off):** Working SHA `d9c7303aeb7720cc0ba53aa2ae056d3625cb4ae7`, [native CI](https://github.com/Garyu-tt/EmergMesh/actions/runs/47317712384) green. Windows clean extract with no .git, Node 26.1.0: architecture, 292 simulator cases, 34 Node tests and standalone synthetic recovery passed. Archive SHA-256 for that local export: `4c8a23a0070ac2943c6d540631873c10716840dc78712e2c982aaeb80958bb0e`. Node 26.1.0 is additional local evidence, not a replacement for the pinned CI runtime. Independent operator sign-off, a real workspace, live identity, remote desktop/audio/SIP, power-loss and pilot approval remain unverified here.
