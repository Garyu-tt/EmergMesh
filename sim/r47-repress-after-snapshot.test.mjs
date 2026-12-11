import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

// Same pointer/session, ordered events: a snapshot releases old ownership;
// only a new explicit down can acquire it again. No native adapter claim.
test('snapshot release followed by explicit down acquires the new owner', () => {
  const bits = [1, 4, 2, 8, 16];
  const values = [null, 'bar', 'guest'];
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(Array.from({length: 5}, (_, i) => values[Math.floor(state / 3 ** i) % 3]));
    for (let button = 0; button < 5; button++) {
      if (owners[button] === null) continue;
      const mask = 31 ^ bits[button];
      const released = reconcileReleasedButtons(owners, mask);
      const absent = owners.slice();
      absent[button] = null;
      assert.deepEqual(released, {owners: absent, actions: [{button, target: owners[button], event: 'up'}]});
      const held = reconcileReleasedButtons(Object.freeze(released.owners), 31);
      assert.deepEqual(held, {owners: absent, actions: []});
      for (const overBar of [false, true]) {
        const target = overBar ? 'bar' : 'guest';
        const expected = absent.slice();
        expected[button] = target;
        const down = routeButtons(Object.freeze(held.owners), 'down', button, overBar);
        assert.deepEqual(down, {owners: expected, actions: [{button, target, event: 'down'}]});
        assert.deepEqual(routeButtons(Object.freeze(down.owners), 'down', button, !overBar), {owners: expected, actions: []});
        const up = reconcileReleasedButtons(down.owners, mask);
        assert.deepEqual(up, {owners: absent, actions: [{button, target, event: 'up'}]});
        assert.deepEqual(routeButtons(up.owners, 'cancel-all', null, !overBar), {
          owners: Array(5).fill(null),
          actions: absent.flatMap((owner, i) => owner === null ? [] : [{button: i, target: owner, event: 'up'}])
        });
      }
    }
  }
});
