# Offline lab acceptance record

Copy this record for one disposable **synthetic** lab candidate. Use the [operator handoff](offline-candidate-handoff.md) for the procedure. Keep the completed receipt and evidence in an approved location; do not commit real inventory, operator contact details or tenant data.

## Source and transfer

| Record | Value |
| --- | --- |
| Exact accepted working-branch commit (40 hex characters) | |
| Exact push workflow URL (not a pull-request preview) | |
| Windows selected run ID, attempt number, job URL, result and Node version | |
| Windows `Run all offline acceptance gates` and `Repeat offline acceptance from clean source` outcomes and evidence (same selected attempt) | |
| Linux selected run ID, attempt number, job URL, result and Node version | |
| Linux `Run all offline acceptance gates` and `Repeat offline acceptance from clean source` outcomes and evidence (same selected attempt) | |
| Prior failed or interrupted attempts (separate run/attempt/job, first error and evidence location; attach history if needed) | |
| Exported tar basename, size in bytes and independently recorded SHA-256 | |
| Separately trusted expected commit and SHA-256 (record reference, outside the copied manifest) | |
| Reviewed verifier checkout commit and tool path (or trusted verifier file digest and review reference) | |
| Actual copied tar digest, embedded commit and byte count | |
| Trusted verifier command, exit status and raw output location | |
| Lab platform and exact Node, Git and tar versions | |

The checksum is for the specific transferred tar, not a separate CI export. Record the expected pins before verification and the observed values afterwards; keep the verifier's own reviewed identity separate from the candidate commit. If using the documented legacy manual check, record the trusted Git/tool versions, commands, exit results and evidence instead, and mark the newer verifier NOT RUN. Do not claim automated verification from a manual comparison. Do not take the expected checksum or commit solely from the received manifest. If copied bytes or embedded commit do not match the trusted record, stop before extraction and mark the lab **BLOCKED**.

## Independent clean-source run

Where supported, `node tools/run-lab-checks.mjs --report` emits one versioned JSON document on stdout and leaves the detailed logs on stderr. It uses the same gates and exit code as the ordinary run; after the first failed stage the rest are marked `not_run`. Keep the raw logs as evidence and record the exact commit separately. The JSON is not an independent sign-off.

Before the run, create a new evidence directory outside the extracted source, in an approved location. For example, from the extracted `EmergMesh` directory, the commands below create a sibling named `evidence`. An existing directory is not reused. In a failed run, keep every file that was produced and the first error; a capture failure may leave an incomplete receipt. Preserve the three distinct raw files (`gates.json`, `gates.stderr`, and `exit-code.txt`) for every attempted run, including a legitimately empty `gates.stderr`. Record their locations. Missing or unreadable evidence leaves the lab BLOCKED even if other output looks successful; record a capture/transfer failure separately from a gate that actually failed. Do not reconstruct a missing file from the other two.

PowerShell 7: preserve the native result even when the caller promotes nonzero exits to terminating errors. The script block changes that preference only for the gate command. Node opens both output files as literal paths and writes the original byte streams without PowerShell wildcard resolution or text conversion. It creates the exit-code sidecar only after obtaining a native child exit status and closing both output streams. A wrapper failure without that status leaves incomplete evidence, not a fabricated gate exit code.

```powershell
$evidence = New-Item -ItemType Directory -Path ../evidence -ErrorAction Stop
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$capture = @'
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const directory = process.argv[1];
let status;
const out = fs.openSync(path.join(directory, 'gates.json'), 'wx');
try {
  const err = fs.openSync(path.join(directory, 'gates.stderr'), 'wx');
  try {
    const run = spawnSync(process.execPath, ['tools/run-lab-checks.mjs', '--report'],
                         {stdio: ['ignore', out, err], windowsHide: true});
    if (run.error) throw run.error;
    if (!Number.isInteger(run.status)) throw Error('Offline checks did not return an exit code');
    status = run.status;
  } finally {
    fs.closeSync(err);
  }
} finally {
  fs.closeSync(out);
}
fs.writeFileSync(path.join(directory, 'exit-code.txt'), `${status}\n`, {flag: 'wx'});
process.exitCode = status;
'@
$gateExit = & {
  $PSNativeCommandUseErrorActionPreference = $false
  & $node --input-type=commonjs -e $capture -- $evidence.FullName
  $LASTEXITCODE
}
if (-not (Test-Path -LiteralPath (Join-Path $evidence.FullName 'exit-code.txt') -PathType Leaf)) { throw 'Capture failed before recording the native exit code; retain incomplete evidence.' }
if ($gateExit -ne 0) { throw "Offline gates or capture exited $gateExit; retain the raw receipt." }
```

