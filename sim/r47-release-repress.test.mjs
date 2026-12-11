import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

// Synthetic same-session snapshots only. Native delivery and freshness are
// outside this contract. A genuine down may recapture a released button.
test('snapshot releases in order before a real press recaptures ownership', () => {
  const values = [null, 'bar', 'guest'];
  const bits = [1, 4, 2, 8, 16];
  const releases = (owners, mask) => owners.flatMap((target, button) =>
    target !== null && !(mask & bits[button]) ? [{button, target, event: 'up'}] : []);
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(Array.from({length: 5}, (_, i) => values[Math.floor(state / 3 ** i) % 3]));
    for (let mask = 0; mask < 32; mask++) {
      const first = reconcileReleasedButtons(owners, mask);
      const surviving = owners.map((owner, i) => mask & bits[i] ? owner : null);
      assert.deepEqual(first, {owners: surviving, actions: releases(owners, mask)});
      Object.freeze(first.owners);
      for (let button = 0; button < 5; button++) {
        if (mask & bits[button]) continue;
        for (const overBar of [false, true]) {
          const target = overBar ? 'bar' : 'guest';
          const pressed = routeButtons(first.owners, 'down', button, overBar);
          const recaptured = surviving.slice();
          recaptured[button] = target;
          assert.deepEqual(pressed, {owners: recaptured, actions: [{button, target, event: 'down'}]});
          Object.freeze(pressed.owners);
          const held = reconcileReleasedButtons(pressed.owners, mask | bits[button]);
          assert.deepEqual(held, {owners: recaptured, actions: []});
          Object.freeze(held.owners);
          const released = reconcileReleasedButtons(held.owners, mask);
          assert.deepEqual(released, {owners: surviving, actions: [{button, target, event: 'up'}]});
          Object.freeze(released.owners);
          assert.deepEqual(routeButtons(released.owners, 'cancel-all', null, !overBar),
            {owners: Array(5).fill(null), actions: releases(surviving, 0)});
        }
      }
    }
  }
});
