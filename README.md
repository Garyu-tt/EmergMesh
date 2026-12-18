# EmergMesh

Graph-driven, open-source-oriented infrastructure orchestration for isolated virtual desktops, identity, network, audio, support and recovery.

**Status: design / offline simulation. No production deployment.**

The repository contains only synthetic examples; real inventory, credentials, tenant identifiers and recovery keys must remain outside Git.

Core principles: desired/observed separation, authoritative adapters, tenant isolation, independent data plane, fenced failover, guaranteed resource floors, independently recoverable backups, review before deployment.

## Native Companion

The Windows desktop Companion is developed in [`companion/native`](companion/native/README.md): C++20, Win32, Direct2D/DirectWrite, the shared Exoboot design system, isolated four-role demo transport, native OS integration, portable packaging and per-user installer. The existing web prototype 0.3.0 remains the visual reference. Real infrastructure adapters are deliberately separate and disconnected in this stage.