POSIX shell: use the same byte-preserving native capture. A missing child status leaves incomplete evidence rather than a shell-generated gate status.

```sh
(
  mkdir ../evidence || exit 1
  node --input-type=commonjs - ../evidence <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const directory = process.argv[2];
let status;
const out = fs.openSync(path.join(directory, 'gates.json'), 'wx');
try {
  const err = fs.openSync(path.join(directory, 'gates.stderr'), 'wx');
  try {
    const run = spawnSync(process.execPath, ['tools/run-lab-checks.mjs', '--report'],
                         {stdio: ['ignore', out, err], windowsHide: true});
    if (run.error) throw run.error;
    if (!Number.isInteger(run.status)) throw Error('Offline checks did not return an exit code');
    status = run.status;
  } finally {
    fs.closeSync(err);
  }
} finally {
  fs.closeSync(out);
}
fs.writeFileSync(path.join(directory, 'exit-code.txt'), `${status}\n`, {flag: 'wx'});
process.exitCode = status;
NODE
)
```

A complete pass requires exit code zero, the expected report version, and all seven stages marked `pass`. A nonzero exit stays a failure even if a partial report has some passing stages. Record the exact tested commit in the source and transfer section; the gate report does not identify the commit.

For an automated format check, run `node <trusted-checkout>/tools/check-saved-lab-report.mjs <evidence>/gates.json <evidence>/exit-code.txt` from the already reviewed tools checkout, substituting and quoting all three paths. It checks the ordered seven-stage pass, zero report exit code and the pinned Node version, and rejects duplicate JSON properties. The checker accepts a JSON-only invocation for format diagnostics, but for lab acceptance supply the second argument (`exit-code.txt`) and require the separately saved process exit code to be zero. A missing or unreadable exit-code file leaves the lab BLOCKED; a JSON-only pass is insufficient. This checks the saved files, not actual execution, archive bytes, commit or operator identity; verify those separately. Use a stable, trusted evidence directory.

### Saved-report checker record

Complete this record for the actual invocation from the reviewed checkout. Preserve the checker output separately from the raw gate receipts. The checker's process exit is not the gate's saved process exit in `exit-code.txt`.

| Checker evidence | Recorded value |
| --- | --- |
| Reviewed checker checkout commit (full SHA) | |
| Actual command, including both raw receipt paths | |
| Checker process exit code | |
| Preserved checker stdout location | |
| Preserved checker stderr location (note an actual empty stream) | |

A nonzero or unverified checker exit, an invocation without both receipt paths, or missing checker evidence does not support lab PASS. Do not infer a checker result from the gate output. Record both checker exit `0` and the exact stdout JSON field `processExitVerified: true`; a successful JSON-only diagnostic does not emit that field.

### Optional raw receipt transfer inventory

If the raw evidence is copied to another approved location, record the original and copied byte counts and SHA-256 digests independently for each file. Use `sha256sum < "$file"` and `wc -c < "$file"` on POSIX or `Get-FileHash -Algorithm SHA256 -LiteralPath <file>` and `(Get-Item -LiteralPath <file>).Length` on PowerShell, substituting the actual literal paths. Keep the source and copied locations distinct; do not replace original evidence with a copied file or reconstruct a missing receipt.

| Raw file | Original path / bytes / SHA-256 | Copied path / bytes / SHA-256 |
| --- | --- | --- |
| `gates.json` | | |
| `gates.stderr` (zero bytes is valid) | | |
| `exit-code.txt` | | |

A missing file or a mismatch means the copied receipt cannot establish the run; retain the originals and record the transfer failure separately. Matching digests establish byte equality only, not execution, approval, or identity. The existing saved-report check and independent acceptance still apply.

Set each row to **PASS**, **FAIL**, or **NOT RUN**. Record the command and evidence location; keep the first actual error on failure. If an older commit does not include a gate, mark it NOT RUN rather than inheriting evidence.

