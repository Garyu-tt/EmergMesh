import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assessP0, requiredP0} from './p0-evidence-disposition.mjs';
const candidate = 'a'.repeat(40);
const complete = () => Object.entries(requiredP0).map(([gate, scope]) => ({gate, scope, status:'PASS', candidate, evidence:'synthetic-example-ref'}));
test('missing all gates fails closed', () => {
  const result = assessP0(candidate, []);
  assert.equal(result.disposition, 'BLOCKED');
  assert.deepEqual(result.blockers.map(x=>x.gate), Object.keys(requiredP0));
  assert.equal(result.rolloutAuthorized, false);
});
test('even all claimed passes require review and never authorize rollout', () => {
  const rows = complete();
  const before = JSON.stringify(rows);
  assert.deepEqual(assessP0(candidate, rows), {candidate, blockers:[], disposition:'REVIEW REQUIRED', rolloutAuthorized:false});
  assert.equal(JSON.stringify(rows), before);
});
for (const [label, change, reason] of [
  ['different exact commit', {candidate:'b'.repeat(40)}, 'different-candidate'],
  ['failed evidence', {status:'FAIL'}, 'FAIL'],
  ['not run', {status:'NOT RUN'}, 'NOT RUN'],
  ['out of scope', {status:'OUT OF SCOPE'}, 'OUT OF SCOPE'],
  ['offline evidence substituted for lab', {scope:'synthetic-offline'}, 'wrong-evidence-scope'],
  ['blank evidence location', {evidence:'  '}, 'missing-evidence'],
]) test(label, () => {
  const rows=complete(); Object.assign(rows[1],change);
  assert.deepEqual(assessP0(candidate,rows).blockers,[{gate:'recoveryAccess',reason}]);
});
test('unknown, duplicate, malformed status and commit fail closed', () => {
  for (const row of [{gate:'__proto__'}, {...complete()[0],gate:['offline']}, {...complete()[0],status:'pass'}, {...complete()[0],candidate:'abc'}])
    assert.throws(()=>assessP0(candidate,[row]),TypeError);
  assert.throws(()=>assessP0(candidate,[complete()[0],complete()[0]]),TypeError);
  assert.throws(()=>assessP0('abc',[]),TypeError);
});
