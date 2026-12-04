# R05 in-process workspace gateway

This is the first offline API slice, not a network listener or a production identity provider. The host injects a verifier that derives authenticated principal, current tenant and explicit workspace/action grants from a trusted transport and current policy. Do not wire it to caller-supplied identity, cached grants or decoded-but-unverified claims. Expiry, revocation authority, externally managed identity and transport are not implemented by this slice. The test verifier uses synthetic principals only.

The v1 request envelope accepts exactly:
- {version: 1, kind: "workspace.get", workspaceId}
- {version: 1, kind: "workspace.freeze", workspaceId, requestId, expectedEpoch}

Reads expose only workspaceId, epoch and active. Cross-tenant, unassigned and missing targets return the same denial. Freezing changes desired state and increments the workspace epoch, committing state, operation and outbox atomically. It does not stop a VM, terminate a session or dispatch anything. Authorization is checked again against the locked store state and precedes replay. Scoped request IDs avoid tenant collisions. Global revision, owner and secret references stay internal. Stale/changed writes fail without creating an outbox event. A replay returns the prior accepted projection, not a fresh read.

No storage migration is required. Rollback means stopping use of the gateway, not undoing committed desired state; reconcile any such state with the trusted store operator. Before pilot: real identity and scope verification, end-to-end revoke/expiry acceptance, durable effect handling and audit, restore, and independent review.

The in-process host passes ordinary data records, not arbitrary code-bearing objects. Request keys must be exact enumerable own data properties, with no additional own fields. The trusted verifier returns plain principal and grant records with at most 256 explicit workspace grants; only supported command kinds and valid identifiers are admitted. An oversized, sparse or malformed grant list is denied as a whole. This is not an HTTP body limiter or network-facing parser.
