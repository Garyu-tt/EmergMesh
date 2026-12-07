# R19 — hosted baseline evidence (reviewed 2026-12-07)

Evidence-only record for #377; supplements [P0 scope](p0-scope-evidence.md) and [operator handoff](offline-candidate-handoff.md). Not independent acceptance, not a selected release, and not deployment authorization.

Exact integration baseline: `34c150b42ab0a98b0b9b2e4fc49f84a4856d36b9`. [Push run 47448965475](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475) executed on 2026-12-04 UTC. The two job logs identify this SHA and contain two schema-1 synthetic-offline reports each (checkout and clean-source archive); all four reports use Node v22.16.0, exit 0 and all seven expected stages in order.

| Job | Checkout gates | Clean-source gates | CI archive SHA-256 |
| --- | --- | --- | --- |
| [offline (windows-latest)](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475/job/145445543579) | 7/7 PASS | 7/7 PASS | `edb1a9f5816209b1b38a92794643a3c6015c2e72d7473f49a4ebfc5fe42d8c79` |
| [offline (ubuntu-latest)](https://github.com/Garyu-tt/EmergMesh/actions/runs/47448965475/job/145445543965) | 7/7 PASS | 7/7 PASS | `9e049104bfbe1bf59f0e3ce1fa17b23173e4e88409e740a4317b3d3f66d641e4` |

The two reported archive digests differ despite the common commit. The logs alone do not establish why. Neither digest is a trusted receipt for a separately exported or transferred operator archive. Record the digest of the specific transferred tar and verify it with trusted tooling before extraction. Do not infer a source mismatch from different export digests alone.

## Remaining gates

- Independent operator review, accepted source selection, trusted transfer receipt, and separate clean-source run: NOT RUN by this record; offline disposition remains BLOCKED.
- Actual standalone node/native administrative access, live scoped identity/network, real disposable Windows workspace/remote desktop, microphone/SIP, independent real recovery/rollback: NOT RUN by this evidence. Pilot NO-GO absent separate authorized evidence and owner disposition.
- Pending PRs and later commits cannot inherit this baseline's PASS. No merge or main promotion is implied.

Contract: evidence is tied to the exact commit, job, runtime and archive instance. No real inventory or credentials. Rollback: revert this documentation-only change; no runtime or schema impact.
