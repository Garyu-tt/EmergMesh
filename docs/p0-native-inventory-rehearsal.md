# P0 standalone node and read-only native inventory rehearsal

Proposed operator procedure for #365, #370 and #377. **All scenarios NOT RUN.** Offline design only; this is not lab authorization, a product selection, or deployment approval. Complements the [P0 scope evidence](p0-scope-evidence.md) and [engineering constitution](engineering-standard.md). Native recovery access and the scoped identity/network boundary must be accepted separately before any dependent pilot.

## Entry and evidence contract

Obtain explicit owner approval for a disposable isolated node, a named operator and independent observer, allowed native read-only APIs, private evidence storage, resource ceilings, a bounded observation interval and stop/rollback conditions. Pin the exact candidate and adapter versions; record the separately authorized native endpoint and expected synthetic inventory privately. No real credentials, addresses, inventory or raw logs in Git. Do not enroll production nodes, discover neighboring networks, or grant write permissions.

Native adapters own observations; Core owns coordination; Atlas is a resolver/view, not a second inventory or a source of desired state. Use the existing identity and graph contracts. A successful observation requires an authenticated, scoped response from the intended node; missing, stale or conflicting data must not appear as fresh healthy state. Define expiry and measurement tolerance before running, not after seeing results.

| Gate | Authorized lab action and independent observation | Required result | Status |
| --- | --- | --- | --- |
| I1 | Start only the approved standalone node; compare its native identity and capabilities with the private baseline | Stable node identity, recorded adapter version, bounded resource use; no dependency on a second node | NOT RUN |
| I2 | Read the approved synthetic host/guest inventory using a scoped read-only identity; independently compare native IDs, parent links and resource values | Exact identity/ownership correspondence; discrepancies explicit, no silently fabricated observations | NOT RUN |
| I3 | Resolve each approved synthetic object through Atlas; include unknown and ambiguous aliases and a second synthetic tenant | One canonical identity per authorized object; unknown/ambiguous cases refuse; no cross-tenant disclosure | NOT RUN |
| I4 | Under the agreed lab procedure change one synthetic native observation, then observe through the adapter and Atlas | Same stable identity, changed observed value within predeclared bound; desired state and unrelated objects unchanged | NOT RUN |
| I5a | In the isolated lab revoke the read grant while the adapter path remains available; independently inspect native state and retry an authorized synthetic query with the revoked identity | No fresh successful observation after the predeclared revocation bound; denied query and no unauthorized retry or write | NOT RUN |
| I5b | With a separately authorized valid read grant, interrupt only the approved adapter path; independently inspect native state until the observation expires | Explicit unavailable/stale state, original observation timestamp retained, no fresh healthy result or unauthorized write | NOT RUN |
| I6a | After I5a, with transport healthy, query using the still-revoked identity and verify denial; only then explicitly authorize a new scoped read grant and repeat the private native comparison | Revoked identity remains denied; new grant produces a fresh authenticated observation without duplicate identities; record revocation and reauthorization evidence separately | NOT RUN |
| I6b | After I5b, restore only the approved adapter path while the separately authorized grant remains valid; repeat the private native comparison without replacing the grant | Fresh observation under the original grant with stable identities and no silent stale reuse; if the grant expired, record NOT RUN and repeat the transport trial with a valid grant | NOT RUN |
| I7 | After both independent recovery trials, remove only disposable lab resources under the approved rollback and compare native state to the private baseline | Native state matches expected rollback; trial evidence retained separately | NOT RUN |

## Disposition

For each gate record exact candidate and adapter version, authorization reference, operator and independent observer, UTC timestamps, applicable observation/expiry bounds, private evidence reference, expected/actual result and PASS/FAIL/NOT RUN. An unauthorized or unavailable environment remains NOT RUN; abort on scope escape, unexpected native write, credential exposure, resource overrun or loss of independent access. Do not proceed to dependent workspace gates on FAIL or NOT RUN. No offline test, mock or checksum substitutes for native observations. The owner decides pilot scope and disposition separately.

Rollback of this proposal: revert the documentation commit; no runtime or infrastructure changes are introduced.
