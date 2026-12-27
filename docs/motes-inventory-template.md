# Motes cross-repository inventory worksheet

Status: template only. An empty or partially completed row is an explicit unknown, not evidence of integration.

Use this worksheet for Stage 0 of ADR-001. Complete one row per authority or integration boundary before proposing an adapter. Keep secrets, personal data, production identifiers and live payloads out of this document.

## Evidence record

| Field | Required value |
|---|---|
| Component | Exact repository and subsystem name |
| Owner | Team or maintainer accountable for the contract |
| Source revision | Immutable commit SHA or versioned API/schema |
| Authority | The fact this component alone owns |
| Read interface | Method, schema version, authentication context and scope |
| Write/effect interface | Method, schema version, idempotency contract and authorization point; write `none` if absent |
| Receipt/evidence | Authoritative result identifier and how it is verified |
| Revocation | How membership, grant, passport or resource access is revoked and how quickly it takes effect |
| Failure behavior | Timeout, retry, ambiguous outcome and recovery semantics |
| Test evidence | Exact fixture/test command, environment and result URL or artifact digest |
| Reviewer | Independent reviewer and review date; author self-check is not independent review |
| Status | `verified`, `partial`, `blocked` or `not-started` |

## Required inventory rows

| Boundary | Questions that must be answered | Current disposition |
|---|---|---|
| Human identity and tenant | Which issuer authenticates the principal? Where is tenant membership resolved? What revision invalidates cached membership? | Unknown until source contract is pinned |
| Agent passport | Who issues and revokes passports? How is the issuer authenticated? Which fields are authority-bearing? | Unknown until issuer and lifecycle API are verified |
| Policy evaluation | Which service evaluates resource policy? Is the decision rechecked at read and effect commit? | Unknown until native owner confirms |
| Capability registry | Where are capability schemas versioned? How are scope, risk and required approval represented? | Unknown until schema and owner are pinned |
| TaskLease | Which transaction boundary owns lease, revision and fencing? Can stale workers be rejected at every mutation? | Prototype evidence must remain separate from mainline evidence |
| Native resource owner | Which service owns the resource state and its authoritative receipt? | One row per service; never infer from a UI client |
| Approval | Which authenticated human or independent authority approves the canonical plan digest? What invalidates approval? | No agent self-approval |
| Companion / ExoUI | Which accepted client revision owns plan, status, approval and cancellation UX? | Cross-repository dependency; do not claim integration without evidence |
| Provider / worker | What bounded input is sent, what secrets are excluded, and how are ambiguous effects reconciled? | Provider execution does not confer authority |

## Acceptance rules

1. Pin source revisions; a branch name or a PR title is not immutable evidence.
2. Record implementation evidence separately for `main`, an unmerged PR and a local experiment.
3. A missing owner, schema, revocation path or authoritative receipt is a blocker, not a presumed pass.
4. Test at least two synthetic tenants and principals with different scopes. Include cross-tenant denial, revocation during queued work, stale fencing, stale approval and ambiguous external outcome.
5. Verify the native service again at the point of effect. A Motes-side allow decision is not a substitute for the resource owner's authorization.
6. Require independent review and exact-HEAD CI for implementation PRs. Documentation checks do not qualify runtime behavior.
7. Do not connect live provider credentials, ingest private records, send messages, place calls or provision accounts as part of inventory.

## Completion gate

Stage 0 is complete only when every required boundary has an accountable owner, pinned contract revision, authority statement, revocation behavior and test evidence—or an explicit blocker accepted by the project owner. A completed worksheet is an inventory artifact, not authorization to deploy or to begin external effects.
