# Review gate audit — 2027-01-02

Scope: public GitHub metadata and PR content inspected at 2027-01-02 11:16 Europe/Kyiv. This is an observation snapshot, not an acceptance record.

## EmergMesh

| PR | State observed | Decision |
|---|---|---|
| [#2072](https://github.com/Garyu-tt/EmergMesh/pull/2072) — reject Unicode format controls in receipt IDs | Open, ready for review, mergeable reported true; targets `chat/run15-real-unicode-receipt-tests`, not `main` | Do not merge. A Sourcery-authored review-guide comment is present; no independent approval or exact-head acceptance was established in this audit. |
| [#2071](https://github.com/Garyu-tt/EmergMesh/pull/2071) — snapshot isolation regression | Open, Draft | Not mergeable while Draft. |
| [#2070](https://github.com/Garyu-tt/EmergMesh/pull/2070) — R04 evidence snapshot | Open, Draft | Not mergeable while Draft. |

The repository README describes `main` as a design/publication snapshot and identifies R03/R04/R05/R06 as separate workstreams. R04 SQLite laboratory evidence must not be represented as a production deployment or as multi-host consistency.

## Acceptance boundary

- No PR was merged.
- No Sourcery command, bot invocation, reply, or repeat review was requested.
- The existence of a green check, if present on a different revision, is not evidence for the current head.
- Before merge, inspect the exact head diff, all non-bot reviews, required checks on that exact head, merge base, and repository rules.
- Keep implementation work on its own workstream branch; do not move R04 lab code into `main` by implication.

## Evidence limitations

This audit used GitHub PR metadata and the public README/status documents. It did not execute Node.js tests or establish a fresh Offline Acceptance result.