import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeMouseSnapshot} from './r47-mouse-snapshot.mjs';
import {routeButtons} from './r47-multi-button.mjs';

test('every coherent DOM mouse snapshot preserves press ownership; ambiguous edges refuse', () => {
  const mapping = [1, 4, 2, 8, 16], values = [null, 'bar', 'guest'];
  for (let state = 0; state < 243; state++) {
    const owners = Object.freeze(mapping.map((_, i) => values[Math.floor(state / 3 ** i) % 3]));
    for (let buttons = 0; buttons < 32; buttons++) for (const overBar of [false, true]) {
      const edges = mapping.map((bit, i) => ({i, down: (buttons & bit) !== 0}))
        .filter(({i, down}) => down !== (owners[i] !== null));
      if (edges.length > 1) {
        assert.throws(() => routeMouseSnapshot(owners, buttons, overBar), RangeError);
      } else {
        const next = [...owners], actions = [];
        for (const {i, down} of edges) {
          const target = down ? (overBar ? 'bar' : 'guest') : owners[i];
          actions.push({button: i, target, event: down ? 'down' : 'up'});
          next[i] = down ? target : null;
        }
        const result = routeMouseSnapshot(owners, buttons, overBar);
        assert.deepEqual(result, {owners: next, actions});
        assert.notEqual(result.owners, owners);
      }
    }
  }
});

test('chorded middle/right buttons retain original targets across overlay movement', () => {
  let owners = Array(5).fill(null);
  for (const [mask, overBar, expected] of [
    [4, false, [{button: 1, target: 'guest', event: 'down'}]],
    [6, true, [{button: 2, target: 'bar', event: 'down'}]],
    [2, true, [{button: 1, target: 'guest', event: 'up'}]],
    [2, false, []],
  ]) {
    const result = routeMouseSnapshot(owners, mask, overBar);
    assert.deepEqual(result.actions, expected);
    owners = result.owners;
  }
  assert.deepEqual(routeButtons(owners, 'cancel-all', null, false), {
    owners: Array(5).fill(null), actions: [{button: 2, target: 'bar', event: 'up'}],
  });
});

test('invalid mouse snapshots never coerce masks or ownership', () => {
  const empty = Array(5).fill(null);
  for (const mask of [-1, 32, 2 ** 32, 1.5, NaN, Infinity, '1', null, true]) {
    assert.throws(() => routeMouseSnapshot(empty, mask, false), TypeError);
  }
  for (const owners of [null, [], Array(5), [null, null, null, null, 'other']]) {
    assert.throws(() => routeMouseSnapshot(owners, 0, false), TypeError);
  }
  assert.throws(() => routeMouseSnapshot(empty, 0, 0), TypeError);
});
