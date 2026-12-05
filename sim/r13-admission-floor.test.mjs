// R13 (#371): synthetic acceptance oracle, NOT an allocator or production scheduler.
// One authoritative physical host observation; all quantities are integer units
// (millicores and MiB). Recovery reserve is separate from workload guarantees.
// Contract: hard minima must fit together, even if elastic loans are reclaimed.
// Invalid/stale observations fail closed. No preemption or external effects here.
// Rollback: delete this isolated test; it is not imported by production modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const dimensions = ['cpu', 'ram'];
const vector = (cpu, ram) => ({cpu, ram});
const valid = v => v && dimensions.every(k => Number.isSafeInteger(v[k]) && v[k] >= 0);

function admissionOracle({capacity, reserve, guaranteed, borrowed, request, fresh}) {
  if (fresh !== true) return {decision:'stale'};
  if (![capacity,reserve,guaranteed,borrowed,request].every(valid)) return {decision:'invalid'};
  const slack = {}, reclaim = {};
  for (const k of dimensions) {
    // Subtract in stages to avoid integer overflow and detect broken inventory.
    if (reserve[k] > capacity[k] || guaranteed[k] > capacity[k]-reserve[k]) return {decision:'inconsistent'};
    slack[k] = capacity[k]-reserve[k]-guaranteed[k];
    if (borrowed[k] > slack[k]) return {decision:'inconsistent'};
  }
  if (dimensions.some(k => request[k] > slack[k])) return {decision:'refuse'};
  for (const k of dimensions) reclaim[k] = Math.max(0,request[k]-(slack[k]-borrowed[k]));
  // A plan requiring reclaim is NOT an admission until safe reclaim is verified.
  return {decision:dimensions.some(k => reclaim[k]>0)?'reclaim-before-admit':'fits',reclaim};
}

const base = {capacity:vector(8000,16384),reserve:vector(1000,2048),guaranteed:vector(4000,8192),borrowed:vector(2000,4096),fresh:true};
const check = (request, change={}) => admissionOracle({...base,request,...change});
test('R13 hard floors and independent recovery reserve cannot be borrowed',()=>{
  assert.deepEqual(check(vector(3001,1)),{decision:'refuse'});
  assert.deepEqual(check(vector(1,6145)),{decision:'refuse'});
  assert.deepEqual(check(vector(3000,6144)),{decision:'reclaim-before-admit',reclaim:vector(2000,4096)});
});
test('R13 borrow reclamation is an explicit prerequisite, not success',()=>{
  assert.deepEqual(check(vector(1000,2048)),{decision:'fits',reclaim:vector(0,0)});
  assert.deepEqual(check(vector(1001,2048)),{decision:'reclaim-before-admit',reclaim:vector(1,0)});
  assert.deepEqual(check(vector(1000,2049)),{decision:'reclaim-before-admit',reclaim:vector(0,1)});
  assert.deepEqual(check(vector(3000,6144),{borrowed:vector(0,0)}),{decision:'fits',reclaim:vector(0,0)});
});
test('R13 stale or inconsistent resource accounting fails closed',()=>{
  assert.deepEqual(check(vector(0,0),{fresh:false}),{decision:'stale'});
  assert.deepEqual(check(vector(0,0),{fresh:undefined}),{decision:'stale'});
  assert.deepEqual(check(vector(0,0),{borrowed:vector(3001,0)}),{decision:'inconsistent'});
  assert.deepEqual(check(vector(0,0),{guaranteed:vector(7001,0)}),{decision:'inconsistent'});
  assert.deepEqual(check(vector(0,0),{reserve:vector(8001,0)}),{decision:'inconsistent'});
  for (const bad of [-1,0.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
    assert.deepEqual(check(vector(bad,0)),{decision:'invalid'});
  }
});
test('R13 exact boundary remains safe for large integer units',()=>{
  const max=Number.MAX_SAFE_INTEGER;
  assert.deepEqual(admissionOracle({capacity:vector(max,max),reserve:vector(1,1),guaranteed:vector(max-2,max-2),borrowed:vector(1,1),request:vector(1,1),fresh:true}),{decision:'reclaim-before-admit',reclaim:vector(1,1)});
});
