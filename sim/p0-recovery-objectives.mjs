// R19 / #376 synthetic planning comparator, never an authorization or evidence verifier.
// Inputs are decoded planning data. Times are explicit integer milliseconds on
// one timeline; no clock, I/O, production thresholds or infrastructure effects.
// Rollback: remove this isolated lab module and its test.
const ms = value => Number.isSafeInteger(value) && value >= 0;
const nonblank = value => typeof value === 'string' && value.trim().length > 0;

export function compareRecoveryObjectives(objective, observation) {
  if (!objective || !nonblank(objective.workload) ||
      !ms(objective.maxLossMs) || !ms(objective.maxRecoveryMs)) {
    throw new TypeError('explicit workload recovery objectives required');
  }
  const blocked = reason => ({disposition: 'BLOCKED', reason, rolloutAuthorized: false});
  if (!observation || observation.workload !== objective.workload || !nonblank(observation.evidenceRef)) {
    return blocked('missing-or-mismatched-evidence');
  }
  const {incidentAtMs, recoveredPointAtMs, serviceRestoredAtMs} = observation;
  if (![incidentAtMs, recoveredPointAtMs, serviceRestoredAtMs].every(ms) ||
      recoveredPointAtMs > incidentAtMs || serviceRestoredAtMs < incidentAtMs) {
    return blocked('invalid-or-incomplete-timeline');
  }
  const lossMs = incidentAtMs - recoveredPointAtMs;
  const recoveryMs = serviceRestoredAtMs - incidentAtMs;
  const rpoMet = lossMs <= objective.maxLossMs;
  const rtoMet = recoveryMs <= objective.maxRecoveryMs;
  return {disposition: rpoMet && rtoMet ? 'REVIEW REQUIRED' : 'BLOCKED',
    lossMs, recoveryMs, rpoMet, rtoMet, rolloutAuthorized: false};
}
