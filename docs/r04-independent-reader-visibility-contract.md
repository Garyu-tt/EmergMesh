# R04 independent-reader commit visibility contract

This document defines the acceptance boundary for readers that are opened before a
writer commits a control-state/outbox transaction. It complements the R04
persistent-store implementation and the regression coverage in
`core/store.test.mjs`.

## Required observation sequence

1. Open two independent store handles against the same database file.
2. Read through both handles and establish the committed baseline revision.
3. On a third SQLite connection, begin a write transaction.
4. Update the control-state row and insert/update the matching journal and outbox
   rows without committing.
5. Read through both already-open store handles. Neither may expose any part of
   the uncommitted transaction.
6. Commit the writer transaction.
7. Read again through both existing handles, without closing/reopening them.
8. Both handles must now expose the same committed revision and corresponding
   workspace/outbox projection.

## Invariants

- A reader must never combine a new control-state revision with old outbox rows,
  or vice versa.
- An uncommitted writer must not become visible merely because another handle
  performs a read.
- After commit, an existing reader must be able to observe the new committed
  snapshot on a subsequent read.
- The snapshot's revision, workspace owner/epoch and outbox records must agree.
- A failed or rolled-back writer must leave readers on the previous committed
  state.
- Tests must use independent SQLite connections; two references to one store
  object do not establish connection isolation.

## Acceptance matrix

| Scenario | Expected result |
| --- | --- |
| Reader opened before writer | Sees baseline committed state |
| Writer has uncommitted state/outbox changes | Reader still sees baseline |
| Writer commits | Subsequent reader query sees new state and outbox |
| Writer rolls back | Reader continues to see baseline |
| Store is reopened after commit | Reopened reader sees the same committed snapshot |

## Evidence required

Record the exact tested commit, Node.js version, SQLite version, test command and
result. Keep the reader-before-commit and reader-after-commit assertions in the
same test so the transition is observable. Do not describe this local SQLite
prototype as distributed consensus or claim cross-host linearizability.
