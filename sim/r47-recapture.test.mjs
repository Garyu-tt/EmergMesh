import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

// Ordered snapshots from the same pointer/session: after a recovered release,
// a new explicit down may acquire a different owner. Duplicate downs cannot
// move that owner. Other held buttons retain ownership until cancellation.
test('recovered release permits recapture without leaking ownership', () => {
  const values = [null, 'bar', 'guest'];
  const bits = [1, 4, 2, 8, 16];
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(Array.from({length: 5}, (_, i) => values[Math.floor(state / 3 ** i) % 3]));
    for (let button = 0; button < 5; button++) for (const overBar of [false, true]) {
      const target = overBar ? 'bar' : 'guest';
      const released = reconcileReleasedButtons(owners, 31 ^ bits[button]);
      const expected = owners.slice();
      expected[button] = null;
      assert.deepEqual(released.owners, expected);
      assert.deepEqual(released.actions, owners[button] === null ? [] : [{button, target: owners[button], event: 'up'}]);
      const pressed = routeButtons(Object.freeze(released.owners), 'down', button, overBar);
      expected[button] = target;
      assert.deepEqual(pressed, {owners: expected, actions: [{button, target, event: 'down'}]});
      const duplicate = routeButtons(Object.freeze(pressed.owners), 'down', button, !overBar);
      assert.deepEqual(duplicate, {owners: expected, actions: []});
      const snapshot = reconcileReleasedButtons(Object.freeze(duplicate.owners), 31);
      assert.deepEqual(snapshot, {owners: expected, actions: []});
      const up = routeButtons(Object.freeze(snapshot.owners), 'up', button, !overBar);
      expected[button] = null;
      assert.deepEqual(up, {owners: expected, actions: [{button, target, event: 'up'}]});
      const cancel = routeButtons(Object.freeze(up.owners), 'cancel-all', null, !overBar);
      assert.deepEqual(cancel, {owners: Array(5).fill(null), actions: expected.flatMap((owner, i) => owner === null ? [] : [{button: i, target: owner, event: 'up'}])});
    }
  }
});
