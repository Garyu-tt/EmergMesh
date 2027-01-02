# R04 SQLite snapshot acceptance checklist — 2027-01-02

This checklist is an acceptance aid for the single-node SQLite laboratory workstream. It is not evidence that the implementation passed, and it makes no production, multi-host, or exactly-once claim.

## Scope

The current open R04 review queue contains a stacked sequence of snapshot and WAL tests (#2062–#2067), plus the detached-snapshot regression in #2071. These changes remain review work; a Draft PR or a successful workflow on a parent commit does not qualify a different head.

## Required exact-head checks

For every candidate head:
- Record the full commit SHA, base branch, and parent PR/head when stacked.
- Run the repository's pinned Node.js 22.16.0 offline acceptance workflow against that exact SHA.
- Confirm the workflow actually executes the relevant test file; a documentation check or unrelated stage is not a substitute.
- Preserve the complete test log and workflow URL with the acceptance record.
- Require independent human review separately from CI. Do not treat a bot comment, author self-review, or this checklist as approval.

## Snapshot invariants

1. **Uncommitted writer isolation:** while a second connection holds a write transaction with uncommitted payload/revision/outbox changes, already-open readers continue to observe only committed state.
2. **Rollback:** after the writer rolls back, readers continue to observe the original committed owner, revision, payload, and outbox.
3. **Commit visibility:** after the writer commits and the reader ends its existing read transaction, a subsequent read observes the new revision, payload, and matching outbox row.
4. **Independent readers:** repeat the visibility assertions with two already-open reader connections; neither may observe partial state.
5. **Pinned WAL snapshot:** an explicit read transaction retains its pre-commit view until that transaction ends, then observes the committed revision.
6. **Detached snapshots:** mutating nested objects or adding properties to a returned snapshot must not mutate the live store or state observed after reopening.
7. **Busy first-open:** a fresh store that cannot acquire its required initialization lock must fail closed without leaving application markers or partially created tables; retry after lock release must succeed.

## Failure and cleanup requirements

- Every test must close all readers, writers, and store handles in guaranteed cleanup.
- A failed assertion must not leave a transaction open or a temporary database/WAL file behind.
- Reopen checks must use a fresh connection, not the same in-memory object.
- Tests must assert the complete relevant state tuple, not only a revision number.
- Keep fixtures deterministic and isolated; do not rely on timing sleeps to establish transaction ordering.

## Current review boundary

As of this snapshot, #2071 is Draft and #2062–#2067 are a stacked Draft sequence. Their existence describes proposed coverage, not acceptance. Any future review must first verify the current parent chain and run the checks on the exact proposed head.

No production migration, multi-host consistency, power-loss durability, external dispatch, or exactly-once effect guarantee is established by these tests.
