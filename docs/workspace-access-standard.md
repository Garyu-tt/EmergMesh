# Unified workspace and access standard

Status: offline policy model; no live integration.
Human and agent workspaces share one lifecycle, resource scheduler, immutable image plus writable state, recovery manifests, ownership epochs, local control and audit. OS and application profile are configurable. Agent inference may run in a separate GPU service; a desktop VM need not contain the model weights. Agent identity, model service identity, and device identity are separate. No human credential sharing.

## Workspace contract
Stable workspace ID, tenant, owner principal ID and type, OS, signed base digest, application profile, minimum/maximum CPU/RAM/disk/GPU, recovery policy, current placement/epoch, network policy, data scope, status. Human and agent images use identical provisioning and acceptance pipelines; Windows/Linux families can differ. Independent agent workspaces and isolated memory; no implicit permission to other agents' workspaces. Workload placement is capability-based, no fixed number of nodes.

## Access broker
One endpoint registry for enrolled VM and corporate/personal laptops. Discover logical target through tenant-scoped graph; verify current route, endpoint identity and placement epoch. Human clients and AI MCP adapters invoke the same policy-enforced control plane. Expose read-only discovery, task-scoped session request, diagnostics, approved remediation, screen/input when allowed, session termination and status. Avoid raw privileged shell or universal credentials by default. Prefer typed, parameter-validated tools; use GUI only when necessary. Do not treat screen/file/web content as trusted agent instructions. Do not export secrets, collect unrelated files or capture screens continuously.

Authorization requires independent authenticated principal, tenant/assignment, explicit delegated task/target/action/expiry, current endpoint identity and policy. Short-lived grants are bound to actor and task; revoke immediately and enforce per operation. Simulator uses injected evidence booleans and 15-minute maximum grant duration as proposed defaults, not actual authentication. Corporate unattended diagnostics and allowlisted repairs may be preapproved by policy; interactive screen/control requires explicit policy/approval and notice, with input arbitration. Personal devices require explicit revocable per-session user consent and separate elevation consent where applicable. No conversion of personal enrollment to corporate remotely. Human can stop agent session. No agent self-grant, blanket access, permission inheritance from graph reachability, or cross-tenant access by default.

## Operator experience
Select employee or device by friendly name, choose task, agent and permitted actions; broker resolves endpoint automatically. Show session owner, scope, status and expiry; stop button and human escalation. Employee can request help without knowing server location. Agents receive minimal task context and evidence, not full employee data. For risky changes require approval, backup where appropriate, readback and rollback plan. One input controller at a time; user priority and emergency disconnect. Device offline or stale policy: report unavailable; no unauthorized fallback.

## Local emergency stop (issue #1534)
The offline access model exposes `localEmergencyStop`: trusted endpoint-local
owner evidence (target, tenant and current endpoint epoch) closes every active
session for that endpoint, records an audit event and rotates the endpoint's
local consent generation. This is deliberately conservative: after a stop, even
a new diagnostic session needs fresh local consent. Other endpoints are not
changed. Remote grant approval alone cannot reconnect; new local evidence must
bind the current generation, owner, tenant, target, epoch, subject, task,
session, action and expiry. Renewed consent must be explicitly active on every
authorization; withdrawn or missing active evidence denies subsequent actions.
Existing personal consent, policy and grant checks
still apply. Generation exhaustion fails closed. The local stop does not wait
for online state or broker acknowledgement in the model.

This is a simulator contract, **not** an implemented endpoint kill switch.
A real Companion/OS adapter must gate input injection, capture and frame
transmission at their local effect boundaries, invalidate queued work and
close the transport even if the primary UI or broker fails. Local consent
must come from the trusted endpoint, never from a remote request or Boolean
claim. Physical button/hotkey, independent process path, audit persistence,
network outage and frozen-UI tests, and measured <=100 ms inhibition are
required before #1534 can be accepted. No physical latency is claimed.

## Implementation gates
Authenticated enrollment, signed transport, identity federation, enforceable consent and input arbitration, policy isolation, revocation on active connections, endpoint adapter acceptance, redaction/audit retention, threat model and prompt-injection tests. MeshCentral/Enginseer and Moonlight-compatible routes remain candidates, not proven integrations. Actual connection and repair are not implemented by the model. Do not deploy.
