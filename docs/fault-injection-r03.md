# Fault injection and transactional control R03

Status: offline simulation. No durable database, live fencing or external effects.

## Atomic control record
A command carries unique operation ID, authenticated actor, tenant, capability, canonical parameters and expected state revision. Production must authenticate and authorize before exposing prior outcomes; do not persist secrets in fingerprints or public journal. Prepare from authoritative state, compute a side-effect-free transition, validate invariants and commit state, operation result and outbox atomically using a durable transaction with compare-and-swap revision. Reject stale plans, ID reuse with different scope/payload, or conflicting concurrent operations. In-memory simulator uses copy and one synchronous assignment; restart tests serialize and rehydrate a synthetic snapshot, not fsync or database crash guarantees.

## External effects
Never execute hypervisor, SIP, identity or network writes inside the pure state transition. Publish an authorized intent, acquire target/epoch-bound lease, recheck authorization, then execute typed idempotent adapter operation. Persist dispatch attempt and operation ID; authoritative readback determines success. Lost response is unknown, not failed. Reconcile before retry. Transactional outbox is at-least-once delivery; consumer inbox deduplication and durable atomic effect recording required. Model consumer only records event identity, not an external effect. Revocation and offboarding must block new dispatch; in-flight effects require reconciliation, not assumed cancellation. Keep independent local access when global control unavailable, within established ownership bounds.

## Fault matrix
- Crash before commit: no state/outbox changes.
- Crash after commit before response: recover result by matching operation ID and fingerprint.
- Concurrent relocate/offboard: one revision wins, stale plan rejected; replan checks lifecycle.
- Return of old node: stale epoch and absent fence block restore/boot; real fencing and persistent boot guard are required.
- Destination before verified boot: no healthy SIP observation or power request based on unknown status. Boot confirmation replay emits no duplicate event.
- Outbox delivery repeated: deduplicate; wrong acknowledgement revision denied.
- Transition throws: no partial state committed.

## Remaining production gates
Durable transactional database, crash consistency, transactional outbox/inbox, bounded journal retention, authenticated evidence and replay protection, independent authorization, scoped per-tenant data access, immutable prepared plans, signed checkpoints and real fencing/boot guard, distributed coordination, actual failover and external adapter integration. Current global revision is deliberately conservative; production may use scoped revision/locks without weakening invariants. Test lost networks, storage loss and multi-process races in an isolated lab. No production deployment.
