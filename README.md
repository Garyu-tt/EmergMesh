# EmergMesh

Graph-driven, open-source-oriented infrastructure orchestration for isolated virtual desktops, identity, network, audio, support and recovery.

**Status: design / offline simulation. No production deployment.**

The repository contains only synthetic examples; real inventory, credentials, tenant identifiers and recovery keys must remain outside Git.

Core principles: desired/observed separation, authoritative adapters, tenant isolation, independent data plane, fenced failover, guaranteed resource floors, independently recoverable backups, review before deployment.

## Engineering constitution

[Lex Mechanicus](docs/engineering-standard.md) and [contributor rules](AGENTS.md) define mandatory architecture and acceptance gates. The R04 core is a laboratory storage prototype; production readiness has not been established.

## Run the synthetic recovery drill

Run `node tools/verify-lab-recovery.mjs` on Node 22.16.0. See the [lab recovery contract](docs/r04-recovery-drill.md) for its checks and limits. The drill uses the active R05 workspace gateway and no real database.

## Walk through one synthetic workspace

Run `node tools/verify-workspace-walkthrough.mjs` on Node 22.16.0. It takes no arguments and uses a fresh temporary database. The JSON report shows the initial workspace, scoped list before and after a desired-state freeze, a denied cross-tenant read, and exact replay after reopening. It also checks a separately authorized desired-state thaw (including missing-grant, cross-tenant and stale-epoch refusal), revocation/regrant and historical replay. The independently read `journal` summary must show revision 2, two operations, two pending outbox entries and zero delivery receipts; the second tenant remains unchanged. It exits nonzero on any mismatch. No VM, network transport, production identity or outbox dispatch is exercised. For independent backup-and-restore, use the recovery drill above.

## Run the complete offline acceptance suite

Before running the gates, execute `node tools/check-lab-prerequisites.mjs` with no arguments. This read-only-to-the-checkout diagnostic checks the exact pinned Node version, built-in SQLite, Git and tar, including an isolated temporary Git SHA-256 repository probe and a tar create/extract round-trip with exact binary content comparison. The tar probe ignores inherited `TAR_OPTIONS` and cleans up its synthetic scratch directory; it does not validate ambient tar options for other commands. Inspect the JSON `ok` and `checks` fields; a nonzero exit is a blocker to investigate, not a reason to skip the gates. The preflight does not establish executable trust, compatibility with every candidate archive or production readiness.

Run `node tools/run-lab-checks.mjs` on Node 22.16.0 from any working directory (using the script's path). The same entry point runs in GitHub CI: architecture and its regressions, simulation, persistent store and gateway, operator walkthrough, independent recovery, and candidate archive export/verification (requires Git and tar). It stops at the first failure and exits nonzero. All fixtures are synthetic; passing is not deployment approval.

For diagnostic evidence, add `--report` to emit a single version-1 JSON report on stdout (child diagnostics remain on stderr). Each executed gate includes `durationMs`, rounded monotonic elapsed milliseconds including process startup/shutdown; failed gates also have a duration, and unexecuted gates omit it. Compare matching stages and environments to investigate slow Windows or Linux runs; these are diagnostic measurements, not a performance guarantee. Each stage has a configured `timeoutMs` even when not run. A failed stage also includes `failureKind`: `timeout`, `launch`, `signal`, or `exit`. Read stderr for the underlying diagnostic. Exit status, gate order and timeout budgets are unchanged. A timed-out gate's direct child is forcibly terminated rather than relying on its SIGTERM handler; descendant cleanup is not guaranteed. Use only disposable synthetic fixtures.

## Prepare and verify offline candidate evidence

See [exact-commit source export](docs/offline-candidate-archive.md) and [independent evidence verification](docs/offline-candidate-verification.md). The archive is source-only and the digest must be obtained from a separately trusted acceptance record; this is not deployment approval.
