# R03 — architecture and offline model

## Boundaries
Design only. No live adapters, no production changes. Example capacity and tenant count are synthetic test inputs, not inventory or a sizing recommendation.

## Modules
- Noosphere: typed directed multigraph and federated index; native services remain authorities. Desired configuration, observed evidence with freshness, and append-only action journal are separate.
- Sigil: Authentik and Samba AD candidates; Windows sign-in, LAPS encryption and SYSVOL replication are validation gates.
- Fabric: NetBird overlay, RouterOS/WireGuard office routing, verified LAN discovery; no automatic bypass of unrelated VPN policies.
- Compute: independent Proxmox sites, Windows 11 Pro golden image, unique identity/vTPM/keys after cloning. Remote streaming via Moonlight-compatible client and host; no RDP audio dependency.
- Resource: per-workspace RAM floors and ceilings, CPU/IO/network controls, feedback from guest pressure and interactive quality. No guaranteed capacity credit for KSM. Model uses aggregate reserve; production must prove placement feasibility with topology, storage, CPU, GPU and network constraints.
- Vox: persistent virtual endpoints, independent audio, explicit translation routing. No silent raw speech fallback.
- Enginseer: separate corporate and personal support modes; personal requires explicit per-session consent and separate elevation consent. MeshCentral/OPSI candidates.
- Reliquary: independent backups, encrypted recovery sets, protected keys, verified restores, retention policy; backups are not live replicas.
- Management: Node-RED, dashboard, graph UI, MCP with scoped capabilities; data plane must not depend on UI or agents.

## Graph contracts
Stable IDs, type, scope/tenant, owner, authority, desired/observed revisions, observed time, freshness, evidence. Edges typed with validity and authority; dependency, permission, placement, routing and monitoring are distinct. No access inference from arbitrary paths. In this fixture, recorded_running_on is last known state, not proof of liveness during partition.

## Change transaction
Read authoritative state -> plan -> verify policy/lease/fence/target capacity -> idempotent execution -> readback -> journal. On uncertain outcome, stop and reconcile. The simulator's boolean fencing proof is ONLY an injected test input, not a fencing mechanism or security credential. Actual fencing and ownership must be implemented atomically in a trusted control plane.

## Recovery
Do not start a second copy after losing contact with a host. Require independent evidence of source fencing, quorum, verified replica and keys, sufficient capacity. N-1 test is a homogeneous toy scenario, not a proof of production HA. Two-site loss is not covered.

## Run
Node.js 20+ (no npm dependencies): `node sim/test.mjs`. Inspect `examples/topology.json`. No external calls.

## Pilot gates
Inventory and licensing, WAN capacity and measured RPO/RTO, signed audio drivers, guest login and domain tests, network and identity failure tests, durable atomic lease/fencing, real workload QoE baseline, restore tests, and explicit operator approval. Do not deploy from this branch.


## Elastic federation — supersedes fixed-topology assumptions
Node, tenant, site and workload counts are configuration, not constants. First node starts standalone with no HA promise. Proposed CLI (not implemented): emergmesh init / join / drain. Enrollment uses expiring single-use credentials, mesh trust anchor and node-local key generation; authenticated capability discovery and readiness checks precede scheduling. Approved roles and observed capabilities are distinct. New capacity automatically becomes eligible; no automatic voter promotion. Drain before removal; preserve last verified data copy and revoke identity. Reconcile capacity, locality and policy; avoid needless moves of healthy sessions. No mandatory stretched Proxmox cluster: standalone Proxmox instances are default; local clusters are optional failure domains.

## Partition autonomy
Local Core retains durable local policy, identity, journal and hypervisor access independently of global control. Pinned workspaces can restart locally during partition when exclusive ownership, local storage and local boot guard are valid, and no transfer is pending. Movable/HA workspaces require a current exclusive grant; failover requires independently verified source fencing, including preventing later stale boot. Do not equate loss of heartbeat with fencing. Global policy changes, enrollment, ownership reassignment and shared writes require authoritative coordination. Use actual consensus and safe voter reconfiguration; no universal quorum override. Local break-glass authorization, policy validity, recovery and replay of local journal are implementation gates. Single node is viable, but not redundant.

## Layered workspaces
Immutable signed Windows 11 Pro base is identified by content digest and cached on eligible nodes. A workspace-specific writable block overlay captures system, application and user changes. Separate logical identity bundle preserves VM UUID, EFI/vTPM state, encryption/key references and network identity; do not clone identity between users. Optional user-data disk and versioned application layers may improve portability, but copying Users and Program Files alone is not sufficient. ProgramData, registry, services, drivers, ACLs and application dependencies matter. Base upgrades require compatible overlay or explicit tested rebase, never arbitrary backing-file replacement.

Recovery manifest pins exact base digest, workspace/tenant, checkpoint generation, ownership epoch, verified object hashes, disk topology, machine state and key references. Publish checkpoint atomically after consistency and integrity validation; keep previous good checkpoint. Transfer only missing objects if destination has verified cache. Snapshot dirty extents and incremental backup are implementation candidates; never copy a changing qcow2 directly. Guest VSS/quiescing and restore integrity must be tested. RAM/session migration is separate; cold recovery reboots Windows and does not preserve unsaved in-memory work. RPO depends on replication, RTO on missing bytes, verification and boot. Independent backups are still required.

Suggested backend: qcow2 backing image on supported file storage for first prototype; adapters for other storage types use native clone/snapshot/delta mechanisms, not assumed format compatibility. Cross-tenant deduplication and cache access require threat-model review; encryption may limit deduplication. No actual storage adapter, enrollment transport, consensus, fencing, signing or production deployment in this simulator.

## Acceptance
Run node sim/test.mjs. Membership, local autonomy and layer restore models use injected evidence, not actual security proofs. The original N-1 scenario remains a homogeneous fixture. New tests cover arbitrary node count, enrollment/drain, partition-local operation and exact-base incremental restore.
