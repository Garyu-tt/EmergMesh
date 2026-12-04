# Offline lab acceptance record

Copy this record for one disposable **synthetic** lab candidate. Use the [operator handoff](offline-candidate-handoff.md) for the procedure. Keep the completed receipt and evidence in an approved location; do not commit real inventory, operator contact details or tenant data.

## Source and transfer

| Record | Value |
| --- | --- |
| Exact accepted working-branch commit (40 hex characters) | |
| Exact push workflow URL (not a pull-request preview) | |
| Windows job URL, result and Node version | |
| Linux job URL, result and Node version | |
| Exported tar basename, size in bytes and independently recorded SHA-256 | |
| Copied tar digest, embedded commit and trusted verifier result | |
| Lab platform and exact Node, Git and tar versions | |

The checksum is for the specific transferred tar, not a separate CI export. Do not take the expected checksum or commit solely from the received manifest. If copied bytes or embedded commit do not match the trusted record, stop before extraction and mark the lab **BLOCKED**.

## Independent clean-source run

Where supported, `node tools/run-lab-checks.mjs --report` emits one versioned JSON document on stdout and leaves the detailed logs on stderr. It uses the same gates and exit code as the ordinary run; after the first failed stage the rest are marked `not_run`. Keep the raw logs as evidence and record the exact commit separately. The JSON is not an independent sign-off.

Before the run, create a new evidence directory outside the extracted source, in an approved location. For example, from the extracted `EmergMesh` directory, the commands below create a sibling named `evidence`. An existing directory is not reused. In a failed run, keep all three files and the first error. A missing or unreadable report is not a pass, even if other output looks successful.

PowerShell 7: preserve the native result even when the caller promotes nonzero exits to terminating errors. The script block changes that preference only for the gate command. Node opens both output files as literal paths and writes the original byte streams without PowerShell wildcard resolution or text conversion.

```powershell
$evidence = New-Item -ItemType Directory -Path ../evidence -ErrorAction Stop
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$capture = @'
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const directory = process.argv[1];
const out = fs.openSync(path.join(directory, 'gates.json'), 'wx');
try {
  const err = fs.openSync(path.join(directory, 'gates.stderr'), 'wx');
  try {
    const run = spawnSync(process.execPath, ['tools/run-lab-checks.mjs', '--report'],
                         {stdio: ['ignore', out, err], windowsHide: true});
    if (run.error) throw run.error;
    if (!Number.isInteger(run.status)) throw Error('Offline checks did not return an exit code');
    process.exitCode = run.status;
  } finally {
    fs.closeSync(err);
  }
} finally {
  fs.closeSync(out);
}
'@
$gateExit = & {
  $PSNativeCommandUseErrorActionPreference = $false
  & $node --input-type=commonjs -e $capture -- $evidence.FullName
  $LASTEXITCODE
}
Set-Content -LiteralPath (Join-Path $evidence.FullName 'exit-code.txt') -Value $gateExit -ErrorAction Stop
```

POSIX shell:

```sh
(
  mkdir ../evidence || exit 1
  if node tools/run-lab-checks.mjs --report > ../evidence/gates.json 2> ../evidence/gates.stderr; then
    gate_exit=0
  else
    gate_exit=$?
  fi
  printf '%s\n' "$gate_exit" > ../evidence/exit-code.txt || exit 1
  exit "$gate_exit"
)
```

A complete pass requires exit code zero, the expected report version, and all seven stages marked `pass`. A nonzero exit stays a failure even if a partial report has some passing stages. Record the exact tested commit in the source and transfer section; the gate report does not identify the commit.

For an automated format check, run `node <trusted-checkout>/tools/check-saved-lab-report.mjs <evidence>/gates.json <evidence>/exit-code.txt` from the already reviewed tools checkout, substituting and quoting all three paths. It checks the ordered seven-stage pass, zero report exit code and the pinned Node version, and rejects duplicate JSON properties. With the optional second argument it also requires the separately saved process exit code to be zero. Without that argument it validates the JSON only. This checks the saved files, not actual execution, archive bytes, commit or operator identity; verify those separately. Use a stable, trusted evidence directory.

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

## Disposition

- Independent operator sign-off and time: pending.
- Lab disposition: **BLOCKED** until the exact push, transfer verification and independent run are recorded.
- Pilot disposition: **not authorized by this record**.
- First blocker and next action:
