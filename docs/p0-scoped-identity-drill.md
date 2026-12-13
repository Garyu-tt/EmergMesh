# P0 scoped identity and network boundary — disposable lab acceptance procedure

Status: proposed, **NOT RUN**. No lab authorization or deployment. Complements the [P0 evidence checklist](p0-scope-evidence.md), [exit and recovery standard](exit-recovery-standard.md) and [gateway contract](r05-workspace-gateway.md). Refs #365, #369, #370, #377. Does not replace native recovery acceptance or establish production readiness.

## Entry and stop conditions

Owner must explicitly approve the disposable environment, test-only identities and resources, permissible observations and mutations, network boundary, time window, recovery operator and rollback. Use two synthetic tenants with one distinguishable harmless resource each; no actual user data or shared production identity/network service. Verify native independent administration and restoration before starting. Record the pinned candidate, adapter and native service versions, authoritative policy revision, supported expiry/revocation semantics, and approved bounds for propagation and request timeouts. Unknown or unsupported native behavior is NOT RUN, not an assumed success. Do not provision, discover or probe real resources without separate authorization.

Use the actual supported identity provider, gateway and network enforcement point in the isolated lab. Core coordinates, Security owns grants, native adapters provide authoritative observed results; no new policy store or fallback identity system. Never expose credentials, token material, real endpoint names or topology in Git. The owner chooses supported products and the operator uses their approved native procedures.

## Independent observations

| Scenario | Authorized test | Required observation |
| --- | --- | --- |
| I1 | Authenticate test identity A and B separately; verify the intended native service identity and scope on each session. | Both identities are bound to their own tenant and approved role; anonymous or untrusted service identity is refused. |
| I2 | From each identity, request the same harmless read and a read of the other synthetic tenant's resource through the supported API. | Own resource is returned; cross-tenant access is denied without revealing private metadata or changing either tenant. |
| I3 | With a read-only identity, request an approved harmless mutation of its own disposable resource; use a separate authorized mutation identity as positive control. | Read-only request is refused with no native side effect; authorized action succeeds only for its scoped resource and is restored. |
| I4 | Revoke the test grant by the approved native process; attempt a new session and a previously established session within the declared revocation bound. | New access is denied and old access follows the documented bounded revocation contract; observe enforcement and audit, not just UI status. |
| I5 | From approved inside/outside lab clients, try the same permitted harmless service request; compare to the authorized network policy. | Allowed path works and disallowed path is refused at the real enforcement point, with no unexpected alternate path. |
| I6 | Isolate only the disposable client's access to the primary identity dependency under an approved outage scenario; try a fresh session. | No anonymous, shared-credential or broader-scope fallback. Any explicitly approved cached access stays bounded and scoped; independent native recovery remains available. |
| I7 | Restore baseline policy/connectivity and revoke temporary test grants; repeat positive and negative controls using fresh sessions. | Expected baseline and audit restored, no lingering test access or other-tenant effects; independent operator verifies restoration. |

Start each scenario from a verified baseline. Stop on wrong target, unexpected access or disclosure, scope expansion, failure to restore, or loss of the independent recovery path. Restore through the approved native operator and verify restoration even after a failed scenario; if restoration cannot be verified, stop and escalate. Never remove the last recovery path.

## Private evidence and decision

For each observation record exact candidate, authorized environment reference, policy/adapter revision, operator and independent witness, UTC interval, expected and actual outcome, redacted audit reference and restoration status. Record PASS, FAIL or NOT RUN in the existing private P0 workflow. A timeout without evidence of the enforcement decision is not a pass. Do not substitute simulation, a green CI run or an HTTP response alone for real observed enforcement and absence of side effects. Evidence for this prerequisite does not satisfy real remote desktop, SIP, backup or overall pilot gates.

All required observations and restoration must pass for this scoped prerequisite; otherwise the dependent pilot remains NO-GO. No live action was taken. Repository rollback: revert this document; lab rollback is the separately approved native baseline restoration and verified temporary grant revocation.
