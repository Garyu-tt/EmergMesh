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
