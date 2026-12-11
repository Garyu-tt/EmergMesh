# R19 P0 gate D — native backup and isolated restore rehearsal

Status: **NOT RUN / NO-GO**. Operator procedure for a separately authorized disposable lab, not authorization to execute, not a production backup policy and not evidence of a completed restore. Complements [R19 gate D and G](master-architecture-r19.md), #368 and #376; does not replace the [session receipt](r19-p0-session-receipt.md).

## Preconditions and ownership

Storage owns dataset identity, consistency groups, backup manifests and restore evidence; native backup and workload adapters perform and observe actual operations; Security owns scoped grants and key access; Core coordinates the operation and records the observed result. The workspace's sole active writer remains fenced from any isolated restore. No simulator or application health flag substitutes for a native observation.

Before any operation, an authorized operator and independent reviewer must agree on the disposable source, separate destination, exact candidate SHA, dataset/consistency group, expected native backup backend/version, allowed actions and stop conditions, and a private evidence location. Agree a maximum recovery time, recovery point objective, capacity/temporary-space budget, abort authority and cleanup plan. Do not invent production defaults or use real tenant data. Use synthetic records, a disposable workspace and the maintained backend's documented consistency method (for example, supported VM backup plus a database-native export when required); no live database directory copy. No actual credentials, topology, endpoint names or key material in Git.

## Rehearsal sequence

| ID | Required native observation / acceptance condition | Status |
| --- | --- | --- |
| D1 | Read-only preflight: authorized source and destination identities, distinct failure boundary, sufficient destination capacity, approved consistency method, scoped backup and restore grants, and independent access to the key and manifest. Refuse if any is unknown. | NOT RUN |
| D2 | Commit synthetic marker A in the disposable workload, capture the application-consistent backup via the supported native adapter, and record the immutable backup ID, consistency-group membership, source revision/observed time and integrity verification from the backend. Record a later committed marker B, outside that recovery point. | NOT RUN |
| D3 | Recover the chosen backup and key using the independent authorized path rather than relying on the source workload, UI or online Core. Verify integrity and manifest identity before any restore. Missing key, wrong dataset or corrupt copy must stop before a destination is activated. | NOT RUN |
| D4 | Restore to the separately identified isolated destination without modifying the original or joining the production network. Verify the native destination identity, restored dataset membership and configuration, application startup and marker A present / marker B absent. Validate actual application-level consistency, not only checksum success. | NOT RUN |
| D5 | On separately disposable copies only, exercise each separately: missing key, invalid integrity result, wrong dataset identity, insufficient capacity and an interrupted restore. Reset to a known isolated state between cases; record each outcome independently. Confirm refusal, no reported PASS, no writable promotion, no effect on the original and an explicit partial-state/cleanup record. Never corrupt the only recoverable copy. | NOT RUN |
| D6 | Measure elapsed recovery from the agreed incident/recovery-start event to the first verified application read (including independent key/manifest retrieval, restore and application checks). Record both UTC timestamps and monotonic elapsed duration. Compare the age of the latest recovered committed source revision at the agreed incident time against the approved RPO, and the full elapsed duration against the approved RTO. Marker A/B alone shows ordering, not a time-based RPO. Unknown revision/time, missing observations or a missed objective blocks PASS. Recheck original workload health and sole writer; stop the isolated instance using its verified identity. Obtain independent reviewer verdict and retain private evidence before authorized cleanup. | NOT RUN |

## Failure and rollback

If a native call has uncertain outcome, stop and reconcile actual source and destination state; do not blindly repeat non-idempotent actions. Keep the original source, its independent access and all verified backup copies intact. Never promote a restored writer, change production routes or delete existing snapshots as part of this drill. An incomplete or unexpected destination remains isolated; cleanup requires explicit authorization and verified destination identity. Preserve diagnostics and escalate any source change, unexpected connectivity, uncertain fencing or failed integrity check. No cleanup by wildcard or assumed naming convention.

## Evidence handoff

Store the private record with exact candidate, environment, dataset, backup ID, restore destination, authorization and UTC interval, operator and distinct reviewer, native observations, integrity and application checks, recovery point and measured elapsed time, cleanup verdict and opaque evidence references. Record each D5 refusal case separately and retain the observed recovery point, agreed incident time, recovery start/end, measured data-loss interval and elapsed duration, approved limits and comparisons for D6. No numerical thresholds are assumed by this procedure. Each row is PASS, FAIL or NOT RUN; a required row that is FAIL or NOT RUN blocks gate D. Do not treat D as sufficient for G: the actual authorized Windows session must separately prove its own Recovery row, stable workspace and session identity. Offline CI and a synthetic SQLite recovery report are not live evidence.

Rollback of this documentation change: revert its single commit. There are no executable commands, configuration changes or real operations here.
