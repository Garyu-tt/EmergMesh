# EmergMesh

Graph-driven, open-source-oriented infrastructure orchestration for isolated virtual desktops, identity, network, audio, support and recovery.

**Status: design / offline simulation. No production deployment.**

The repository contains only synthetic examples; real inventory, credentials, tenant identifiers and recovery keys must remain outside Git.

Core principles: desired/observed separation, authoritative adapters, tenant isolation, independent data plane, fenced failover, guaranteed resource floors, independently recoverable backups, review before deployment.

## Engineering constitution

[Lex Mechanicus](docs/engineering-standard.md) and [contributor rules](AGENTS.md) define mandatory architecture and acceptance gates. The R04 core is a laboratory storage prototype; production readiness has not been established.

## Run the synthetic recovery drill

Run `node tools/verify-lab-recovery.mjs` on Node 22.16.0. See the [lab recovery contract](docs/r04-recovery-drill.md) for its checks and limits. The drill uses the active R05 workspace gateway and no real database.

## Run the complete offline acceptance suite

Run `node tools/run-lab-checks.mjs` on Node 22.16.0. It runs the same four gates as GitHub CI: architecture, simulation, persistent store and gateway, and the standalone recovery drill. It stops at the first failure and exits nonzero. All fixtures are synthetic; passing is not deployment approval.
