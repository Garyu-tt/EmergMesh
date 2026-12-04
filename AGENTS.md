# Lex Mechanicus — repository engineering rules

These rules apply to every human and automated contributor. No production deployment from this design branch.

- Review outstanding changes and acceptance evidence before starting new work. Do not merge a draft or bypass required review/checks.
- Read docs/engineering-standard.md before changing architecture. One authority per state, explicit versioned contracts, typed scoped capabilities, dependency direction, minimal privilege and independent recovery.
- Experimental code belongs in sim/ or an isolated lab. Production modules must never import simulators, fixtures or fake evidence. Replace experimental logic with one authoritative implementation; do not promote prototypes by renaming directories.
- No known unresolved architectural/security/correctness defect may be accepted into a production release. Missing evidence is a blocker, not green. Remove superseded paths and unused dependencies in the same migration where safe. Versioned migrations and documented compatibility contracts are not legacy; they must have explicit support and retirement rules.
- For each change, define contract, invariants, failure behavior, test cases and rollback before implementation. Add regression tests for defects. Test positive, negative, stale, concurrent and recovery behavior as applicable. Never weaken tests to get green.
- Maintain architectural decisions and a traceable acceptance record. CI must pass on the actual head SHA; code review and independent acceptance remain necessary. No fake success, TODO-as-implementation, or unchecked fallback. Do not disable controls to force progress.
- Preserve user and organizational data, tenant isolation, ownership fencing, native administrative access and independent recovery. Never commit secrets, real inventory or personal data. No live infrastructure changes without explicit approval.
