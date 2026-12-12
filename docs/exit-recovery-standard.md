# Exit, recovery and succession standard

Status: proposed architecture and offline acceptance model; no deployed controls.

## Universal anti-lock-in contract
Every module must expose a documented native administrative path, configuration export/import with version and integrity manifest, backup and tested restore, reversible installation or documented replacement, and an owner-approved exit procedure. Preserve native service access when EmergMesh is unavailable; never require global UI, agent or proprietary account to recover the control plane. Exports must be portable but encrypted where sensitive; no credentials in Git, graph or ordinary logs. Open-source alone does not establish recoverability.

## Ownership and emergency access
Organization-owned domains, licenses, identities, repositories, certificates, cloud accounts and recovery stores. Separate tenant ownership from platform ownership. At least two independently authenticated authorized recovery operators (or an approved organizational custody arrangement with independent factors); no shared passwords, no personal MFA dependency, no AI-held master recovery credentials. Escrow secrets and recovery keys under appropriate role separation, audit and access controls. Verify access from a clean authorized device without incumbent admin or primary identity service. Emergency access is scoped, logged and reviewed, not a bypass of authorization.

## Recovery dependency graph
Model recovery_requires separately from runtime_requires and access grants. Every dependency must have an authoritative inventory entry, verified recovery path and explicit ownership. Reject missing dependencies and cycles in bootstrap recovery. Recover network/local host access, independent keys and backups before dependent encrypted VMs and identity services; derive actual order from graph, not fixed node names. Preserve a minimal offline signed recovery bundle (inventory references, runbooks, public trust roots, backup manifests, adapter versions, recovery contacts) separate from protected secrets. Test recovery with Core, DNS, primary identity and original admin unavailable. Do not silently fall back to insecure authentication.

## Handover
Inventory and assign successor; verify independent access and restore/renewal competence; verify remaining recovery coverage and rotation plan; execute authorized transition with audit; revoke departing principal and active sessions, rotate affected shared service credentials and update automation ownership without deleting organizational data. Reconcile and read back. Never automatically revoke the last recovery operator. If a legal/emergency offboarding requires immediate revocation, use separately approved emergency custody and recovery procedure; do not retain unauthorized access just to pass a health check.

## Graph attributes
owner authority, native access proof, export schema/version, recovery dependencies, restore proof, exit proof, escrow verification (not secret), independent operator coverage, certificate/credential expiry, last exercise, evidence reference and status. Unknown is not green. Proposed exercise interval 90 days; configurable by risk and policy. Missing proof blocks declaring a component production-ready, not routine local workload operations. No automated destructive unenrollment/wipe/decommission.

## Acceptance
Restore from independently accessible backups, export and re-import config to clean replacement, remove management agent without disabling normal local use, replace a module while preserving state, rotate renewals, hand over without former administrator, recover without Core. Model only checks supplied evidence and topological order; it cannot establish true operator independence or actual recovery. Human approval and real isolated lab drills required.
