# P0 human workspace, microphone and SIP — disposable lab acceptance

Status: proposed, **NOT RUN**. Complements the [P0 scope checklist](p0-scope-evidence.md), [delivery plan](delivery-plan-2026-12-09.md) and [exit and recovery standard](exit-recovery-standard.md). No deployment or real call is authorized by this document.

## Entry conditions

Owner approves the exact disposable node, two synthetic tenant identities, test-only endpoints, supported client and native services, test window, permitted media and mutations, resource and time bounds, and independent recovery operator. Confirm licensing and native access, identity and network isolation, and a recoverable baseline before testing. No production accounts, numbers, real user recordings or public telephone network calls. Use approved isolated SIP endpoints and a synthetic nonpersonal audio signal. Use existing supported native products and adapters; no new parallel authority or fallback credential store.

Record exact candidate SHA, client/adapter/native service versions, approved timeouts and measurable latency/audio criteria before starting. Missing authorization, unsupported feature or unknown limits remain NOT RUN.

## Scenarios (all NOT RUN)

| Scenario | Test | Required native observation |
| --- | --- | --- |
| W1 | Provision one authorized disposable workspace and connect with the approved client. | Native workspace identity and session match the intended tenant; display and harmless input work, with observed setup and connection time. |
| W2 | Attempt the same connection using the second synthetic tenant and an explicitly ungranted identity. | Refusal at the authoritative boundary; no display, input, metadata or media from the first tenant; valid connection remains usable. |
| W3 | If freeze/thaw is in scope, issue separately authorized operations and reconnect; disconnect normally and reconnect again. | Native state and session behavior agree with the documented contract; no unintended duplicate workspace; out-of-scope operation is recorded separately, not assumed passed. |
| M1 | Grant microphone access for the first workspace and inject the approved synthetic signal; repeat with permission denied and then revoked. | Signal arrives at the intended native session only when authorized; denied or revoked capture stops within the approved bound; no other tenant receives it. |
| S1 | Provision test-only SIP identity and place and terminate a call between isolated approved endpoints. | Native registration, signaling, bidirectional test audio and teardown are observed independently; record audio direction and call outcome separately. |
| S2 | Refuse an ungranted SIP identity or disallowed route using approved isolated fixtures. | No call or media established outside policy; authorized control call still works; no external billing or routing. |
| W4 | Interrupt the disposable client connection using the approved outage scenario, recover or end the session by native procedures, and restore baseline. | No unauthorized reconnect, duplicate external effect, lingering microphone grant or call; independent access remains available and restoration is verified. |

## Evidence and stop conditions

Start each scenario from a known baseline. Stop on wrong tenant, unexpected data or audio exposure, real external routing, loss of native recovery, timeout without authoritative observation, or unverified restoration. End test calls, revoke temporary grants and restore the disposable baseline through approved native controls even after a failure. If restoration fails, stop and escalate to the owner; never remove the last recovery path.

Keep evidence private: exact candidate, environment reference, UTC interval, expected and actual observation, measurements against the predeclared criteria, redacted native evidence reference, operator, independent witness and restoration result. Do not commit credentials, recordings, phone numbers, addresses or real inventory. Record workspace, microphone and SIP separately in the existing P0 workflow; green simulator/CI results do not count as real session or media evidence. A dependent pilot stays NO-GO if a required observation is FAIL or NOT RUN. OUT OF SCOPE requires explicit owner disposition and no dependency. Rollback of this documentation is a revert; lab rollback is the separately approved and verified native restoration.
