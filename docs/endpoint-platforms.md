# Endpoint standard: macOS, Windows and Linux

Status: design, not deployed. Local endpoint OS is independent of remote workspace OS.

## macOS client
Reuse Moonlight Qt for video/input and NetBird for network. Vox uses Core Audio for capture/playback and an independent authenticated audio channel; microphone support must be tested with actual macOS builds. Provide signed/notarized packages for Intel and Apple Silicon (or universal binary), native installation/update, and guided microphone permissions. Map Command/Option/Control, clipboard, keyboard layouts, Retina resolution, reconnect and audio-device hotplug. No local Windows VM is required. Self-service power targets the assigned remote workspace, not the Mac.

## Device management and support
Enginseer uses native platform adapters, common inventory and capability contracts. MeshCentral macOS agent is a candidate; test screen capture, input, reconnect, sleep and OS-version compatibility. Corporate Macs may optionally enroll in Apple MDM; evaluate NanoMDM/NanoHUB and Munki for approved software. MDM is not required for thin-client access. Apple's privacy controls remain authoritative; do not bypass TCC, SIP, Gatekeeper or FileVault. Screen recording and accessibility require applicable OS permissions and approval; no assumption that MDM can silently grant every permission. Corporate policy may preapprove scoped diagnostics; personal devices require explicit revocable session consent and separate elevation consent. No MDM enrollment of personal devices by default. FileVault recovery key escrow only for authorized corporate devices, protected outside graph. Windows LAPS is not a macOS password management solution.

## Unified graph
Endpoint ID, OS/version/architecture, ownership, tenant, enrollment, permissions, availability, supported capabilities, workspace assignment and health. Never infer platform capabilities merely from OS name. Missing permissions show a user-friendly guided remediation; no automatic privilege escalation. Device sleep, offline, FileVault preboot and missing enrollment may prevent support; report actual status.

## Acceptance
Physical Intel and ARM Mac smoke tests if available; Windows workspace login; keyboard/clipboard; video/audio, Telegram microphone, headset switching, sleep/reconnect; independent power operations; signed updates; personal consent and revocation; scoped diagnostics and remote input; corporate MDM and FileVault only if selected. Keep independent audio path. No RDP audio dependency.

## References
https://moonlight-stream.org/
https://docs.netbird.io/get-started/install/macos
https://docs.meshcentral.com/meshcentral/agents/
https://support.apple.com/en-asia/guide/deployment/dep38df53c2a/1/web/1.0
https://github.com/munki/munki
https://micromdm.io/

## Mandatory successor-safe ownership and exit contract
MDM is optional, not a dependency of workspace access. Default corporate Mac profile uses reversible, documented native agent enrollment; no non-removable MDM profile or persistent Automated Device Enrollment policy by default. Existing organization enrollment must be inventoried and left unchanged until authorized transition. For corporate Apple devices including iPhone/iPad, any optional MDM deployment requires an explicit owner decision, documented removal and migration path, and verified recovery by a second authorized operator.

- Organization owns domains, Apple Business tenant, service accounts, signing identities, MDM server, APNs renewal account, licenses and recovery material. Never bind device ownership or renewal to a departing administrator's personal email, Apple Account, phone or MFA.
- At least two independently authenticated organization-controlled administrators with least privilege; independent audited emergency recovery access. Protect secrets and recovery keys outside Git and graph, using approved escrow and independent backup. Document renewal ownership, expiry and recovery procedures.
- Do not enable user-linked Activation Lock on managed corporate assets by default. Organization-linked lock, if explicitly approved, requires independently tested authorized recovery; never assume that wiping removes Activation Lock or ADE.
- Prefer removable management enrollment. Verify agent uninstall and MDM migration/unenrollment on a test device; check local administrator access, FileVault recovery, profile removal, enrollment assignment, activation status and app/data impact. Reassign or unassign management where appropriate; permanently release from Apple Business only on authorized disposal/transfer and after clearing applicable locks. Never bulk wipe or release as a troubleshooting shortcut.
- Administrator handover: successor receives inventory, ownership records, runbooks, service-account responsibilities and scoped access; demonstrates renewal, recovery, migration and restoration before outgoing credentials are revoked. No dependency on personal devices or unavailable individuals. Decommissioning must preserve authorized local use where possible.
- Graph health records ownership authority, management profile removability, recovery verification, renewal deadline, successor coverage and exit-test status, not secret values. Reject new restrictive enrollment if ownership, recovery or exit gates are unmet. Existing unmanaged/BYOD devices remain usable as thin clients under access policy.
- Unknown legacy MDM or Activation Lock: identify organization and enrollment status through supported read-only mechanisms; use verified organization administrators or Apple support with proof of ownership. No bypass or reset without approved data protection and recovery plan.
- Acceptance: simulate original admin unavailable, MDM service unavailable, certificate expiry, lost endpoint, migration, authorized unenrollment and full platform shutdown. Prove an independent successor can administer or remove management through supported paths. Actual migration and recovery are untested; no production changes authorized.

Apple references:
https://support.apple.com/guide/deployment/activation-lock-depf4ab94ef1/web
https://support.apple.com/guide/deployment/intro-to-device-management-depc0aadd3fe/web
https://support.apple.com/en-ca/guide/business/axm3a49a769d/web
