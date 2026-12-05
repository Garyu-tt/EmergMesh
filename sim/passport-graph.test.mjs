import test from 'node:test';
import assert from 'node:assert/strict';
import {planDependencies} from './passport-graph.mjs';
const p = (id, dependencies = [], tenant = 'lab') => ({version: 1, id, tenant, dependencies});
test('stable prerequisite-first order independent of input order', () => {
  const inventory = [p('web', ['db','cache']), p('db'), p('cache'), p('worker',['db']), p('other',[],'other')];
  const before = JSON.stringify(inventory);
  assert.deepEqual(planDependencies(inventory), ['cache','db','other','web','worker']);
  assert.deepEqual(planDependencies([...inventory].reverse()), planDependencies(inventory));
  assert.equal(JSON.stringify(inventory), before);
  assert.deepEqual(planDependencies([]), []);
});
for (const [name, inventory, error] of [
  ['unknown', [p('a',['b'])], 'unknown_dependency'],
  ['tenant boundary', [p('a',['b']),p('b',[],'foreign')], 'cross_tenant_dependency'],
  ['self cycle', [p('a',['a'])], 'dependency_cycle'],
  ['indirect cycle despite independent node', [p('a',['b']),p('b',['a']),p('c')], 'dependency_cycle'],
  ['duplicate id', [p('a'),p('a',[],'foreign')], 'duplicate_workload'],
  ['duplicate dependency', [p('a',['b','b']),p('b')], 'invalid_dependency'],
  ['unsupported version', [{...p('a'),version:2}], 'invalid_passport'],
  ['malformed dependency', [p('a',[null])], 'invalid_dependency'],
  ['oversized inventory', Array(1001).fill(p('a')), 'invalid_inventory']
]) test(name, () => assert.throws(() => planDependencies(inventory), {message:error}));
