// Synthetic planning aid for R19 (#377), not an authorization or evidence verifier.
// No I/O, private inventory, external effects or production dependencies.
export const requiredP0 = Object.freeze({
  offline: 'synthetic-offline',
  recoveryAccess: 'authorized-lab',
  inventoryCapacity: 'authorized-lab',
  scopedNativeExecution: 'authorized-lab',
  vpnWorkspaceAudio: 'authorized-lab',
  guestCompanion: 'authorized-lab',
  backupRestoreRollback: 'authorized-lab',
});
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const statuses = ['PASS', 'FAIL', 'NOT RUN', 'OUT OF SCOPE'];
// Inputs are decoded, trusted planning data, not arbitrary JS objects or credentials.
// A claimed PASS only removes a planning blocker; independent verification is external.
export function assessP0(candidate, observations) {
  if (!sha(candidate) || !Array.isArray(observations) || observations.length > Object.keys(requiredP0).length)
    throw new TypeError('invalid P0 evidence record');
  const byGate = new Map();
  for (const row of observations) {
    if (!row || typeof row !== 'object' || typeof row.gate !== 'string' || !Object.hasOwn(requiredP0, row.gate) ||
        byGate.has(row.gate) || !statuses.includes(row.status) || !sha(row.candidate))
      throw new TypeError('invalid or duplicate P0 observation');
    byGate.set(row.gate, row);
  }
  const blockers = [];
  for (const [gate, requiredScope] of Object.entries(requiredP0)) {
    const row = byGate.get(gate);
    let reason;
    if (!row) reason = 'missing';
    else if (row.candidate !== candidate) reason = 'different-candidate';
    else if (row.status !== 'PASS') reason = row.status;
    else if (row.scope !== requiredScope) reason = 'wrong-evidence-scope';
    else if (typeof row.evidence !== 'string' || !row.evidence.trim()) reason = 'missing-evidence';
    if (reason) blockers.push({gate, reason});
  }
  return {candidate, blockers, disposition: blockers.length ? 'BLOCKED' : 'REVIEW REQUIRED', rolloutAuthorized: false};
}
