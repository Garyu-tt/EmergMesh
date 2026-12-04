# R04–R05 delivery plan — 4–9 December 2026

Status: proposed target milestones, not a promise or approval for live deployment. Dates Europe/Sofia. Monday 7 December is the first candidate checkpoint; Wednesday 9 December is a go/no-go checkpoint for a limited pilot. Scope is reduced before quality gates are relaxed. If a blocker remains, deliver a lab candidate and record a NO-GO rather than deploy.

## Professional references
Adapt Google SRE production readiness and gradual rollout, Kubernetes KEP/PRR and graduation criteria, NIST SSDF secure lifecycle. Keep process lightweight: a proposal, contract, threat/failure analysis, tests, independent review and acceptance evidence for every material change. Avoid duplicating mature native products.
- https://sre.google/sre-book/reliable-product-launches/
- https://sre.google/workbook/canarying-releases/
- https://www.kubernetes.dev/blog/2022/08/11/enhancing-kubernetes-one-kep-at-a-time/
- https://csrc.nist.gov/pubs/sp/800/218/final

## Roles
Owner: requirements, business priorities, real environment inventory and permissions, decisions, independent acceptance, deployment authority. Assistant: architecture, code, tests, review support, documentation and evidence collection during authorized work sessions. External agents may develop isolated contracts if explicitly assigned; no shared credentials or conflicting writes. AI review of its own work is not independent acceptance. No implied continuous background activity. Each work session starts by reviewing current head, CI, open blockers and outstanding acceptance, then implements the highest-priority coherent task.

## Milestones
| Date | Target | Exit evidence |
| --- | --- | --- |
| Fri 4 Dec | Architecture baseline and core | ADRs, authority map, release blocker ledger, versioned storage/schema and command boundary; verify existing CI |
| Sat 5 Dec | Integrated lab control | Typed authenticated command/read API, tenant isolation, durable operation/outbox, simulated adapters and replay/failure scenarios; no production import of sim |
| Sun 6 Dec | Workspace path | Clean install in disposable lab, single node, golden-image contract, workspace provisioning, connection/audio/SIP tests where fixtures or authorized lab hardware available |
| Mon 7 Dec | First candidate | Reproducible lab setup, one end-to-end human workspace, scoped operator interface, backup/restore, documented rollback, CI and exact commit evidence |
| Tue 8 Dec | Acceptance | Faults, concurrent commands, load and security, secret handling, restore and exit, independent review, fix P0 defects |
| Wed 9 Dec | Pilot go/no-go | Verified requirements, supported licenses, actual lab client/audio/telephony and recovery tests, inventory and operator approval before any live canary |

## Scope priority
P0: core authority, authenticated tenant-scoped API, durable journal, one standalone node, native independent access, safe workspace lifecycle, secure network, working remote desktop and microphone, basic SIP provisioning, verified backup/restore, simple administration. A P0 feature not verified is either outside the candidate's declared scope or blocks any pilot depending on it. No production claim for mocks.
P1: extra node, safe cold relocation with real fencing, expanded device management, agent support, provider-grouped SIP monitoring, basic accounting. No HA claim without failure-domain and recovery evidence.
P2: advanced autonomy, voice conversion/translation benchmarking, broad automation, heterogeneous plugins, GPU scheduling, fleet rollout and extensive UX. Do not put an unverified dependency on the critical path. Actual model licensing/performance required before production. Existing native tools may provide interim supported workflows; do not retain parallel internal implementations.

## Release evidence
Each milestone records exact SHA, requirements and pass/fail/blocked evidence, actual runtime versions, CI run, reviewer, residual risks, rollback and supported scope. Security/recovery/isolation defects are stop-ship. Set quantitative SLOs from measured lab baseline and business constraints; do not fabricate measurements. All servers remain untouched unless explicitly approved. Branch remains draft until independent acceptance and merge authorization. 

For the December 7 lab checkpoint, use the [offline candidate operator handoff](offline-candidate-handoff.md). Capture the evidence in the [offline lab acceptance record](offline-lab-acceptance-record.md). Use the [P0 evidence and pilot scope checklist](p0-scope-evidence.md) to keep laboratory results separate from the pilot decision.
