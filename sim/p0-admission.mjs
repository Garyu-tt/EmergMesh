// R13 / #371, R19 / #377: isolated planning model, not a scheduler or lease.
// All counters are disjoint: committed excludes the protected reserve. Units
// are millicores, MiB RAM and MiB storage. A caller must not reuse this result
// as a reservation: authoritative admission needs atomic revision/fencing.
const dimensions = ['cpuMilli', 'ramMiB', 'storageMiB'];
const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
const vector = v => v !== null && typeof v === 'object' &&
  dimensions.every(k => nonnegative(v[k]));

export function evaluateAdmission(observation, request, nowMs, maxAgeMs) {
  const deny = reason => ({eligible: false, reason});
  if (!observation || !request || !nonnegative(nowMs) ||
      !nonnegative(maxAgeMs) || !nonnegative(observation.observedAtMs) ||
      !nonnegative(observation.revision) || !nonnegative(request.revision) ||
      typeof observation.nodeId !== 'string' || !observation.nodeId ||
      !vector(observation.total) || !vector(observation.committed) ||
      !vector(observation.protected) || !vector(request.minimum))
    return deny('invalid_input');
  if (request.nodeId !== observation.nodeId || request.revision !== observation.revision)
    return deny('observation_mismatch');
  if (observation.observedAtMs > nowMs || nowMs - observation.observedAtMs > maxAgeMs)
    return deny('stale_observation');
  const remaining = {};
  for (const k of dimensions) {
    // Subtraction after comparison avoids addition overflow and refuses
    // contradictory capacity reports rather than masking them with clamping.
    const total = observation.total[k], committed = observation.committed[k];
    const reserve = observation.protected[k];
    if (committed > total || reserve > total - committed)
      return deny('inconsistent_capacity');
    remaining[k] = total - committed - reserve;
  }
  const insufficient = dimensions.filter(k => request.minimum[k] > remaining[k]);
  if (insufficient.length) return {eligible: false, reason: 'hard_minimum', insufficient};
  return {eligible: true, reason: 'fits_snapshot', remaining, revision: observation.revision};
}
