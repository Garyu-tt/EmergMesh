import assert from 'node:assert/strict';
import test from 'node:test';
import {observeLocalResources} from './local-resource-observation.mjs';
const clock=()=>new Date('2026-01-01T00:00:00Z');
const observation=(cpu,system,limit)=>observeLocalResources({
  osApi:{availableParallelism:()=>cpu,totalmem:()=>system},
  processApi:{constrainedMemory:()=>limit},clock});
const known=(unit,value)=>({status:'observed',unit,value});
const unknown=unit=>({status:'unknown',unit});

test('separate host-visible and process limit observations; never allocatable',()=>{
  const o=observation(4,64*2**30,2*2**30);
  assert.deepEqual(o,{version:1,scope:'local-runtime-view',allocatable:false,
    physicalHostIdentity:'unknown',observedAt:'2026-01-01T00:00:00.000Z',
    availableParallelism:known('logical-cpu',4),systemMemory:known('byte',64*2**30),
    processMemoryLimit:known('byte',2*2**30)});
});
for(const value of [0,-1,1.5,NaN,Infinity,2**53,'4',true,null,undefined]){
  test(`invalid observation ${typeof value}:${String(value)} remains unknown`,()=>{
    const o=observation(value,value,value);
    assert.deepEqual(o.availableParallelism,unknown('logical-cpu'));
    assert.deepEqual(o.systemMemory,unknown('byte'));
    assert.deepEqual(o.processMemoryLimit,unknown('byte'));
    assert.equal(o.allocatable,false);
  });
}
test('one failing probe does not erase other observations or leak diagnostics',()=>{
  const o=observeLocalResources({osApi:{availableParallelism:()=>{throw Error('private detail')},totalmem:()=>8},processApi:{},clock});
  assert.deepEqual(o.availableParallelism,unknown('logical-cpu'));
  assert.deepEqual(o.systemMemory,known('byte',8));
  assert.deepEqual(o.processMemoryLimit,unknown('byte'));
  assert.equal(JSON.stringify(o).includes('private detail'),false);
});
test('bad clock cannot create an apparently fresh observation',()=>{
  assert.throws(()=>observeLocalResources({osApi:{},processApi:{},clock:()=>new Date(NaN)}),RangeError);
});
test('native sandbox probe exposes only bounded observations, no identity',()=>{
  const o=observeLocalResources();
  assert.equal(o.allocatable,false);
  assert.equal(o.physicalHostIdentity,'unknown');
  for(const k of ['availableParallelism','systemMemory','processMemoryLimit']){
    const field=o[k];
    assert.ok(field.status==='unknown'||(field.status==='observed'&&Number.isSafeInteger(field.value)&&field.value>0));
  }
  assert.deepEqual(Object.keys(o).sort(),['version','scope','allocatable','physicalHostIdentity','observedAt','availableParallelism','systemMemory','processMemoryLimit'].sort());
});
