// R09 synthetic policy oracle only. No I/O, deletion, timers or production authority.
// Caller injects a coherent current observation and expected archive/policy revisions.
// The result is only a preview; an authoritative adapter must recheck all gates at execution.
import assert from 'node:assert/strict';
import test from 'node:test';

const DAY = 86400000;
const integer = n => Number.isSafeInteger(n) && n >= 0;
export function previewArchiveExpiry(o) {
  const deny = reason => ({eligible:false, reason});
  if (!o || ![o.now, o.archivedAt, o.observedAt, o.maxAgeMs, o.retentionMs,
      o.archiveRevision, o.expectedArchiveRevision, o.policyRevision,
      o.expectedPolicyRevision].every(integer) || o.retentionMs === 0 ||
      o.archivedAt > o.observedAt || o.observedAt > o.now) return deny('invalid');
  if (o.now-o.observedAt > o.maxAgeMs || o.archiveRevision !== o.expectedArchiveRevision ||
      o.policyRevision !== o.expectedPolicyRevision) return deny('stale');
  if (o.kind !== 'inactivity' || o.archived !== true || o.tenantPolicyApproved !== true)
    return deny('policy');
  if (o.hold !== false || o.activeSession !== false || o.protectedWorkload !== false ||
      o.returnRequested !== false || o.restoreInProgress !== false) return deny('protected');
  if (o.independentDataPreserved !== true || o.notSoleRequiredCopy !== true ||
      o.auditReady !== true) return deny('preservation');
  if (o.now-o.archivedAt < o.retentionMs) return deny('not_expired');
  return {eligible:true, reason:'preview_only'};
}

const valid = {now:31*DAY, archivedAt:DAY, observedAt:31*DAY, maxAgeMs:1000,
  retentionMs:30*DAY, archiveRevision:4, expectedArchiveRevision:4,
  policyRevision:2, expectedPolicyRevision:2, kind:'inactivity', archived:true,
  tenantPolicyApproved:true, hold:false, activeSession:false, protectedWorkload:false,
  returnRequested:false, restoreInProgress:false, independentDataPreserved:true,
  notSoleRequiredCopy:true, auditReady:true};

test('expiry uses successful archive time and explicit tenant policy', () => {
  assert.deepEqual(previewArchiveExpiry(valid), {eligible:true,reason:'preview_only'});
  assert.equal(previewArchiveExpiry({...valid,archivedAt:DAY+1}).reason,'not_expired');
  assert.equal(previewArchiveExpiry({...valid,retentionMs:31*DAY}).reason,'not_expired');
  assert.equal(previewArchiveExpiry({...valid,kind:'offboarding'}).reason,'policy');
});
test('unknown or positive protection blocks every preview', () => {
  for (const key of ['hold','activeSession','protectedWorkload','returnRequested','restoreInProgress'])
    for (const value of [true,undefined,null,0])
      assert.equal(previewArchiveExpiry({...valid,[key]:value}).reason,'protected',key);
});
test('positive evidence is mandatory, including audit and independently retained data', () => {
  for (const key of ['archived','tenantPolicyApproved','independentDataPreserved','notSoleRequiredCopy','auditReady'])
    for (const value of [false,undefined,null,1])
      assert.equal(previewArchiveExpiry({...valid,[key]:value}).eligible,false,key);
});
test('stale revision, stale observation and invalid clocks fail closed', () => {
  for (const patch of [{expectedArchiveRevision:3},{expectedPolicyRevision:1},{observedAt:valid.now-1001}])
    assert.equal(previewArchiveExpiry({...valid,...patch}).reason,'stale');
  for (const patch of [{observedAt:valid.now+1},{archivedAt:valid.now+1},{now:NaN},
    {retentionMs:0},{retentionMs:Infinity},{archiveRevision:-1},{maxAgeMs:1.5}])
    assert.equal(previewArchiveExpiry({...valid,...patch}).reason,'invalid');
  assert.equal(previewArchiveExpiry({...valid,observedAt:valid.now-1000}).eligible,true);
});
