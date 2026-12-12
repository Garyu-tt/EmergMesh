# Vox Telephony — centralized MicroSIP management

Design and offline simulation only; no provider or employee device changes.

## Scope
A SIP account is an independently managed tenant-scoped object assigned to an authorized principal and workspace. Multiple accounts and providers are supported, without hard-coded counts. MicroSIP remains the Windows softphone. Prefer a version-pinned native adapter for existing MicroSIP installations; test actual configuration paths, account serialization, password storage, reload behavior and multi-account behavior. A supported custom provisioning build or a maintained adapter may be needed. Do not assume standard MicroSIP offers the commercial REST provisioning feature.

## Graph
Provider, SIP account, assignment, workspace, credential reference, profile revision, registration observation, media health, device/audio route, change request and incident. Provider templates describe permitted domain/server, port, transport, outbound proxy, codecs, TLS/SRTP requirements, registration policy and numbering rules. Secrets reside in protected organization-owned escrow, not graph, exports, ordinary logs, source control or model context. Authorized target agent retrieves only assigned secrets using scoped short-lived identity. Do not invent or recover provider passwords from unauthorized sources.

## Deployment modes
Direct: existing provider accounts stay in use, MicroSIP configured per workspace. Optional PBX: Asterisk PJSIP endpoints/AORs and external trunks or registrations, tenant-isolated dial plans, restricted routing and spending limits. PBX is optional and must not be a new mandatory global failure domain. Provider API integration only where documented and authorized; manual enrollment supported. Confirm license, provider terms, simultaneous registration and failover semantics. No automatic provider purchase, identity spoofing, call generation or caller-ID substitution. Preserve emergency-calling and legal obligations where applicable.

## Lifecycle
Admin or delegated operator creates/imports authorized account, assigns it, previews configuration, validates credentials via supported flow, then delivers revision through Enginseer. Desired and observed state separate. Apply only to verified workspace and ownership epoch; prevent simultaneous source/destination registration where provider requires exclusivity. Preserve existing settings and rollback; avoid modifications during active or unknown calls; verify readback. On workspace rebuild restore approved profile without asking employee to re-enter secrets. Revocation blocks new delivery and requires verification at provider/client and existing session reconciliation. Do not delete business records or reassign a number without approval.

## Health and Autopilot
Separate registration status, provider reachability, authentication result, microphone, RTP/media and call state. Registration alone does not establish audio health. Freshness mandatory; offline/stale = unknown. Aggregate failures by provider, route, host and audio subsystem. SIP OPTIONS/qualify can check reachability on compatible PBX; avoid duplicate REGISTER probes, account lockouts and unattended external test calls. Use approved test endpoints and synthetic audio only. Redact logs, no call recording or transcription by default. Diagnose local audio route, transport, DNS, TLS, NAT, codec, RTP and provider status. Use bounded retries, no password guessing, no automatic downgrade of media security. SIP configuration changes must be idempotent and serialized; verified rollback and outcome required.

## UX
One page: user, workspace, account alias, provider, registration, audio readiness, last check, incident and safe action. Never display passwords in normal tables. Add account, assign/reassign, test configuration, suspend and rotate through authorized workflows. Employee sees simple phone readiness and Help. Admin sees grouped provider failures, not repeated alerts per user.

## Acceptance
Actual MicroSIP configuration compatibility, protected credential handling, multiple account semantics, valid/invalid credentials, no duplicate registration, TLS/SRTP compatibility, incoming/outgoing calls using approved test numbers, microphone/headset change, one-way audio, migration, reboot, active-call protection, stale telemetry, provider outage, revocation, tenant isolation. Native adapter, real registration and media tests remain pending.

References: https://www.microsip.org/help ; https://www.microsip.org/custom/order ; https://docs.asterisk.org/Configuration/Channel-Drivers/SIP/Configuring-res_pjsip/PJSIP-Configuration-Sections-and-Relationships/ ; https://docs.asterisk.org/Configuration/Channel-Drivers/SIP/Configuring-res_pjsip/Configuring-Outbound-Registrations/
