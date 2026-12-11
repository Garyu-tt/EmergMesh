import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButton} from './r47-pointer-ownership.mjs';

// Model caller-owned state only; native capture and teardown remain untested.
test('interleaved captures survive overlay movement and release independently', () => {
  for (const firstOverBar of [false, true]) {
    for (const terminal of ['up', 'cancel']) {
      const owners = [null, null];
      const actions = [];
      const first = firstOverBar ? 'bar' : 'guest';
      const second = firstOverBar ? 'guest' : 'bar';
      function send(button, event, overBar) {
        const result = routeButton(owners[button], event, overBar);
        owners[button] = result.owner;
        if (result.event !== null) actions.push([button, result.target, result.event]);
      }
      send(0, 'down', firstOverBar);
      send(1, 'down', !firstOverBar);
      send(0, 'down', !firstOverBar);
      send(0, terminal, !firstOverBar);
      assert.deepEqual(owners, [null, second]);
      send(0, 'up', firstOverBar);
      send(1, 'cancel', firstOverBar);
      send(1, 'cancel', !firstOverBar);
      assert.deepEqual(owners, [null, null]);
      send(0, 'down', !firstOverBar);
      send(0, 'up', firstOverBar);
      assert.deepEqual(owners, [null, null]);
      assert.deepEqual(actions, [[0, first, 'down'], [1, second, 'down'],
        [0, first, 'up'], [1, second, 'up'], [0, second, 'down'], [0, second, 'up']]);
    }
  }
});
