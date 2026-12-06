import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {observeLocalFilesystem} from './local-filesystem-observation.mjs';
const clock=()=>new Date('2026-01-01T00:00:00Z');
const good={bsize:4096n,blocks:100n,bfree:30n,bavail:20n};
const unknown={status:'unknown',unit:'byte'};
const observe=(record)=>observeLocalFilesystem('synthetic',{read:(p,options)=>{
  assert.equal(p,'synthetic');assert.deepEqual(options,{bigint:true});return record;
},clock});
test('free and available remain distinct, observation conveys no authority',()=>{
  assert.deepEqual(observe(good),{version:1,scope:'local-filesystem-view',allocatable:false,
    physicalHostIdentity:'unknown',observedAt:'2026-01-01T00:00:00.000Z',
    capacity:{status:'observed',unit:'byte',total:409600,free:122880,available:81920}});
});
test('full filesystem is a valid zero-availability observation',()=>{
  assert.deepEqual(observe({...good,bfree:0n,bavail:0n}).capacity,
    {status:'observed',unit:'byte',total:409600,free:0,available:0});
});
for(const patch of [{bsize:0n},{blocks:0n},{bfree:-1n},{bavail:-1n},{bfree:101n},
  {bavail:31n},{bsize:4096},{blocks:'100'},{bavail:null},{bfree:undefined},
  {blocks:2n**53n},{bsize:2n**53n}]){
  test(`invalid statfs ${Object.keys(patch)[0]}=${String(Object.values(patch)[0])}`,()=>{
    assert.deepEqual(observe({...good,...patch}).capacity,unknown);
  });
}
test('invalid paths never invoke the native reader',()=>{
  for(const path of ['',null,undefined,42,'a\0b',new URL('file:///synthetic')]){
    let calls=0;
    assert.deepEqual(observeLocalFilesystem(path,{read:()=>{calls++;return good},clock}).capacity,unknown);
    assert.equal(calls,0);
  }
});
test('reader error yields unknown without disclosing a path or diagnostic',()=>{
  const o=observeLocalFilesystem('private-path',{read:()=>{throw Error('private-detail')},clock});
  assert.deepEqual(o.capacity,unknown);assert.equal(o.allocatable,false);
  assert.doesNotMatch(JSON.stringify(o),/private-path|private-detail/);
});
test('safe-integer boundary is exact; overflowing byte capacity is unknown',()=>{
  const max=BigInt(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(observe({bsize:1n,blocks:max,bfree:max,bavail:max}).capacity,
    {status:'observed',unit:'byte',total:Number(max),free:Number(max),available:Number(max)});
  assert.deepEqual(observe({bsize:1n,blocks:max+1n,bfree:0n,bavail:0n}).capacity,unknown);
});
test('native disposable directory observation and missing path',t=>{
  const root=mkdtempSync(join(tmpdir(),'emergmesh-statfs-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const o=observeLocalFilesystem(root);
  assert.equal(o.allocatable,false);assert.equal(o.physicalHostIdentity,'unknown');
  assert.equal(JSON.stringify(o).includes(root),false);
  if(o.capacity.status==='observed'){
    const {total,free,available}=o.capacity;
    assert.ok([total,free,available].every(Number.isSafeInteger));
    assert.ok(total>0&&total>=free&&free>=available&&available>=0);
  } else assert.deepEqual(o.capacity,unknown);
  assert.deepEqual(observeLocalFilesystem(join(root,'missing')).capacity,unknown);
});
test('invalid clock refuses a misleading timestamp',()=>{
  assert.throws(()=>observeLocalFilesystem('synthetic',{read:()=>good,clock:()=>new Date(NaN)}),RangeError);
});
