# R06 / R19 — integration review ledger: state and delivery journal

Snapshot: 2026-12-07 (Europe/Kyiv). References #377, #406, #407, #410, #411, #421, #434. This is a proposed integration sequence, not independent approval, a selected release candidate or production authorization. Lex Mechanicus applies.

Base inspected: `architecture/r03-simulator` at `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9`. Each receipt below is for the exact PR head only; never transfer it to a new combined or rebased commit.

| PR | Exact head | Parent/base | Offline Actions | Disposition at inspection |
| --- | --- | --- | --- | --- |
| #406 | `2a88ccf96e52af2fe8bee93bae152dfac4231368` | integration base | [PASS](https://github.com/Garyu-tt/EmergMesh/actions/runs/47667498578) | Non-draft, technical review only; independent acceptance missing |
| #407 | `9013ee2b363eaaf9daf4805475062936729127b7` | integration base | [PASS](https://github.com/Garyu-tt/EmergMesh/actions/runs/47656059471) | Draft, overlapping implementation with #410 |
| #410 | `915282dec8f1e65eb918813cd0b1da1f1e06f18d` | #406 head | [PASS](https://github.com/Garyu-tt/EmergMesh/actions/runs/47672901570) | Draft, combines journal/outbox and final state guards |
| #411 | `0e9ef1800ac57fb60af70fd2fd14283aecc175b5` | #410 head | [PASS](https://github.com/Garyu-tt/EmergMesh/actions/runs/47684846815) | Draft, extends combined trigger tests |
| #421 | `08d1e95658c1cff8a5a37f78da4d5182ab8ae7df` | #406 head | [PASS](https://github.com/Garyu-tt/EmergMesh/actions/runs/47688586817) | Draft, UTF-8/UTF-16 rollback matrix |
| #434 | `9e12e694b957ac4ad37a08797273efda7be36ad8` | #411 head | [PASS](https://github.com/Garyu-tt/EmergMesh/actions/runs/47705638312) | Draft, incorporates the #421 test delta without changing implementation |

The [Ubuntu job](https://github.com/Garyu-tt/EmergMesh/actions/runs/47705638312/job/146259433886) and [Windows job](https://github.com/Garyu-tt/EmergMesh/actions/runs/47705638312/job/146259434174) each show 249/249 in the combined test suite twice (checkout and clean-source repeat). Both passes include the 18 encoding × mutation checks and the separate cold-retry receipt test. These are synthetic test receipts, not an operator decision.

## Proposed ordering and conflict control

1. Independently accept #406 against its actual base; the UPDATE must leave exact revision and canonical TEXT payload. Its guard does not prove state after subsequent INSERTs.
2. Review #410 as the proposed continuation rather than merging #407 independently as well. The latter overlaps journal/outbox logic. #410 additionally checks state after both INSERTs; both touch the same store transaction. Reconcile the stack if #406 is squash-merged or the base moves.
3. Review #411 only after #410. The current patch includes disappearance of new rows, BLOB result/fingerprint, kind and revision mutations. Review #434 as the one combined test-only continuation. It preserves the #421 encoding matrix atop #411; do not also merge the overlapping #421 test delta. The result is pinned to the exact #434 head; rerun if its parent or source changes.
4. Reconcile other outstanding R06 changes before selecting a candidate. Run the complete offline suite on the actual resulting commit, including both platform jobs and source transfer/verification. Record new receipts and independent acceptance. No automatic merge, release selection or pilot based on this ledger.

## Required integration evidence

- Preserve previous completed delivery, journal and outbox contents on every rejected transaction; confirm the durable snapshot is unchanged and cold retry produces one new operation/outbox entry.
- Exercise corrupt state on UPDATE and after either INSERT, altered or missing new journal/outbox rows, and all supported database encodings. Verify canonical payload equality including raw NUL and byte-identical BLOB mutations.
- Check combined changes for interactions and run the rest of the offline gates; separate exact-SHA evidence from the operator's authorized isolated lab acceptance. Existing tests simulate faults; they do not establish protection from arbitrary external writers, distributed fencing, physical power-loss durability, actual adapter readiness or real recovery.

Rollback before any authorized rollout: revert the selected integration commits in dependency-reverse order on the candidate branch, re-run all offline gates and verify durable synthetic data before acceptance. No live changes are allowed. The ledger may be superseded when PR heads or base move.
