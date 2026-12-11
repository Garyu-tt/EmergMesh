import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

// No intervening down events: successive same-session snapshots can only
// remove ownership. Cancellation must release exactly the remaining owners.
test('snapshot sequences and teardown conserve original button ownership', () => {
  const values = [null, 'bar', 'guest'];
  const bits = [1, 4, 2, 8, 16];
  const empty = Array(5).fill(null);
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(Array.from({length: 5}, (_, i) => values[Math.floor(state / 3 ** i) % 3]));
    const expected = owners.flatMap((target, button) => target === null ? [] : [{button, target, event: 'up'}]);
    for (let a = 0; a < 32; a++) {
      const first = reconcileReleasedButtons(owners, a);
      Object.freeze(first.owners);
      for (let b = 0; b < 32; b++) {
        const second = reconcileReleasedButtons(first.owners, b);
        const remaining = owners.map((owner, i) => (a & b & bits[i]) ? owner : null);
        assert.deepEqual(second.owners, remaining);
        Object.freeze(second.owners);
        const cancelled = routeButtons(second.owners, 'cancel-all', null, Boolean(b & 1));
        assert.deepEqual(cancelled.owners, empty);
        const actual = [...first.actions, ...second.actions, ...cancelled.actions].sort((x, y) => x.button - y.button);
        assert.deepEqual(actual, expected);
        assert.deepEqual(routeButtons(cancelled.owners, 'cancel-all', null, false), {owners: empty, actions: []});
      }
    }
  }
});
