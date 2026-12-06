// Isolated lab policy for R09/P0 (#367, #377). No I/O or authority to dispatch.
// Inputs are already captured synthetic data, not client assertions or raw input.
// All times are integer milliseconds on one injected clock. activityRevision
// changes whenever verified input or protection/cancellation state invalidates a
// warning; policy revision changes on policy edits. A delivered warning is a
// record from the trusted notification boundary, not a boolean sent by a client.
// The executor must recheck current observations, grants, fencing and durable
// idempotency in its own transaction. This model cannot authorize real effects.
// Rollback: remove this isolated module and its test; no persistence or migration.
const time = x => Number.isSafeInteger(x) && x >= 0;
const positive = x => time(x) && x > 0;
const hold = reason => ({intent:'hold', reason});

export function idleShutdownIntent(now, policy, observation, warning = null) {
  if (policy?.enabled !== true) return hold('disabled-or-unknown-policy');
  if (!time(now) || !time(policy.revision) || !positive(policy.idleMs) ||
      !positive(policy.warningMs) || !positive(policy.freshMs)) return hold('invalid-policy-or-clock');
  const o = observation;
  if (!o || !time(o.sampleAtMs) || !time(o.lastHumanInputAtMs) ||
      !time(o.activityRevision) || !time(o.keepAwakeUntilMs) ||
      o.lastHumanInputAtMs > o.sampleAtMs || o.sampleAtMs > now ||
      now - o.sampleAtMs > policy.freshMs) return hold('missing-stale-or-invalid-telemetry');
  if (o.protection !== 'clear') return hold('protected-or-unknown');
  if (o.keepAwakeUntilMs > now) return hold('keep-awake');
  if (now - o.lastHumanInputAtMs < policy.idleMs) return hold('recent-human-input');
  const requestWarning = () => ({intent:'warn', activityRevision:o.activityRevision,
    policyRevision:policy.revision, lastHumanInputAtMs:o.lastHumanInputAtMs});
  if (warning === null) return requestWarning();
  if (!warning || !time(warning.activityRevision) || !time(warning.policyRevision) ||
      !time(warning.lastHumanInputAtMs) || !time(warning.deliveredAtMs) ||
      typeof warning.cancelled !== 'boolean' || warning.deliveredAtMs > now ||
      warning.lastHumanInputAtMs > warning.deliveredAtMs) return hold('invalid-warning');
  if (warning.activityRevision !== o.activityRevision || warning.policyRevision !== policy.revision ||
      warning.lastHumanInputAtMs !== o.lastHumanInputAtMs) return requestWarning();
  if (warning.cancelled) return hold('warning-cancelled');
  if (warning.deliveredAtMs - o.lastHumanInputAtMs < policy.idleMs) return hold('warning-before-threshold');
  if (now - warning.deliveredAtMs < policy.warningMs) return hold('warning-period');
  // The final observation must itself be taken after the warning period, not
  // merely be within the freshness window at the time of this decision.
  if (o.sampleAtMs - warning.deliveredAtMs < policy.warningMs) return hold('await-fresh-recheck');
  return {intent:'eligible-for-graceful-request', activityRevision:o.activityRevision,
    policyRevision:policy.revision, lastHumanInputAtMs:o.lastHumanInputAtMs,
    warningDeliveredAtMs:warning.deliveredAtMs};
}
