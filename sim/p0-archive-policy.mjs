// R09 offline model only. No dispatch, deletion, identity or backup authority.
// Inputs are synthetic observations; callers must establish their provenance.
export function archiveDisposition(s) {
  const hold = reason => ({ disposition: 'HOLD', reason, authorized: false });
  const uint = v => Number.isSafeInteger(v) && v >= 0;
  if (!s || ![s.nowMs, s.observedMs, s.lastActivityMs, s.maxAgeMs,
    s.workspaceRevision, s.backupRevision].every(uint)) return hold('invalid-input');
  if (s.lastActivityMs > s.observedMs || s.observedMs > s.nowMs ||
      s.nowMs - s.observedMs > s.maxAgeMs) return hold('stale-activity');
  if (s.alwaysOn !== false || s.protectedWorkload !== false ||
      s.activeSession !== false || s.offboarding !== false ||
      s.lifecycle !== 'stopped') return hold('protected-or-unknown');
  if (s.nowMs - s.lastActivityMs < 14 * 86400000) return hold('not-inactive-long-enough');
  if (s.restoreVerified !== true || s.backupRevision !== s.workspaceRevision ||
      typeof s.backupEvidence !== 'string' || !s.backupEvidence.trim()) return hold('backup-unverified');
  return { disposition: 'REVIEW_REQUIRED', reason: 'archive-candidate', authorized: false };
}
