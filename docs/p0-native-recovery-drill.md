# P0 native recovery access — disposable lab operator procedure

Status: proposed operator procedure, **NOT RUN**. No authorization, real inventory, secrets, deployment, or claim of working recovery. Applies to the independent recovery-access prerequisite in [P0 evidence](p0-scope-evidence.md) and [exit and recovery](exit-recovery-standard.md); does not replace either, the authoritative Atlas graph, or the private session receipt. Refs #365, #370, #376, #377.

## Entry and stop conditions

An owner-approved, isolated, disposable standalone node and a clean authorized operator device are required. Obtain explicit permission for each planned outage simulation and restoration. Do not test on an existing estate host or shared identity/network service. Before any change, the operator records privately: approved scope and time window, immutable node identity and expected native identity proof, named independent operator/custody arrangement, selected supported native console or management path, approved test-only identity, snapshot/restore method, and separately accessible recovery bundle. The owner chooses products and access mechanism; this procedure does not select or install them.

Do not start if the native path, test boundary, restore method, or operator authority is unverified. Stop on target mismatch, unexpected access to other tenants, unplanned network exposure, loss of the independent console, or inability to restore. Do not improvise credentials, open ports, disable authentication, or bypass policy. Retain a separate authorized human recovery path during the drill.

## Procedure and observations

| Step | Authorized action on the disposable lab only | Required observed result | If not observed |
| --- | --- | --- | --- |
| A | From the clean device, use the approved native access method; verify immutable node identity and authenticated operator role before proceeding. | Correct node and expected role; access does not require the workspace UI or Core. | Stop; resolve identity or access mismatch. |
| B | Read one harmless node observation using the native path; attempt one explicitly allowed negative test with a test identity that lacks the corresponding permission. | Authorized observation succeeds, unauthorized one is refused and no state changes. | Stop; record access-control failure. |
| C | In the preapproved isolated setup, make Core/UI unavailable to the test device without disabling the independent console; re-establish the native session from a clean session. | Native identity and read-only observation still succeed; no fallback to anonymous or shared access. | Restore the approved baseline via independent console and stop. |
| D | In a separate approved scenario, isolate the test device from the lab's primary DNS and identity dependencies (no estate-wide outage); start a new native session, not a cached authenticated one. | Approved independent authentication and verified node identity still work; no insecure fallback. | Restore test connectivity and record the shared dependency as a blocker. |
| E | From a separate authorized recovery location, access the protected test recovery bundle and verify its approved integrity and key-custody process; do not copy private keys into evidence. | Bundle and authorized recovery materials are accessible without Core, the primary identity service or original administrator. | Stop; record the missing recovery dependency. |
| F | Revert only the preapproved lab changes; use the native path and normal management path to verify the original baseline and audit events. | Test connectivity and configuration restored; no unintended changes or lingering temporary access. | Escalate to the owner via the independent console; do not declare PASS. |

Each scenario is isolated and starts from the restored baseline. Do not deliberately remove the last recovery path. If a scenario cannot be safely simulated, record NOT RUN rather than replacing it with an offline model.

## Private evidence and decision

Record A–F individually as PASS, FAIL or NOT RUN with observation time, exact candidate SHA, authorized environment reference, witness/operator reference, redacted evidence location, and residual dependencies. These records belong in the existing private P0 acceptance workflow, not a new database or public Git. The procedure intentionally does not provide passwords, commands to change firewalls, public endpoints, or real identifiers.

All required observations must pass for this narrow native-access prerequisite; successful offline tests alone cannot fill any row. A failure or missing required observation means this prerequisite is not satisfied and the dependent pilot remains NO-GO. Successful A–F do not establish the three-gateway resilience, real workspace, remote desktop, SIP, backup restore or overall pilot gates. Those remain separate evidence requirements.

Rollback: restore the authorized disposable baseline and revoke temporary test access through the approved owner process; verify restoration independently. For the repository change itself, revert this documentation commit. There is no runtime, schema, dependency or policy migration.
