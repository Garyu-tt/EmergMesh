import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

// A snapshot may arrive before a delayed explicit release and teardown.
// The same captured press must never generate two releases or change target.
test('snapshot, delayed release and teardown conserve each captured press', () => {
  const values = [null, 'bar', 'guest'];
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(Array.from({length: 5}, (_, i) => values[Math.floor(state / 3 ** i) % 3]));
    const expected = owners.flatMap((target, button) => target === null ? [] : [{button, target, event: 'up'}]);
    for (let mask = 0; mask < 32; mask++) {
      const snapshot = reconcileReleasedButtons(owners, mask);
      for (let button = 0; button < 5; button++) {
        for (const overBar of [false, true]) {
          const delayed = routeButtons(snapshot.owners, 'up', button, overBar);
          const teardown = routeButtons(delayed.owners, 'cancel-all', null, !overBar);
          const all = [...snapshot.actions, ...delayed.actions, ...teardown.actions];
          assert.deepEqual(all.sort((a, b) => a.button - b.button), expected);
          assert.deepEqual(teardown.owners, Array(5).fill(null));
          assert.deepEqual(routeButtons(teardown.owners, 'cancel-all', null, overBar).actions, []);
          assert.deepEqual(reconcileReleasedButtons(teardown.owners, 31).actions, []);
        }
      }
    }
  }
});
