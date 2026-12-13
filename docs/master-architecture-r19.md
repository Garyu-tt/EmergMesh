# R19 — Master architecture and first deployment baseline

Status: proposed consolidated ADR for review. Not production approval. References #377 and #363–#376. Lex Mechanicus and AGENTS.md apply. No actual estate inventory, credentials, addresses, personal data or private topology belong in this public repository.

## 1. Scope and invariants

EmergMesh is the infrastructure substrate for corporate desktops, personal applications, Noosphere, Motes, media/AI services and other workloads. Applications remain independently deployable; their business logic does not enter Core. Reuse existing native systems. Deterministic code owns infrastructure decisions; LLMs may reason and propose within scoped permissions. No duplicated authority, synthetic evidence presented as real, unrestricted cross-tenant access, blind retry of uncertain side effects, or dependency on the UI/AI for a running data plane.

Existing R03/R04/R05/R06 contracts and the engineering standard are the starting point. New Rxx labels in this ADR describe design sections, not shipped software releases.

## 2. Authority and integration matrix

| Domain | Authoritative state / responsibility | Existing terminology / epic |
| --- | --- | --- |
| Core | Coordination, durable operation journal and receipt reconciliation, authoritative object identity and desired state orchestration | Persistent core; #377 |
| Atlas | Scoped resolver and projections of authoritative graph, observed routes and signed recovery snapshots; not second inventory | Internal Noosphere graph terminology; #365 |
| Identity/security | Directory is authoritative for user identity; security domain owns grants, tenant policies and trust | Sigil; #369 |
| Network | Desired connectivity policy and native observed route/firewall/DNS state | Fabric; #366, #369 |
| Node runtime | Enrollment, observed capabilities, health, execution through authoritative native adapters | Compute/module lifecycle; #370 |
| Scheduler | Resource reservations, admissions and placement proposals; Core coordinates exclusive ownership | Resource; #371 |
| Workspace | Stable logical VM identity, lifecycle and approved profile; hypervisor observes actual execution | Compute; #367 |
| Storage | Dataset catalog, backup manifest, retention, verified restore evidence | Reliquary; #368 |
| Media | Authoritative media profile and session graph, audio endpoints and backend selection | Vox; #372 |
| Motes | Agent passports, identities, WorkUnits, conversations, task leases, provider bindings | #363 |
| Observability | Evidence, incidents and runbook proposals; does not replace domain authorities | Enginseer; #373 |
| Control surfaces | Control Center, external Workplace Client, Windows Guest Companion, scoped API/MCP; projections only | #366, #374, #372 |
| Recovery plane | Independent authorized access, minimal trusted local recovery snapshot and bootstrapping | #365, #375, #376 |

The existing external Noosphere application (knowledge/data workload) is distinct from the internal graph concept named Noosphere in R03. Use Atlas for infrastructure discovery and routing; resolve code naming through a compatibility ADR, not a parallel graph or arbitrary rename. Preserve external application's data and API.

## 3. Common integration contract

Use versioned typed identities, desired/observed revisions, owner and tenant scope, capability and authority, observed time/freshness, evidence/provenance. Relationships are typed (dependency, placement, routing, authorization, monitoring); a path does not imply permission. A request binds actor, target, intended effect, authorized scope, policy revision, operation ID and preconditions. Plan -> check -> reserve/fence -> execute through adapter -> read back -> durable receipt -> reconcile. No automatic retry of an ambiguous non-idempotent write. Simulation stays isolated; injected proof booleans are never production fencing, credentials or evidence.

Each domain has one writer per state and explicit conflict/migration rules; physical host versus guest capacity cannot be counted twice. Normal control-plane coordination and recovery-plane independence are different properties. Independent gateways use separately bootstrappable trust and local snapshots; stale data is marked and cannot authorize arbitrary mutations. A three-host quorum cannot safely guarantee normal shared writes on a single surviving host.

## 4. Dependencies and bootstrap DAG

Direction below means prerequisites before dependents; actual workload ordering is derived from verified inventory.
- A: Existing authorized native access and target identity; minimal local trust and out-of-band recovery where available.
- B: Independent recovery gateway, local signed Atlas bootstrap manifest, authorized read-only inventory. B depends on A, never on Core or online vault.
- C: Minimal network, DNS, identity/secrets foundation using bootstrap configuration; depends on A/B. Avoid circular requirements (e.g. vault needs DNS whose credentials need vault).
- D: Storage catalog, verified independently recoverable backup and key path; depends on A/B/C.
- E: Durable standalone Core, scoped command API and Node Runtime; depends on B/C/D for stateful release; local lab may use isolated synthetic prerequisites.
- F: Real node/hypervisor/network/identity/storage adapters, Scheduler and workspace lifecycle; depends on E plus native sources C/D.
- G: One disposable Windows workspace, VPN connection modes, remote desktop, independent basic mic/audio and applicable SIP, minimal client and Guest Companion; depends on F and scoped Media service.
- H: Observability and policy-bound runbooks, additional nodes and measured recovery; basic telemetry is a prerequisite for G, rich UI is not.
- I: Motes, external Noosphere adoption and advanced shared AI/media capabilities, then broader estate migration in approved waves. Adoption can begin independently after applicable A–F gates; do not make AI a dependency for basic VDI or recovery.

