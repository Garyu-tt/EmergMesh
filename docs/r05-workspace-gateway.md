# R05 in-process workspace gateway

This is the first offline API slice, not a network listener or a production identity provider. The host injects a verifier that derives authenticated principal, current tenant and explicit workspace/action grants from a trusted transport and current policy. Do not wire it to caller-supplied identity, cached grants or decoded-but-unverified claims. Expiry, revocation authority, externally managed identity and transport are not implemented by this slice. The test verifier uses synthetic principals only.

The v1 request envelope accepts exactly:
- {version: 1, kind: "workspace.list"}
- {version: 1, kind: "workspace.get", workspaceId}
- {version: 1, kind: "workspace.freeze", workspaceId, requestId, expectedEpoch}
- {version: 1, kind: "workspace.thaw", workspaceId, requestId, expectedEpoch}

Reads expose only workspaceId, epoch and active. Cross-tenant, unassigned and missing targets return the same denial. Freezing changes desired state and increments the workspace epoch, committing state, operation and outbox atomically. It does not stop a VM, terminate a session or dispatch anything. Authorization is checked again against the locked store state and precedes replay. Scoped request IDs avoid tenant collisions. Global revision, owner and secret references stay internal. Stale/changed writes fail without creating an outbox event. A replay returns the prior accepted projection, not a fresh read.

Listing returns only the existing public projections for workspaces in the verified tenant with an explicit current workspace.get grant. It is sorted by workspace ID, deduplicated, and read-only. An authenticated caller without readable assignments gets an empty list; no tenant selector, pagination or global count is exposed. All commands deny more than 256 total grants rather than truncating. Valid get/freeze requests and replay behavior remain unchanged.

Thaw is the converse desired-state change: it requires its own workspace.thaw grant, an inactive workspace and the current epoch, records an operation and outbox entry, then projects active=true with the next epoch. A freeze grant alone never permits thaw. Stale or already-active requests conflict without new writes; exact retries require current permission. This is control-plane intent only, not VM start or session restoration.

No storage migration is required. Rollback means stopping use of the gateway, not undoing committed desired state; reconcile any such state with the trusted store operator. Before pilot: real identity and scope verification, end-to-end revoke/expiry acceptance, durable effect handling and audit, restore, and independent review.

All request envelopes must have exactly the supported enumerable own data fields. The trusted verifier must return plain principal and grant records with a dense array of at most 256 explicit workspace.get, workspace.freeze or workspace.thaw grants. Invalid identifiers, unknown grant kinds, sparse arrays, accessor-backed required fields and proxies at these record boundaries are refused before storage access. A malformed grant invalidates the entire principal, rather than being silently ignored. This is an in-process validation boundary, not a sandbox for the trusted verifier or an HTTP body limiter.

The synthetic suite also overlaps requests through two in-process gateway instances sharing a store. At one workspace epoch, different authorized requests produce one durable winner; concurrent submissions of the same request replay instead of duplicating the journal or outbox. This does not replace the separate cross-process storage tests or prove multi-host fencing.

The overlapping-request suite also checks that independent workspaces at the same local epoch can all progress, including equal request IDs in separate tenants. After restart, each historical command replays without another durable event, and list/read projections remain tenant-scoped. This is not a guarantee of concurrent multi-host availability.

A delayed verified request also must not freeze a workspace at an obsolete epoch after another actor freezes and thaws it back to active. The synthetic two-gateway test controls verifier completion, checks refusal before and after reopen, permits an explicitly refreshed request at the current epoch, and verifies that replay cannot add another journal/outbox row. This is epoch protection, not a guarantee of credential revocation propagation or multi-host fencing.

Closing a gateway ends its request lifecycle: subsequent calls return unavailable without invoking the verifier, and in-flight verification that settles after close cannot proceed to storage. Close is idempotent after successful connection closure. Reopen with a new gateway to resume. No schema or credential-policy change is involved.

A successful close also settles every pending gateway verification request as unavailable without waiting for the identity provider. This does not cancel external verifier work; late resolution or rejection cannot publish a command or change the closed request outcome. The gateway tracks only active verification waiters and removes each on settlement. No provider cancellation or timeout contract is implied.
