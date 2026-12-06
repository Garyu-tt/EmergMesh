// R16 offline lab only: classify already-issued synthetic preview evidence.
// Never authorizes apply, signs evidence, or fetches authoritative state.
// Callers must obtain records from the authoritative service; not an input parser.
const revision = v => Number.isSafeInteger(v) && v >= 0;
const id = v => typeof v === 'string' && v.length > 0 && v.length <= 128 && v.trim() === v;
const digest = v => typeof v === 'string' && v.length === 64 && /^[0-9a-f]{64}$/.test(v);
export function classifyPreview(proposal, evidence, current) {
  if (!proposal || !current || proposal.version !== 1 || current.version !== 1 ||
      !id(proposal.id) || !id(proposal.tenant) || !id(current.tenant) ||
      !revision(proposal.revision) || !revision(current.revision) || !revision(current.nowMs) ||
      !digest(proposal.digest)) return 'invalid';
  if (proposal.tenant !== current.tenant) return 'mismatch';
  if (proposal.revision !== current.revision) return 'stale';
  if (!evidence) return 'missing';
  if (evidence.version !== 1 || !revision(evidence.revision) ||
      !revision(evidence.observedAtMs) || !revision(evidence.expiresAtMs) ||
      evidence.expiresAtMs <= evidence.observedAtMs ||
      !['pass', 'fail', 'unknown'].includes(evidence.outcome)) return 'invalid';
  if (evidence.id !== proposal.id || evidence.tenant !== proposal.tenant ||
      evidence.digest !== proposal.digest || evidence.revision !== proposal.revision) return 'mismatch';
  if (current.nowMs < evidence.observedAtMs) return 'invalid';
  if (current.nowMs >= evidence.expiresAtMs) return 'stale';
  return evidence.outcome === 'pass' ? 'preview-current' : evidence.outcome;
}
