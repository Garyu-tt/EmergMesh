import test from 'node:test';
import assert from 'node:assert/strict';

// R19/#366 synthetic contract only: classify connectivity, never apply routes
// or dispatch VM actions. Observations and authorization are supplied by the
// lab caller; this is not an authentication or live network implementation.
// Rollback: remove this standalone lab module; no schema or state migration.
export function classifyClientPath(policy, observation) {
  const result = (state, desktop = false, internet = 'blocked') =>
    ({state, desktop, internet, vmAction: null});
  if (!policy || !['split', 'full'].includes(policy.mode) ||
      policy.authorized !== true || !observation ||
      observation.policyRevision !== policy.revision ||
      !Number.isSafeInteger(policy.revision) || policy.revision < 1 ||
      observation.fresh !== true) return result('unverified');
  if (observation.localOnline !== true) return result('local-unavailable');
  // A split profile permits ordinary local internet, never a direct desktop
  // connection. A full profile never silently falls back to direct internet.
  const fallback = policy.mode === 'split' ? 'local' : 'blocked';
  if (observation.gatewayAuthorized !== true || observation.gatewayVerified !== true ||
      observation.tunnelHealthy !== true) return result('tunnel-unavailable', false, fallback);
  if (observation.scopedDns !== true || observation.desktopRouteScoped !== true)
    return result('route-unverified', false, fallback);
  if (policy.mode === 'full' && (observation.exitVerified !== true ||
      observation.ipv4Protected !== true || observation.ipv6Protected !== true ||
      observation.dnsProtected !== true || observation.killSwitch !== true))
    return result('exit-unverified');
  const internet = policy.mode === 'full' ? 'tunnel' : 'local';
  if (observation.desktopVerified !== true || observation.desktopReachable !== true)
    return result('desktop-unavailable', false, internet);
  return result('connected', true, internet);
}

const observation = {policyRevision: 4, fresh: true, localOnline: true,
  gatewayAuthorized: true, gatewayVerified: true, tunnelHealthy: true,
  scopedDns: true, desktopRouteScoped: true, exitVerified: true,
  ipv4Protected: true, ipv6Protected: true, dnsProtected: true, killSwitch: true,
  desktopVerified: true, desktopReachable: true};
const policy = mode => ({mode, revision: 4, authorized: true});
for (const mode of ['split', 'full']) {
  const internet = mode === 'split' ? 'local' : 'tunnel';
  const fallback = mode === 'split' ? 'local' : 'blocked';
  test(`${mode}: verified path`, () => assert.deepEqual(classifyClientPath(policy(mode), observation),
    {state: 'connected', desktop: true, internet, vmAction: null}));
  for (const field of ['fresh', 'localOnline', 'gatewayAuthorized', 'gatewayVerified',
    'tunnelHealthy', 'scopedDns', 'desktopRouteScoped', 'desktopVerified', 'desktopReachable']) {
    test(`${mode}: refuses desktop on ${field} loss`, () => {
      for (const value of [false, undefined, 1]) {
        const actual = classifyClientPath(policy(mode), {...observation, [field]: value});
        assert.equal(actual.desktop, false);
        assert.equal(actual.vmAction, null);
        assert.equal(actual.internet, ['fresh','localOnline'].includes(field) ? 'blocked' :
          ['desktopVerified','desktopReachable'].includes(field) ? internet : fallback);
      }
    });
  }
  test(`${mode}: stale or unauthorized policy`, () => {
    for (const p of [{...policy(mode), revision: 3}, {...policy(mode), authorized: false}, null])
      assert.deepEqual(classifyClientPath(p, observation),
        {state: 'unverified', desktop: false, internet: 'blocked', vmAction: null});
  });
}
for (const field of ['exitVerified','ipv4Protected','ipv6Protected','dnsProtected','killSwitch']) {
  test(`full: ${field} cannot silently downgrade`, () => {
    for (const value of [false, undefined, 'true']) {
      const o = {...observation, [field]: value};
      assert.deepEqual(classifyClientPath(policy('full'), o),
        {state: 'exit-unverified', desktop: false, internet: 'blocked', vmAction: null});
      assert.deepEqual(classifyClientPath(policy('split'), o),
        {state: 'connected', desktop: true, internet: 'local', vmAction: null});
    }
  });
}
