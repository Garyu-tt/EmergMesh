# Lex Mechanicus: engineering constitution

Status: mandatory development policy. Not evidence of production readiness.

## Release gate
A change must have a clear scope, authoritative owner for each state, explicit dependency and capability contract, compatibility and migration decision, threat/failure analysis, bounded resources, observability and recovery procedure, tests and independent acceptance. A known defect in a changed contract blocks acceptance. Unknown or untested production-critical behavior blocks deployment. Passing tests is necessary but insufficient. Record residual risks honestly; no blanket claim that architecture is flawless.

## Architecture
Core coordinates, domain modules own invariants, adapters translate native APIs, gateways enforce authenticated scoped policy, UI is presentation. Dependencies point inward; side effects only through authorized adapters. Simulation remains isolated and never imported into production. Domain decisions are deterministic given explicit inputs; clocks, randomness and I/O enter via injected authorities. No duplicated authority, hidden global mutable state, cyclic bootstrap dependency, unrestricted cross-tenant access, unbounded retry or implicit insecure fallback. Explicit transaction boundaries, epochs, idempotency and reconciliation are required.

## No legacy policy
Do not retain a second implementation as a permanent workaround. Refactor before extending a broken contract. Replace and remove obsolete paths with verified migration and rollback; keep historical versions in Git and supported recovery artifacts, not active code. A compatibility adapter or versioned migration may be necessary for safe upgrades; document owner, support window, exit condition and tests. Do not sacrifice existing data to achieve a clean tree. Prototype and lab files are visibly separate, have no production dependencies and may be discarded when replaced. Mature supported external components are allowed.

## Acceptance process
Review current PR head and existing defects, define acceptance conditions, implement one coherent change, run static checks, unit, integration, fault and security tests appropriate to the changed contract, review dependency/licensing and recovery impact, independently accept actual commit. No bypass of branch protections or review. Critical changes require independent reviewer and real isolated lab evidence before deployment. Maintain architecture decision records for material choices. All automated agents follow this process. CI checker is a structural tripwire, not a proof of semantics or complete import security.

## R04 initial audit
SQLite prototype has green previous CI including process-kill tests, but remains lab-only. Open release blockers: production schema upgrade/backup acceptance (lab v0 → v1 gate is implemented), authenticated API and scoped query authorization, authoritative policy/evidence rather than booleans, durable external-effect inbox/reconciliation, verified backup/restore and real storage power-loss acceptance, distributed ownership/fencing, full domain integration, production dependency/runtime security review. No live deployment or main merge authorized. Before integrating R03, extract tested domain contracts from sim/; never import simulation into core. SQLite single-node choice is provisional, not distributed consensus.
