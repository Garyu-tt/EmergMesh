import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

test('same-session snapshots release missing owners but never acquire presses', () => {
  const values = [null, 'bar', 'guest'];
  // Construct each physical mask from explicit DOM bit positions.
  const bits = [1, 4, 2, 8, 16];
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(Array.from({length: 5}, (_, i) => values[Math.floor(state / 3 ** i) % 3]));
    for (let mask = 0; mask < 32; mask++) {
      const next = owners.map((owner, i) => mask & bits[i] ? owner : null);
      const actions = owners.flatMap((target, button) => target !== null && next[button] === null ?
        [{button, target, event: 'up'}] : []);
      const result = reconcileReleasedButtons(owners, mask);
      assert.deepEqual(result, {owners: next, actions});
      assert.notEqual(result.owners, owners);
      assert.deepEqual(reconcileReleasedButtons(result.owners, mask), {owners: next, actions: []});
    }
  }
  for (const mask of [-1, 32, 1.5, NaN, Infinity, '1', null]) {
    assert.throws(() => reconcileReleasedButtons(Array(5).fill(null), mask), TypeError);
  }
  for (const owners of [null, [], Array(5), [null, null, null, null, 'other']]) {
    assert.throws(() => reconcileReleasedButtons(owners, 0), TypeError);
  }
});
