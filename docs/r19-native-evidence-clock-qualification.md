# R19 — native evidence time and freshness qualification

Proposed lab procedure, refs #373 and #377. Read the [master ADR](master-architecture-r19.md), [engineering standard](engineering-standard.md) and [delivery plan](delivery-plan-2026-12-09.md). This does not change receipt schema or grant authority. Every case is NOT RUN.

## Preconditions and authority

Use an explicitly authorized disposable P0 session with native recovery access. Each adapter/native source remains authoritative for its own observation; the collector is not a clock or ordering authority. Record exact candidate, scoped target, source identity, source boot/session epoch, native timestamp, capture timestamp, monotonic sequence when available, and synchronization uncertainty in the private evidence bundle. Record operator-approved maximum age and maximum uncertainty before beginning; do not substitute invented production defaults. Keep the wall clock and elapsed-time measurement distinct. Use synthetic timestamps in public artifacts, never actual topology or identifiers.

A wall-clock timestamp within a receipt window is only structural evidence. If a source cannot bound its offset, if uncertainty overlaps an expiry or session boundary, or if source ordering cannot be established, classify the observation as ambiguous, not fresh. Do not adjust or re-label old evidence to fit a new session. No change to live time service or host clock is authorized here.

For the freshness boundary, compare the full uncertainty interval with the authorized validity window at the decision point, not just at collection. Exercise an interval wholly inside the window, one overlapping either boundary, and one wholly outside it; only the first may qualify on time alone. Record the reference, interval and decision separately. Scope, authorization and source ordering remain independent prerequisites.

## Witness matrix

| ID | Controlled lab scenario | Required native evidence and refusal | Status |
| --- | --- | --- | --- |
| C1 | Normal capture from each participating source | Record bounded offset/uncertainty against the selected trusted reference, source epoch and elapsed observation interval; correlate exact scope and session. | NOT RUN |
| C2 | Source clock offset beyond approved tolerance | Using a disposable source or fixture, demonstrate evidence is withheld from PASS and unsafe actions are refused; preserve native records. | NOT RUN |
| C3 | Wall-clock step backward or forward during capture | Record discontinuity and monotonic ordering; invalidate affected freshness claims rather than silently sorting by wall time. | NOT RUN |
| C4 | Collector unavailable while source continues | Verify native source and separate recovery channel remain observable; no collector-generated timestamp may stand in for a missing observation. | NOT RUN |
| C5 | Source restart or synchronization loss | Identify new source epoch, refuse old sequence/freshness claims; obtain a new qualified observation before resuming. | NOT RUN |
| C6 | Recovery and independent disposition | Restore approved lab settings, obtain a new bounded reference comparison and fresh scoped evidence; preserve failed cases, require independent witness. | NOT RUN |
| C7 | Correctly timed but misbound observation | In a disposable fixture, hold timestamps within approved limits while changing one of target, candidate, session, or source epoch at a time. Reject each mismatch; neither a collector recapture nor a matching wall-clock value can rebind the original evidence. Accept only a new observation from the authorized source in the correct context. | NOT RUN |
| C8 | Qualified evidence expires or loses source continuity while a request is pending | In an isolated fixture, capture qualified evidence, pause before the authorized effect, then separately cross the validity boundary, change the source epoch, and make the authoritative recheck unavailable. Preserve original evidence; each case must withhold a fresh decision and refuse a new effect. A fresh, scoped native observation permits a new policy check, not automatic replay. If an effect may already have occurred, reconcile its durable operation identity and native readback before any retry. Include an unchanged, still-valid control. | NOT RUN |

Stop on loss of independent access, unknown clock authority, unexpected writes, or an uncertain session boundary. Do not expire real leases, advance production clocks or manipulate live identity infrastructure. Record original and recovered states and unresolved uncertainty privately. If any required case cannot be demonstrated, the dependent native gate remains NOT RUN or FAIL as applicable; no pilot approval follows from this document or from an offline test. Rollback: restore the authorized lab baseline through independent access; revert this documentation commit if superseded.