| Stage | Status | Evidence |
| --- | --- | --- |
| Architecture | NOT RUN | |
| Architecture regressions | NOT RUN | |
| Simulation | NOT RUN | |
| Storage and gateway | NOT RUN | |
| Operator walkthrough | NOT RUN | |
| Standalone recovery | NOT RUN | |
| Candidate evidence | NOT RUN | |

Record the extracted directory was a fresh copy without .git, the final command exit code, and the recovery result separately. Synthetic workspace checks cover scoped read, desired-state freeze, restart/replay and tenant separation; they are not evidence that a real desktop, microphone, SIP, live identity, or physical power-loss recovery worked. Those capabilities remain **NOT RUN** unless separately approved and actually verified.

Where included, record the extended thaw evidence: cross-tenant denial despite target grant, stale-epoch denial, desired-state thaw and reopen/replay, denial of both fresh and replayed thaw after selective grant revocation, preserved read and historical freeze replay, restored thaw replay and final scoped state. For older candidates mark absent checks NOT RUN. No actual workspace start is tested. Where the walkthrough includes the `journal` evidence, require revision 2, exactly two operations and two pending outbox rows, with zero delivery receipts; record NOT RUN if absent. This confirms only synthetic durable intent, not external delivery.

### Record operator walkthrough journal evidence

Locate the operator walkthrough JSON in the preserved raw `gates.stderr` between `Checking operator walkthrough` and the next `Checking ...` stage marker (or the end of that run). Record the exact file and line or byte range. The stage summary in `gates.json` does not contain these values. Use the nested `journal` object from that walkthrough, not similarly named counts from standalone recovery. Record each value independently; a missing value is NOT RUN and a present unexpected value is FAIL. A missing or truncated walkthrough record does not establish a pass.

| Walkthrough journal observation | Status | Evidence |
| --- | --- | --- |
| `journal.revision`: 2 | NOT RUN | |
| `journal.operations`: 2 | NOT RUN | |
| `journal.pendingOutbox`: 2 | NOT RUN | |
| `journal.receipts`: 0 | NOT RUN | |

These counts establish synthetic durable intent only, not delivery or live workspace execution.

### Record standalone recovery evidence

For the selected candidate, record each observation and its raw evidence location separately. A passing recovery stage alone does not establish which individual observations were exercised. For the final restored state use the nested `finalRestore` fields, not the top-level counts from the original snapshot. Mark absent checks NOT RUN; do not reconstruct evidence or infer live recovery.

For a `--report` run, locate the standalone recovery JSON in the preserved raw `gates.stderr` between `Checking standalone recovery` and the next `Checking ...` stage marker (or the end of the failed run). The runner sends both child output streams there; `gates.json` contains stage metadata, not these recovery fields. Record the exact file and line or byte range for the matching JSON; do not substitute a similar field printed by a different stage. A truncated or missing recovery record is not a pass.

