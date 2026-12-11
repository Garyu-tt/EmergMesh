# P0 remote workspace lifecycle — disposable lab acceptance

Status: proposed, **NOT RUN**. Refs #367, #370, #377. Complements [P0 scope](p0-scope-evidence.md), [scoped identity](p0-scoped-identity-drill.md) and [workspace gateway](r05-workspace-gateway.md). No live action or deployment authority.

## Preconditions

Owner approves one isolated synthetic workspace, supported native hypervisor, remote desktop service and client versions, test identities, network boundary, resource/time limits, and independent recovery operator. Require the scoped identity and native recovery prerequisites to pass first. Use synthetic data only; record approved freeze/thaw semantics (including whether sessions disconnect or suspend), supported client platform, timeout and recovery bounds before testing. No product or protocol selection is implied.

Core records desired intent and durable receipts; the native adapter owns observed VM/session outcomes. Gateway authorization and an active projection alone do not establish a working session. Never infer an external effect from an outbox entry.

## Observable acceptance

| ID | Approved operation | Required native observation |
| --- | --- | --- |
| W1 | Provision one disposable workspace via the supported path; verify owner and image reference. | Exactly one native workspace is present with approved resource limits, scoped ownership and recorded image/version. |
| W2 | Connect from the approved client as its authorized identity, then attempt the same connection as a second unassigned synthetic identity. | Authorized desktop renders and responds to harmless input; second identity cannot obtain a session or private metadata. |
| W3 | Submit an authorized freeze against the current epoch, then try reconnecting. | Native state and session behavior match the predeclared freeze contract within the bound; no unauthorized reconnect or unrelated workspace effects. |
| W4 | Submit authorized thaw with the new epoch; reconnect and check a harmless synthetic marker. | Actual session and marker recover according to the approved persistence contract. A stale freeze or thaw and a duplicate request cannot produce a second native effect. |
| W5 | Disconnect normally and reconnect; then simulate a bounded loss of the disposable client connection only. | Native observations distinguish disconnected, terminated and active sessions; reconnect follows the approved policy without duplicate allocation or cross-tenant access. |
| W6 | Revoke the temporary session grant and observe fresh and existing sessions using the declared revocation bound. | Native session enforcement matches the scoped identity contract; no cached privilege expansion or unapproved fallback. |
| W7 | Restore or remove the disposable workspace using the independent native operator; verify baseline. | Native inventory, grants and resources return to the approved baseline; any uncertain pending effect remains in reconciliation rather than replaying blindly. |

Start from a verified baseline and stop on wrong target, unexpected access, out-of-scope native mutation, loss of recovery access or unverified restoration. No live user data, credentials, endpoints or private topology in Git. If a prerequisite or observable effect is unsupported, record NOT RUN; if it contradicts the declared contract, record FAIL. Restore and verify even after failure.

## Evidence and decision

For each row record exact candidate SHA, approved environment reference, native and adapter versions, client platform, UTC interval, expected and observed state, redacted native audit and operation/receipt references, independent witness and restoration result. Preserve the distinction between desired state, actual session state and uncertain effect. All required rows and restoration must pass for this prerequisite; otherwise the dependent pilot remains NO-GO. Microphone, SIP, storage recovery and overall pilot approval remain separate gates.

Repository rollback: revert this document. Lab rollback: only the separately approved native restoration procedure.
