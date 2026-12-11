import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

test('snapshot, late up, new press and cancellation retain original ownership', () => {
  const empty = [null, null, null, null, null];
  for (const overBar of [false, true]) {
    const first = overBar ? 'bar' : 'guest';
    const second = overBar ? 'guest' : 'bar';
    let state = routeButtons(empty, 'down', 1, overBar);
    assert.deepEqual(state, {owners: [null, first, null, null, null],
      actions: [{button: 1, target: first, event: 'down'}]});
    state = routeButtons(state.owners, 'down', 2, !overBar);
    assert.deepEqual(state, {owners: [null, first, second, null, null],
      actions: [{button: 2, target: second, event: 'down'}]});
    // DOM buttons=2 means secondary/right is held; middle is gone.
    // The additional primary bit has no owner and must not create a press.
    state = reconcileReleasedButtons(state.owners, 3);
    assert.deepEqual(state, {owners: [null, null, second, null, null],
      actions: [{button: 1, target: first, event: 'up'}]});
    state = routeButtons(state.owners, 'up', 1, !overBar);
    assert.deepEqual(state, {owners: [null, null, second, null, null], actions: []});
    state = routeButtons(state.owners, 'down', 1, !overBar);
    assert.deepEqual(state, {owners: [null, second, second, null, null],
      actions: [{button: 1, target: second, event: 'down'}]});
    state = routeButtons(state.owners, 'cancel-all', null, overBar);
    assert.deepEqual(state, {owners: empty, actions: [
      {button: 1, target: second, event: 'up'}, {button: 2, target: second, event: 'up'}]});
    assert.deepEqual(reconcileReleasedButtons(state.owners, 6), {owners: empty, actions: []});
    assert.deepEqual(routeButtons(state.owners, 'cancel-all', null, !overBar), {owners: empty, actions: []});
  }
});
