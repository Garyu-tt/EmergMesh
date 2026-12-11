# P0 VPN modes and route recovery — isolated lab acceptance

Status: proposed, **NOT RUN**. Refs #366, #365, #369, #377. Follows [engineering standard](engineering-standard.md) and [exit and recovery](exit-recovery-standard.md). Complements #866 (identity/network boundary) and #868 (workspace/media); neither generic network authorization nor a successful stream establishes tunnel leak protection.

## Preconditions and ownership

Owner must approve a disposable client, two approved test gateways in independent lab failure domains, one assigned synthetic desktop, one disallowed test resource and controlled IPv4/IPv6/DNS destinations. No production networks, credentials, inventory, or public egress probes. Confirm independent native recovery and a known-good exported client policy before any fault injection. Pin candidate, client, privileged network service, native gateway versions, policy revision and approved time bounds for detection, retry, revocation and restoration. Unsupported IPv6 handling must explicitly block IPv6 when protection is required; do not silently declare it absent.

Fabric owns desired routing policy and adapters observe native route, DNS and firewall state; Security owns scoped grants, Atlas resolves the stable desktop identity, the client is a projection. Reuse the selected maintained tunnel implementation; no new VPN protocol, identity store or direct hypervisor credential. Before change, record native routes, firewall policy, resolver configuration and authorized endpoint identities privately.

## Acceptance matrix

| ID | Approved isolated action | Required independent observation |
| --- | --- | --- |
| V1 | Activate split mode with test traffic to assigned desktop, disallowed resource, controlled Internet destination and scoped DNS. | Only approved destination routes and scoped DNS use tunnel; ordinary Internet follows original policy; disallowed desktop remains denied. |
| V2 | Activate full mode; exercise controlled IPv4, IPv6 and DNS endpoints. | All protected traffic uses approved exit; unprotected native path receives none, including resolver traffic. Explicit IPv6 block is acceptable only if approved and observed. |
| V3 | Disconnect the active gateway in full mode with no eligible alternate; repeat probes during outage. | No direct fallback or DNS leak, client shows degraded/disconnected, retries bounded. Independent recovery remains available. |
| V4 | Restore an eligible alternate, then the primary; repeat protected probes across transition. | Only authorized gateway selected; no transient direct fallback; route/DNS/firewall transition is consistent, with approved hysteresis. |
| V5 | Keep tunnel healthy but isolate assigned desktop, then simulate local link loss and recovery. | Distinct bounded health outcomes; no automatic VM reboot or lifecycle mutation; recover connectivity without changing desktop identity. |
| V6 | Switch split/full policy or reject an unauthorized profile; interrupt the update using an approved lab fault. | No unauthorized route or partial insecure policy; last known good policy restored or traffic blocked safely; native state agrees with UI. |
| V7 | Reconnect a harmless desktop session after gateway/egress change; revoke the temporary device grant and repeat connection. | Same authorized logical desktop, explicit reconnect status, no promise of seamless transport or stable public IP; revoked access refused within approved bound. |
| V8 | Disconnect the active split-mode gateway with no eligible alternate; run concurrent protected desktop/IPv4/IPv6/scoped DNS probes and an explicitly permitted ordinary Internet control. Restore an eligible gateway and repeat probes across transition. | Protected routes and scoped DNS never fall back to native egress; ordinary traffic follows the approved split policy, with no broadening of access. Unsupported protected IPv6 is blocked. Independently observe outage, transition and restored state; bounded retries and independent recovery remain available. |
| V9 | After V7, restore transport and gateway availability while the temporary device grant is still revoked; repeat the synthetic desktop connection in both modes. Only then explicitly authorize a new scoped grant and repeat. | Restoring transport never restores revoked authority; old grant stays denied, including existing session access within the approved revocation bound. New grant restores only its approved desktop/route scope; no other tenant or resource access. |
| V10 | Restore original configuration, remove test grants and repeat baseline controls. | Native routes, DNS, firewall and recovery access verified; no residual test grants or unexpected tenant effects. |

Use native route and firewall observations, controlled receiving-end records, and permitted client/gateway captures covering transitions, not merely client status. Verify observation coverage with a harmless positive control; an empty capture without a working observation point is NOT RUN. Never collect real traffic or secrets. Stop on unexpected egress, wrong target, scope expansion, loss of independent recovery, or inability to verify restoration. Restore via approved native procedure; never disable protective policy to make a test pass.

## Evidence and rollback

Privately record exact candidate and policy revision, authorized environment reference, scenario ID, UTC interval, operator and independent witness, expected and actual result, bounded timings, redacted evidence references and restoration result. Record PASS/FAIL/NOT RUN using the existing private P0 workflow; any missing required observation blocks this prerequisite. No green offline CI, simulated route, tunnel handshake or successful remote desktop alone constitutes leak-prevention or failover evidence. No production deployment authorization.

Repository rollback: revert this documentation commit. Lab rollback: separately approved native restoration of saved policy and revocation of temporary grants, followed by independent verification.