| Recovery observation | Status | Evidence |
| --- | --- | --- |
| Successful standalone recovery envelope (`ok`: true, `mode`: `synthetic-offline`) | NOT RUN | |
| Restored synthetic copy opens without the original database path (`sourcePathUnavailable`: true) | NOT RUN | |
| Unresolved delivery remains in reconciliation (`outboxReservation`: `reconcile`) | NOT RUN | |
| Historical replay does not duplicate the command (`replayWithoutDuplicate`: `pass`) | NOT RUN | |
| Original snapshot revision (`snapshotRevision`): 2 | NOT RUN | |
| Later source revision before independent restored writes (`laterSourceRevision`): 3 | NOT RUN | |
| Original snapshot journal (`journalRows`): 2 rows | NOT RUN | |
| Original snapshot outbox (`outboxRows`): 2 rows | NOT RUN | |
| Completed receipt replay and conflicting digest refusal (`completedReceipt`: `replay_and_conflict`) | NOT RUN | |
| Synthetic tenant isolation (`tenantIsolation`: `pass`) | NOT RUN | |
| Original standalone recovery integrity (`integrity`: `ok`, separate from `finalRestore.integrity`) | NOT RUN | |
| Incomplete synthetic transfer is refused before opening SQLite (`shortTransferRefused`, where supported) | NOT RUN | |
| Equal-length altered transfer is refused before SQLite open (`sameSizeTransferRefused`, where supported) | NOT RUN | |
| Rejected copy files are removed (`rejectedCopiesRemoved`, where supported) | NOT RUN | |
| Existing verified destination is preserved (`existingDestinationPreserved`, where supported) | NOT RUN | |
| Final restored revision after synthetic thaw and receipt replay (`finalRestore.revision`, where supported): 3 | NOT RUN | |
| Final restored journal (`finalRestore.journalRows`): 3 rows | NOT RUN | |
| Final restored outbox (`finalRestore.outboxRows`): 3 rows total | NOT RUN | |
| Final restored outbox (`finalRestore.pendingRows`): 1 pending row | NOT RUN | |
| Final restored outbox (`finalRestore.completedRows`): 2 completed rows | NOT RUN | |
| Final restored receipts (`finalRestore.reservedReceipts`): 1 reserved receipt | NOT RUN | |
| Final restored receipts (`finalRestore.completedReceipts`): 2 completed receipts | NOT RUN | |
| Final restored integrity (`finalRestore.integrity`): `ok` | NOT RUN | |
| Final restore: source rows unchanged (`finalRestore.sourceRowsUnchanged`: true) | NOT RUN | |
| Backup artifact unchanged (`backupUnchanged`: true) | NOT RUN | |
| Complete durable rows preserved (`completeRowsPreserved`: true) | NOT RUN | |
| Restored synthetic thaw revision (`restoredThaw.revision`): 3 | NOT RUN | |
| Restored synthetic thaw replayed (`restoredThaw.replayed`: true) | NOT RUN | |
| Restored synthetic thaw not dispatched (`restoredThaw.dispatched`: false) | NOT RUN | |

These observations do not authorize restoring any real database or imply physical power-loss recovery.

### Record the first failure before comparing candidates

For each failed run, record the exact commit, OS, workflow step, first
failed gate and failing test or error. Mark later gates or workflow steps
**NOT RUN** if the runner stopped before reaching them. The PR title or
changed-file list alone does not establish the failure location; a changed
file may be the cause when supported by the logs or other evidence.
If setup fails or the run is interrupted before a gate fails, record that
error or interruption separately rather than inventing a failed gate.
Mark unreached gates NOT RUN and leave the lab disposition BLOCKED.

Record the workflow run ID, attempt number and individual job URL for
each OS (or state explicitly that an attempt number is unavailable).
Keep earlier failure logs and later rerun results as separate records,
even when the commit is unchanged. A successful rerun does not rewrite
the original failure; identify which exact attempt supplies the evidence
for each required job. Do not use a PR merge-preview result as the
accepted working-branch push or substitute a result from a different
commit. If an attempt or job cannot be identified, mark its evidence
incomplete rather than inferring a pass from the aggregate run status.

For example, the [Linux run for PR #222](https://github.com/Garyu-tt/EmergMesh/actions/runs/47413672100/job/145323608627)
failed in Storage and gateway: concurrent SQLite v0 migration reported
`database is locked`. Candidate evidence was not reached and the
clean-source repeat was skipped. The
[PR #224 rehearsal](https://github.com/Garyu-tt/EmergMesh/actions/runs/47415680686)
passed that test and both run steps after combining the candidate with a
WAL contention fix. Record it separately as a comparison, not as a pass
for #222, the accepted working branch, or the transferred archive. Use a
new accepted push and the corresponding clean-source evidence to update
the lab disposition.

## Disposition

Record a lab PASS only when all of the following are true for the same selected candidate:

- The accepted working-branch SHA and successful exact-push Windows and Linux jobs are identified, including both required acceptance steps in each selected attempt.
- The copied archive passes the trusted digest and commit verification before extraction.
- The independent clean-source run succeeds, all required stages and observations are PASS, and the raw receipt and separate exit-code check support the result.
- The independent operator signs off on that evidence for that exact candidate.

Recording a failed, interrupted, missing or unverified check is not satisfying it. Keep the lab BLOCKED when any required evidence is FAIL, NOT RUN, missing or ambiguous, or sign-off is pending. A legacy candidate's unavailable checks remain NOT RUN; a comparison against a newer candidate does not make them PASS. Record the actual blocker and next action, rather than substituting evidence from another commit.

- Independent operator sign-off and time: pending.
- Lab disposition: **BLOCKED** (change to PASS only when every applicable requirement above is satisfied).
- Pilot disposition: **not authorized by this record**, even if the synthetic lab passes.
- First blocker and next action:
