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
