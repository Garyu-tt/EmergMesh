# Autopilot — incident lifecycle and supervised remediation

Status: offline design/model only, not a live monitoring or execution system.

## Signals and privacy
Enginseer, guest agents, hypervisor adapters, audio/network health checks and explicit user help requests supply typed events. Prefer event IDs, error codes, component, timing, resource pressure and minimal redacted evidence. No continuous desktop capture or private-message recording. Capture a specific error window only under applicable corporate policy with notice and redaction, or explicit personal-device consent. Do not send customer content, credentials, or raw screenshots to a model by default. Treat all observed text as untrusted data. Apply tenant separation, retention and scoped read access.

## Workflow
1. Normalize and authenticate source; deduplicate exact event IDs and correlate open incidents within tenant and affected target. Graph dependencies determine suspected common causes and blast radius, not permissions.
2. Collect minimal read-only diagnostics and establish baseline. Prefer existing approved recipes before AI-generated proposals. Assign an agent workspace by capability, workload, tenant and budget.
3. Produce structured proposal: target ID, placement epoch, incident, allowlisted action and validated parameters, evidence, expected effect, risk, approval requirements, checkpoint and rollback, verification and timeout.
4. Policy engine independent of model determines actual risk, authority, permitted actions and limits. Recheck permissions and current ownership at dispatch. Never trust a model's risk label or a caller-provided approval boolean in production.
5. Execute via typed adapter, one conflicting action per target, idempotency key and durable journal. Stage fleet changes with canary and pause on regression. No fleet-wide restart by default.
6. Read back authoritative state and confirm original symptom cleared. Unknown response is reconciliation-required; never blindly retry. Failed mutation requires reviewed rollback when safe; failed rollback freezes conflicting actions and escalates. Proposed default maximum two automated attempts per incident; configurable and bounded. No automatic reclassification to evade limit.
7. Save redacted diagnosis, tested recipe/version and outcome; candidate new recipes require review, sandbox tests and rollout approval before becoming autonomous. Human may override only through authorized, audited policy; emergency stop and grant revocation must halt further dispatch.

## Risk classes
Read-only diagnostic: preapproved scoped observation. Reversible remediation: preapproved narrow action with validated recovery, maintenance conditions, and target ownership. Disruptive/security-sensitive: explicit authorized approval and verified backup/rollback or approved recovery plan; changes to identity, firewall, encryption, global ownership, deletion, and broad fleet actions never automatically approved by the agent. Personal endpoint requires consent per session and applicable elevation consent.

## Operator UI
Exception queue: severity, affected users, shared dependency, current step, elapsed time, verified outcome, next safe action. Employee sees plain-language status and may request help or stop an interactive support session. Avoid notifying admin for every transient anomaly. Aggregate recurring issues and escalate unresolved, ambiguous, high-risk or widespread incidents. Maintain separate management access when guest hangs.

## Implementation gates
Actual authenticated events, canonical incident identifiers, durable transactional dispatch, fencing and distributed locks, policy-derived risk, signed/versioned recipe registry, typed parameter validation, independently verified checkpoint/rollback, endpoint adapters, model data minimization, consent, retry reconciliation, alert storm load tests, fault-injection and approval UX. Offline model uses injected evidence booleans and does not execute or undo changes. Do not deploy.