First GPU host is standalone bootstrap and temporary buffer; no HA claim until independent hosts and failure domains are measured. Never destroy old access or data before verified replacement. Evacuate/rebuild/rejoin one host at a time, after capacity, restore, authorization and rollback gates.

## 5. User-visible contracts

External Client: approved split/full WireGuard VPN profiles, DNS/IPv6 protection, quality-aware gateway selection, connect/reconnect, scoped VM start/stop/restart, support. Full-tunnel failure must not silently leak traffic. A changed egress IP may break sessions.

Windows Guest Companion: signed EXE in every managed Windows image, nonprivileged tray/control UI plus minimal privileged endpoint service where necessary. Shared media profile with external Client: device, mute, pitch, translation, authorized voice conversion, noise suppression, diagnostics and live requested/active/degraded state. Stable virtual audio device where supported. Real input timestamp only (no keystroke contents), authorized call/job protection, and warnings for idle shutdown. No hypervisor credentials. Both clients are presentations of the same authoritative profile, not local competing authorities.

Four-hour inactivity graceful shutdown configurable per profile; Always On exemption; 14-day inactive archival after successful verified restore gate; archive retention 30 days from archival; offboarding retention distinct (90 days proposed policy subject to organizational/legal constraints). No cleanup on stale activity, protected workload, active session or failed backup. General backup retention is still an owner/tenant policy decision; do not invent a production default. Preserve independent business-data retention.

Media processing backend is selected independently of workspace placement. Benchmark remote vs co-located CPU/GPU processing, latency/jitter, real-time factor, concurrency, resource cost, and call continuity. Move a VM only if measured benefit justifies downtime/capacity and the approved policy permits it; no click-to-migrate during a call. Raw voice fallback must be explicit and authorized. No presumed GPU memory pooling. Basic audio and ordinary client operations work without AI.

Motes: two external Dot workers may share one logical Manager using durable state and fenced task claims; 17 candidate API bindings validated separately, fast event-driven replies, scheduled GPT workers optional, Telegram/Slack authorized enrollment and project scopes. Stable identity separate from provider/worker/device. No promise of Dot heartbeat precision or platform capabilities without lab proof. History and voice processing require permitted scope and applicable consent. No unrestricted admin credentials.

### R47/R48 follow-up: shared workspace shell and access policy

Refs #949, #950 and #947. These refine the P0 client surface without replacing the access broker or introducing a new authority. Start with an authorized assigned-workspace flow and synthetic contracts; preserve the accepted R46 native 1080p/60 path as a fallback; FSR and frame generation remain optional. Do not disrupt an active session, modify the Golden Image, or add production authentication without controlled review.

| Responsibility | Owner / boundary | Acceptance evidence |
| --- | --- | --- |
| Enrollment and workspace assignment | Identity/security and broker; token exchange, scoped grants, revocation and per-operation enforcement | Deny stale, revoked, unauthorized and cross-tenant requests; verify a single signed token-enrolled client package, WireGuard transport, broker authorization and automatic assigned-VM connection; no manual IP/PIN or hypervisor credentials in normal flow |
| Control Center assignments and feature grants | Identity/security policy via Control Center; users, groups, devices and workspaces; individual operation, feature, language, voice-profile and provider grants | Server-side default deny, revocation and audit; denied or locked operations cannot be enabled by either client |
| Start/resume, restart, graceful shutdown | Workspace lifecycle through the scoped API; idempotent operation receipts | Explicit confirmation of disruptive actions; disconnect only ends a connection, never powers off the VM; separate confirmed guest logoff is not shutdown |
| Shared settings and policy locks | Media/profile domain and security policy; revisioned shared profile, device-specific endpoints remain local | Two authorized surfaces converge for authorized translation and voice settings; verify available VPN status on the external client and mirrored authorized controls on the Guest Companion, stale revisions conflict, locks remain enforced server-side |
| RDP-style connection bar and cursor | External Windows Client; presentation only, no new frame-generation requirement | Top-center overlay hidden by default in fullscreen, top-edge reveal, pin/unpin and autohide, keyboard access, no taskbar overlap, connection status, assigned desktop, latency/network quality and collapsible diagnostics; minimize/restore, fullscreen/windowed transitions and reconnect; bar clicks not forwarded, no stuck keys/buttons or unexpected focus theft; suppress remote cursor only after verified host capability, synchronize shape/hotspot, prevent duplicate pointers and preserve local OS acceleration |
| Display geometry and input | External Windows Client; native monitor and input presentation, existing remote transport | Auto-fit to physical monitor, aspect preservation, resizable window and 100/125/150% DPI; correct pointer mapping with bar visible, clipboard and keyboard shortcuts; compare stream latency with retained R46 baseline, no added video-frame requirement |
| Audio and microphone controls | Shared authorized media profile; local device selection and capability-aware UI | Show only available controls/modes (speaker mute/volume, microphone enable/mute and device selection, original/translated/mixed audio); verify actual audio, microphone and translation, with unsupported modes explicitly unavailable |
| Guest Companion and sign-in | Signed Windows tray client; supported Windows identity/Credential Provider only if necessary | Independent recovery sign-in retained; no OS authentication bypass, signed build and controlled canary |
| macOS follow-up | Existing client contract with native platform adapters | #947 remains a separate hardware acceptance track, not a prerequisite for the Windows P0 |

