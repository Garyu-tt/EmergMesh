# Integrated workspace control — R03

Status: executable offline integration prototype. Not a real control plane.

## Authority
Lifecycle owns admission/activation and generation; membership owns placement/epoch and reserved resources; access owns task grants and sessions; power owns operation requests; telephony owns desired profile revision and observations. Graph projection is read-only and tenant-scoped. It contains references, not credentials. The integration facade must be the only public command path; calling component functions directly is not safe.

## Cross-module invariants
- Provisioned workload must match active lifecycle tenant and verified placement before publishing access.
- Agent must have active lifecycle identity in the relevant tenant.
- Cold relocation requires exact-base verified checkpoint, destination cache binding, source fence, destination grant, current epoch and available placement. Block pending conflicting changes; invalidate old access, queued requests and SIP observations on epoch change. Destination remains unknown/offline until boot readback. Do not equate copied state with an active session.
- SIP account assignment must match workspace owner and tenant. Accept health only from current placement and revision; old source cannot mark destination healthy.
- Offboarding closes local admission immediately, revokes grants targeting the workspace and grants issued to the departing principal in the same tenant, invalidates sessions, freezes SIP delivery and marks pending changes reconciliation-required. Native revocation and stop still require authoritative verification before retirement. No data deleted by this model.
- Graph edges and IDs are not permission grants. Tenant projection assumes caller already authenticated and authorized for that tenant; a production API must enforce it independently.

## Next implementation gates
Single durable transactional store/outbox, atomic generation and ownership updates, independent policy and capability dispatch, trusted identity and evidence, exactly-once effect semantics via idempotency/reconciliation, durable operation state and per-target locks. Current functions are mutable in-memory models, not distributed transactions. Prevent boot confirmation replay and verify manifest generation/base against authoritative profile and checkpoint catalog. Formalize tenant-specific ownership and shared-principal lifecycle. Add isolated fault injection for crash between updates, concurrent migration/offboarding, stale events, lost adapters, and rejoining old source. No deployment until explicit approval.

## Acceptance
Run node sim/test.mjs. Integration fixture joins two synthetic nodes, provisions humans/agent, assigns telephony, issues scoped support session, restores missing state to second node, invalidates stale access/status, verifies new boot, checks self-service and offboarding isolation. No real device changes or cryptographic proof.
