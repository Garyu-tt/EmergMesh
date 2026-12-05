import test from 'node:test';
import assert from 'node:assert/strict';
import {bootstrapWaves} from './r19-bootstrap-order.mjs';
const gate = (id, ...prerequisites) => ({id, prerequisites});
test('synthetic recovery is independent of core and optional workloads', () => {
  const gates = [gate('session','media','telemetry'), gate('media','core'),
    gate('telemetry','core'), gate('core','recovery','storage'),
    gate('storage','recovery'), gate('recovery','native'), gate('native')];
  const expected = [['native'], ['recovery'], ['storage'], ['core'], ['media','telemetry'], ['session']];
  assert.deepEqual(bootstrapWaves(gates), expected);
  assert.deepEqual(bootstrapWaves([...gates].reverse()), expected);
  assert.deepEqual(bootstrapWaves(gates.map(g => ({...g, prerequisites:[...g.prerequisites].reverse()}))), expected);
});
test('unknown, duplicated and self prerequisites are rejected', () => {
  assert.throws(() => bootstrapWaves([gate('core','missing')]), /unknown_dependency/);
  assert.throws(() => bootstrapWaves([gate('core'),gate('core')]), /duplicate_gate/);
  assert.throws(() => bootstrapWaves([gate('core','core')]), /invalid_dependency/);
  assert.throws(() => bootstrapWaves([gate('recovery'),gate('core','recovery','recovery')]), /invalid_dependency/);
});
test('cycles fail instead of returning a partial plan', () => {
  assert.throws(() => bootstrapWaves([gate('native'),gate('core','recovery'),gate('recovery','core')]), /dependency_cycle/);
});
test('invalid and oversized input rejected without mutating a valid graph', () => {
  assert.throws(() => bootstrapWaves([]), /invalid_gate_count/);
  assert.throws(() => bootstrapWaves(Array.from({length:129},(_,i)=>gate('g'+i))), /invalid_gate_count/);
  assert.throws(() => bootstrapWaves([gate('bad id')]), /invalid_gate/);
  assert.throws(() => bootstrapWaves([gate('core',null)]), /invalid_dependency/);
  const graph = Object.freeze([Object.freeze({id:'native', prerequisites:Object.freeze([])})]);
  assert.deepEqual(bootstrapWaves(graph), [['native']]);
});
