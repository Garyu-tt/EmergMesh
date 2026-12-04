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

Where included, record the extended thaw evidence: cross-tenant denial despite target grant, stale-epoch denial, desired-state thaw and reopen/replay, denial of both fresh and replayed thaw after selective grant revocation, preserved read and historical freeze replay, restored thaw replay and final scoped state. For older candidates mark absent checks NOT RUN. No actual workspace start is tested.

## Disposition

- Independent operator sign-off and time: pending.
- Lab disposition: **BLOCKED** until the exact push, transfer verification and independent run are recorded.
- Pilot disposition: **not authorized by this record**.
- First blocker and next action:
