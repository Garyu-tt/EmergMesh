# Motes Stage 0 evidence snapshot — 27 December 2026

This is a dated inventory snapshot, not an integration or deployment claim. It records only evidence directly visible in the repository and the linked open proposals at the time of inspection.

## Repository baseline

| Item | Exact reference | What is established | What remains unproven |
|---|---|---|---|
| Default branch | `main` at `fa2a9beb9f31db342fbba3d0215296619a323f91` | Public project definition, architecture and evidence/status documentation | Motes runtime, authenticated task API, production identity or policy enforcement |
| TaskLease / agent authority ADR proposal | [Draft #1820](https://github.com/Garyu-tt/EmergMesh/pull/1820), head `b3e8be16a8afd6c9da3f4d6b1d7791e8c8a1a7d3` | Proposed authority boundaries and staged integration; explicitly distinguishes main from unmerged stack | No mainline implementation or independent approval |
| Inventory worksheet proposal | [Draft #1821](https://github.com/Garyu-tt/EmergMesh/pull/1821), head `956622a833d38924f164b604421d5aba5d75a313` | Reusable evidence fields and required authority rows | No completed inventory rows or verified cross-repository contracts |

## Stage 0 disposition

| Boundary | Current evidence | Status | Required next proof |
|---|---|---|---|
| Human identity and tenant | No issuer/API revision pinned in the audited main tree | blocked | Identify owner; pin issuer, membership lookup, tenant binding and revocation revision |
| Agent passport | Proposed in #1820; no mainline issuer/lifecycle contract established | blocked | Pin issuer, authority-bearing fields, authentication and revocation behavior |
| Policy evaluation | Architectural requirement only | blocked | Identify native policy owner and prove recheck at read and effect commit |
| Capability registry | No verified mainline schema/registry revision | blocked | Pin versioned schema, scope, side-effect class, idempotency and approval requirements |
| TaskLease | Runtime evidence is in an unmerged workstream, not this main snapshot | partial | Exact source pin plus independent stale-fence, cancellation, retry and concurrency acceptance |
| Resource state and receipt | Native service owners have not been inventoried in this snapshot | blocked | One owner/API/receipt/revocation row per service |
| Approval | ADR proposal specifies digest-bound human approval; no integrated implementation established | blocked | Verify authenticated approver, canonical plan binding, expiry and invalidation |
| Companion / ExoUI | Separate candidate workstreams; no Motes task UX integration established here | blocked | Pin accepted client revision and verify plan/status/approval/cancel/evidence flow |
| Provider / worker | No provider execution integration established | not-started | Define bounded input/output, secret exclusion, timeout and ambiguous-effect reconciliation |

## Acceptance boundary

- No independent review was present on #1820 or #1821 at inspection.
- Both proposals were Draft. Their existence does not change `main`.
- No exact-HEAD Actions run was returned for either documentation PR at inspection.
- No production deployment, provider credential use, private-record access, message send, call, provisioning or external effect is authorized by this snapshot.

## Exit criteria

Stage 0 is not complete while any required authority, source revision, revocation path or authoritative receipt remains unknown. Do not start an adapter merely because a proposed interface exists. The next useful work is to obtain owner-confirmed, immutable source pins for each boundary and record explicit blockers where those pins cannot be established.
