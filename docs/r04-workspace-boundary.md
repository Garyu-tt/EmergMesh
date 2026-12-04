# R04 offline workspace boundary v1

This is an in-process lab contract over the existing SQLite state/journal/outbox. It has no network listener, identity provider, live action, secret or adapter. The host injects a trusted synchronous identity verifier and retains lifecycle ownership. Only dispatch is suitable as the boundary. Never infer claims from request fields; the synthetic tests use host-only context handles.

Accepted JSON requests are bounded to 1024 UTF-8 bytes and exact fields:

- Read: {"version":1,"action":"read","workspace":"desk-a"}
- Freeze the logical lab workspace: {"version":1,"action":"freeze","workspace":"desk-a","operation":"op-1","expectedVersion":0}

Each operation needs its own capability and an explicit workspace grant, plus matching persisted tenant ownership. The store repeats authorization in its write transaction before reading a replay. Read and freeze expose only workspace ID, active state and the workspace-local version; never return the raw snapshot, global revision, internal fields or outbox. Unknown and foreign workspaces are indistinguishable from denial. A retry with identical arguments and operation label is idempotent within the verified tenant and actor. A changed payload with a reused label is rejected. A race on the store revision returns retry; a stale workspace version or inactive workspace returns precondition. Freeze changes no real machine state.

The explicit fixture schema here adds a workspace-local version to synthetic input; no real tenant data or existing database is migrated by this change. To roll back, remove this entry point and retain the versioned lab database for inspection or restore a separately verified pre-change backup if switching versions. No downgrade or production sign-off is implied. Run node --test core/workspace-boundary.test.mjs alongside the existing core and offline simulator checks.
