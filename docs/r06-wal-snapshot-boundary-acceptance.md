# R06 WAL snapshot boundary acceptance

Status: acceptance contract only; no backup implementation or test pass is claimed.

Related work: issue #38. Keep this experiment separate from the R04 writer-race tests (#25) and receipt lifecycle work (#24).

## Safety boundary

Use a disposable synthetic SQLite database created by the test fixture. Never point this test at an operator database, a user library, or a live workspace. The test must not modify production data or claim multi-host consistency.

## Required topology

- Writer connection W opens the fixture and starts an explicit write transaction.
- W changes a committed field and inserts a matching outbox/journal row, but does not commit yet.
- Snapshot operation S creates a self-contained backup using the repository's supported SQLite backup path.
- Reader R opens only the resulting backup file, not the source database.
- A second snapshot is made after W rolls back, and another after W commits, to exercise both terminal outcomes.

The test must coordinate these phases with explicit barriers. Sleeps and scheduler timing are not synchronization.

## Invariants

| Phase | Source committed view | Backup view | Required result |
|---|---|---|---|
| W has uncommitted changes | Old revision | Old revision | No dirty data copied |
| W rolls back | Old revision | Old revision | Reopened backup remains self-contained |
| W commits | New revision | Depends on snapshot boundary | Backup is internally consistent |
| Backup is reopened elsewhere in the test | Exact captured revision | Same captured revision | No source WAL/SHM dependency |

A backup is judged against the transaction boundary it actually captured. Do not require a backup started before commit to magically contain a later commit.

## Assertions

1. The backup opens after the source connection and its temporary sidecar files are closed.
2. Its schema integrity check succeeds.
3. The revision, owner/tenant, payload and journal/outbox rows all belong to one committed state.
4. No row from W's uncommitted transaction appears.
5. Repeated backup creation does not mutate the source database.
6. Test cleanup removes only fixture-owned database, WAL, SHM and backup paths.

## Failure handling

- A busy/locked result is not silently converted into PASS. Retry only where the production backup API documents a bounded retry contract; otherwise assert the explicit failure result.
- A child-process crash or timeout must fail the test and include the phase name.
- Do not weaken SQLite synchronous, journal or locking settings to make the fixture pass.
- Preserve the original fixture and report the exact SQLite runtime/version.

## Acceptance evidence

Record exact source SHA, Node.js and SQLite versions, command, exit code, captured phase results and hashes of the closed backup files. Run the same test on Ubuntu and Windows. Until those runs pass on the exact candidate SHA, status remains NOT RUN or BLOCKED—not PASS.

## Non-goals

This test does not establish distributed consensus, multi-host fencing, exactly-once external effects, production backup retention, or disaster-recovery RPO/RTO.
