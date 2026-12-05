import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateAdmission} from './p0-admission.mjs';
const v = (cpuMilli, ramMiB, storageMiB) => ({cpuMilli, ramMiB, storageMiB});
const fixture = () => ({nodeId:'synthetic-1', revision:7, observedAtMs:90,
  total:v(8000,16384,100000), committed:v(2000,4096,20000),
  protected:v(2000,4096,10000)});
const request = minimum => ({nodeId:'synthetic-1',revision:7,minimum});
const run = (o,r) => evaluateAdmission(o,r,100,10);
test('exact fit preserves protected reserves without mutating input', () => {
  const o=fixture(), r=request(v(4000,8192,70000));
  const before=structuredClone([o,r]);
  assert.deepEqual(run(o,r),{eligible:true,reason:'fits_snapshot',remaining:r.minimum,revision:7});
  assert.deepEqual([o,r],before);
});
for (const [name,minimum] of [['cpuMilli',v(4001,8192,70000)],
  ['ramMiB',v(4000,8193,70000)],['storageMiB',v(4000,8192,70001)]])
  test('hard minimum '+name,()=>assert.deepEqual(run(fixture(),request(minimum)),
    {eligible:false,reason:'hard_minimum',insufficient:[name]}));
test('multiple deficiencies in stable order',()=>assert.deepEqual(
  run(fixture(),request(v(4001,8193,70001))).insufficient,['cpuMilli','ramMiB','storageMiB']));
test('stale and future observations fail',()=>{
  for(const observedAtMs of [89,101]) assert.equal(run({...fixture(),observedAtMs},request(v(1,1,1))).reason,'stale_observation');
});
test('revision and node mismatch fail',()=>{
  for(const patch of [{revision:6},{nodeId:'synthetic-2'}])
    assert.equal(run(fixture(),{...request(v(1,1,1)),...patch}).reason,'observation_mismatch');
});
test('unknown or invalid values fail',()=>{
  for(const value of [undefined,null,-1,0.5,Infinity,NaN,Number.MAX_SAFE_INTEGER+1,'1'])
    assert.equal(run(fixture(),request(v(value,1,1))).reason,'invalid_input');
});
test('inconsistent capacity fails even for zero request',()=>{
  for(const patch of [{committed:v(8001,0,0)},{protected:v(6001,0,0)}])
    assert.equal(run({...fixture(),...patch},request(v(0,0,0))).reason,'inconsistent_capacity');
});
test('safe integer boundary without addition overflow',()=>{
  const m=Number.MAX_SAFE_INTEGER;
  const o={...fixture(),total:v(m,m,m),committed:v(m-1,m-1,m-1),protected:v(1,1,1)};
  assert.equal(run(o,request(v(0,0,0))).eligible,true);
  assert.equal(run(o,request(v(1,0,0))).reason,'hard_minimum');
  o.protected.cpuMilli=2;
  assert.equal(run(o,request(v(0,0,0))).reason,'inconsistent_capacity');
});
