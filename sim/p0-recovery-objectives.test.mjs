import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareRecoveryObjectives as compare} from './p0-recovery-objectives.mjs';
const objective = Object.freeze({workload:'synthetic-workspace', maxLossMs:10, maxRecoveryMs:20});
const observation = Object.freeze({workload:objective.workload, incidentAtMs:100,
  recoveredPointAtMs:90, serviceRestoredAtMs:120, evidenceRef:'synthetic-receipt'});
test('exact inclusive thresholds still require independent review', () => {
  assert.deepEqual(compare(objective, observation), {disposition:'REVIEW REQUIRED',
    lossMs:10, recoveryMs:20, rpoMet:true, rtoMet:true, rolloutAuthorized:false});
});
for (const [name, change, rpoMet, rtoMet] of [
  ['loss above target', {recoveredPointAtMs:89}, false, true],
  ['duration above target', {serviceRestoredAtMs:121}, true, false],
  ['both targets exceeded', {recoveredPointAtMs:89, serviceRestoredAtMs:121}, false, false],
]) test(name, () => {
  const result = compare(objective, {...observation, ...change});
  assert.equal(result.disposition,'BLOCKED');
  assert.equal(result.rpoMet,rpoMet); assert.equal(result.rtoMet,rtoMet);
  assert.equal(result.rolloutAuthorized,false);
});
for (const [name, change] of [
  ['wrong workload',{workload:'other'}], ['blank evidence',{evidenceRef:' '}],
  ['unmeasured service',{serviceRestoredAtMs:undefined}],
  ['future recovery point',{recoveredPointAtMs:101}],
  ['restoration before incident',{serviceRestoredAtMs:99}],
  ['fractional time',{incidentAtMs:100.5}], ['unsafe time',{incidentAtMs:2**53}],
]) test(name, () => {
  const result = compare(objective,{...observation,...change});
  assert.equal(result.disposition,'BLOCKED'); assert.equal(result.rolloutAuthorized,false);
  assert.equal(Object.hasOwn(result,'rpoMet'),false);
});
test('missing evidence and missing owner targets are not defaults', () => {
  assert.equal(compare(objective,null).disposition,'BLOCKED');
  for (const maxLossMs of [undefined,-1,NaN,Infinity,'10',2**53])
    assert.throws(()=>compare({...objective,maxLossMs},observation),TypeError);
});
test('zero loss and zero elapsed time are valid explicit measurements', () => {
  const result=compare({...objective,maxLossMs:0,maxRecoveryMs:0},
    {...observation,recoveredPointAtMs:100,serviceRestoredAtMs:100});
  assert.equal(result.disposition,'REVIEW REQUIRED'); assert.equal(result.rolloutAuthorized,false);
});
