// Offline R19/#372 contract only. No live routing, policy authority or dispatch.
// Inputs are synthetic facts from the hypothetical media domain and policy owner.
// Rollback: remove this module and its standalone test.
export function classifyMedia({ profileRevision, requested, rawAllowed, nowMs, maxAgeMs, observation } = {}) {
  const result = (state, reason) => ({ state, reason, authorized: false });
  if (!Number.isSafeInteger(profileRevision) || profileRevision < 1 ||
      !['processed', 'raw'].includes(requested) || typeof rawAllowed !== 'boolean' ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) {
    return result('blocked', 'invalid-policy');
  }
  if (!observation || observation.profileRevision !== profileRevision ||
      !Number.isSafeInteger(observation.observedAtMs) || observation.observedAtMs < 0 ||
      observation.observedAtMs > nowMs || nowMs - observation.observedAtMs > maxAgeMs ||
      !['available', 'unavailable', 'unknown'].includes(observation.processed) ||
      !['available', 'unavailable', 'unknown'].includes(observation.raw)) {
    return result('blocked', 'unverified-observation');
  }
  if (requested === 'processed' && observation.processed === 'available') {
    return result('processed', 'requested-path-available');
  }
  if (requested === 'processed' && observation.processed !== 'unavailable') {
    return result('blocked', 'processed-state-unknown');
  }
  if (!rawAllowed) return result('blocked', 'raw-not-authorized-by-profile');
  if (observation.raw !== 'available') return result('blocked', 'raw-path-unverified');
  return result(requested === 'raw' ? 'raw' : 'degraded-raw', 'raw-path-available');
}