Record the actual client build, environment, operator, server-side authorization outcome, session lifecycle and observed audio/mic behavior. Distinguish simulated policy/profile tests from real media, UI and network acceptance. Preserve a working rollback route. None of these rows is marked PASS by this ADR. Start with offline shared policy/profile and shell fixtures, then broker integration and a signed canary; real acceptance must include both surfaces and the supported recovery path.

## 6. Release scope and sequencing

P0: independent access, inventory/Atlas, one authorized disposable standalone node, actual scoped authentication and network, one Windows workspace with remote desktop and basic microphone, applicable SIP, minimal Guest Companion/client integration, lifecycle, backup/restore and rollback. Use maintained native software first. Required dependencies must be PASS, not mock success.
P1: second/third node, measured migration and fencing, backup replication and recoverability, controlled provider/agent integration, richer client, policy-aware operational support.
P2: advanced translation/voice conversion, wider Motes participation, sophisticated scheduling, rich graph UI, larger fleet migration and fault tolerance beyond measured scope. Priorities are proposals for delivery, not permission to remove owner requirements. Distinguish corporate resource floors and media QoS from development scope priority.

The existing December 7 offline checkpoint and December 9 limited pilot go/no-go in docs/delivery-plan-2026-12-09.md remain target dates, not deployment approval or promises. If a dependency is unverified, reduce declared pilot scope explicitly or NO-GO.

## 7. Verified repository snapshot and blocker ledger

As inspected before this ADR: main tree 5f7cde8cb0502113d790866e8cf30e08a0af3750 contained README only; actual integration branch architecture/r03-simulator head 34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9 had 71 files. Offline workflows 47448972425 and 47448965475 passed on Linux and Windows at that exact head; independent review and real deployment are not established. PR #362 was open against that branch at inspection. Recheck latest head and review outstanding changes before implementation. Do not blindly merge main or treat offline simulator as production. This document is a review proposal, not evidence that its requirements exist.

| Gate | Status at review | Required evidence |
| --- | --- | --- |
| Offline exact candidate | CI PASS at inspected SHA only | Separate reproducible operator evidence and independent acceptance |
| Real independent agent/human access | NOT RUN | Gateway multi-enrollment, authorized MCP compatibility, failure-domain and fallback test |
| Actual estate inventory and capacity | NOT RUN | Private read-only inventory, dependency map, resource floors and N-1/N-2 feasibility |
| Native execution and scoped auth | NOT RUN | Authorized lab identity, revocation, adapter and fencing evidence |
| Real VPN/client/Windows/mic/SIP | NOT RUN | End-to-end authorized disposable session and isolation |
| Guest Companion/media backend | NOT RUN | Signed installer, shared settings, device persistence, latency and routing benchmarks |
| Live backup/restore/cutover | NOT RUN | Verified application-consistent restore and rollback, operator sign-off |
| Production rollout | NO-GO | Required P0 dependencies accepted, inventory, licensing, owner approval |

Open decisions: reconcile existing NetBird versus NetBind/WireGuard management by adapter capability and current deployment evidence (do not deploy two competing overlays); choose tested recovery access product and supported multi-gateway registration; select storage/backup backend and retention after inventory; choose production coordination/fencing implementation separately from lab SQLite; determine actual platform/driver/licensing constraints and media SLOs. Keep these explicit rather than selecting untested software as production baseline.

## 8. Traceability and release acceptance

#363 Motes; #364 estate; #365 Atlas/recovery access; #366 external Client; #367 workspaces; #368 storage; #369 security; #370 nodes; #371 resources; #372 media/Guest Companion; #373 telemetry; #374 Control Center; #375 bootstrap; #376 disaster recovery; #377 master review.

Each change must have one coherent owner, contract, failure behavior, regression tests, exact-head CI and independent review. Report PASS/FAIL/NOT RUN/OUT OF SCOPE with exact build, reviewer, environment and evidence. No production secrets or real inventory in Git. No installation, live fault injection, cutover, destructive migration or main promotion authorized by this ADR. Next engineering focus: one coherent P0 vertical slice and blocker resolution, not expanding architecture or endlessly polishing peripheral offline checks.
