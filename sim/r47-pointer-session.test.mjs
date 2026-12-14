import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPointerSession, advancePointerSession, closePointerSession} from './r47-pointer-session.mjs';

const event = (token, pointerId, sequence, kind, fields = {}) => ({token, pointerId, sequence, kind, ...fields});
const button = (token, pointerId, seq, kind, index, overBar) => event(token, pointerId, seq, kind, {button: index, overBar});
const snapshot = (token, pointerId, seq, mask) => event(token, pointerId, seq, 'snapshot', {mask});

test('foreign and stale events cannot release or acquire current owners', () => {
  for (let i = 0; i < 5; i++) for (const overBar of [false, true]) {
    const target = overBar ? 'bar' : 'guest';
    const s = createPointerSession('new', 7);
    const pressed = advancePointerSession(s, button('new', 7, 10, 'down', i, overBar));
    assert.deepEqual(pressed.actions, [{button: i, target, event: 'down'}]);
    for (const e of [snapshot('old', 7, 100, 0), snapshot('new', 8, 100, 0),
      snapshot('new', 7, 9, 0), snapshot('new', 7, 10, 0),
      button('old', 7, 101, 'down', (i+1)%5, !overBar), button('new', 7, 9, 'up', i, !overBar)]) {
      const ignored = advancePointerSession(pressed.state, e);
      assert.equal(ignored.state, pressed.state);
      assert.deepEqual(ignored.actions, []);
    }
    const released = advancePointerSession(pressed.state, snapshot('new', 7, 11, 0));
    assert.deepEqual(released.actions, [{button: i, target, event: 'up'}]);
    assert.deepEqual(released.state.owners, Array(5).fill(null));
    assert.deepEqual(advancePointerSession(released.state, snapshot('new', 7, 12, 31)).actions, []);
    assert.equal(s.lastSequence, -1);
    assert.equal(pressed.state.lastSequence, 10);
  }
});

test('teardown releases both original owners and closes only its incarnation', () => {
  let s = createPointerSession('old', 7);
  s = advancePointerSession(s, button('old', 7, 0, 'down', 0, true)).state;
  s = advancePointerSession(s, button('old', 7, 1, 'down', 2, false)).state;
  const closed = advancePointerSession(s, button('old', 7, 2, 'cancel-all', null, false));
  assert.deepEqual(closed.actions, [{button: 0, target: 'bar', event: 'up'}, {button: 2, target: 'guest', event: 'up'}]);
  assert.equal(closed.state.closed, true);
  assert.deepEqual(closed.state.owners, Array(5).fill(null));
  assert.equal(advancePointerSession(closed.state, button('old', 7, 3, 'down', 0, false)).state, closed.state);
  const fresh = createPointerSession('new', 7);
  assert.equal(advancePointerSession(fresh, button('old', 7, 3, 'cancel-all', null, false)).state, fresh);
  assert.deepEqual(advancePointerSession(fresh, button('new', 7, 0, 'down', 0, false)).actions, [{button: 0, target: 'guest', event: 'down'}]);
});

test('invalid stamps and invalid matching events do not advance state', () => {
  const s = createPointerSession('new', 7);
  for (const sequence of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER+1, '1']) {
    assert.throws(() => advancePointerSession(s, snapshot('new', 7, sequence, 0)), TypeError);
  }
  assert.throws(() => advancePointerSession(s, snapshot('new', 7, 0, 32)), TypeError);
  assert.throws(() => advancePointerSession(s, button('new', 7, 0, 'down', 5, true)), TypeError);
  assert.equal(s.lastSequence, -1);
  assert.deepEqual(advancePointerSession(s, snapshot('new', 7, 0, 0)).actions, []);
});

test('local teardown is incarnation-bound and does not require a next sequence', () => {
  const owners = [null, 'bar', 'guest'];
  for (let mask = 0; mask < 243; mask++) {
    const expected = Array.from({length: 5}, (_, i) => owners[Math.floor(mask / 3**i) % 3]);
    let state = createPointerSession('active', 7);
    for (const [i, owner] of expected.entries()) {
      if (owner !== null) state = advancePointerSession(state, button('active', 7, i, 'down', i, owner === 'bar')).state;
    }
    state = advancePointerSession(state, snapshot('active', 7, Number.MAX_SAFE_INTEGER, 31)).state;
    assert.throws(() => advancePointerSession(state, button('active', 7, Number.MAX_SAFE_INTEGER + 1, 'cancel-all', null, false)), TypeError);
    for (const [token, pointerId] of [['old', 7], ['active', 8]]) {
      const ignored = closePointerSession(state, token, pointerId);
      assert.equal(ignored.state, state);
      assert.deepEqual(ignored.actions, []);
    }
    const result = closePointerSession(state, 'active', 7);
    assert.deepEqual(result.actions, expected.flatMap((target, button) => target === null ? [] : [{button, target, event: 'up'}]));
    assert.deepEqual(result.state.owners, Array(5).fill(null));
    assert.equal(result.state.lastSequence, Number.MAX_SAFE_INTEGER);
    assert.equal(result.state.closed, true);
    assert.ok(Object.isFrozen(result.state) && Object.isFrozen(result.state.owners));
    assert.deepEqual(state.owners, expected);
    assert.equal(state.closed, false);
    const repeated = closePointerSession(result.state, 'active', 7);
    assert.equal(repeated.state, result.state);
    assert.deepEqual(repeated.actions, []);
    const delayed = advancePointerSession(result.state, button('active', 7, Number.MAX_SAFE_INTEGER, 'down', 0, false));
    assert.equal(delayed.state, result.state);
    assert.deepEqual(delayed.actions, []);
  }
});

test('empty incarnation stamps are malformed even when stale or closed', () => {
  const initial = createPointerSession('active', 7);
  const held = advancePointerSession(initial, {token: 'active', pointerId: 7, sequence: 2, kind: 'down', button: 0, overBar: false}).state;
  const closed = closePointerSession(held, 'active', 7).state;
  for (const state of [initial, held, closed]) for (const sequence of [0, 2, 3]) {
    const malformed = {token: '', pointerId: 7, sequence, kind: 'snapshot', mask: 0};
    assert.throws(() => advancePointerSession(state, malformed), /invalid pointer event stamp/);
    const foreign = advancePointerSession(state, {...malformed, token: 'foreign'});
    assert.equal(foreign.state, state);
    assert.deepEqual(foreign.actions, []);
  }
  const retry = advancePointerSession(held, {token: 'active', pointerId: 7, sequence: 3, kind: 'snapshot', mask: 0});
  assert.deepEqual(retry.actions, [{button: 0, target: 'guest', event: 'up'}]);
  assert.equal(retry.state.lastSequence, 3);
  assert.equal(held.lastSequence, 2);
});

test('queued cancellation rejects malformed fresh payloads without consuming the final sequence', () => {
  const sequence = Number.MAX_SAFE_INTEGER;
  const values = [null, 'bar', 'guest'];
  for (let code = 0; code < 243; code++) {
    const owners = Array.from({length: 5}, (_, i) => values[Math.floor(code / 3**i) % 3]);
    let state = createPointerSession('current', 7);
    for (const [button, owner] of owners.entries()) {
      if (owner !== null) state = advancePointerSession(state, {token: 'current', pointerId: 7, sequence: button, kind: 'down', button, overBar: owner === 'bar'}).state;
    }
    state = advancePointerSession(state, {token: 'current', pointerId: 7, sequence: sequence - 1, kind: 'snapshot', mask: 31}).state;
    const cancel = {token: 'current', pointerId: 7, sequence, kind: 'cancel-all', button: null, overBar: false};
    for (const malformed of [{button: 0}, {button: undefined}, {overBar: null}, {kind: 'invalid'}]) {
      assert.throws(() => advancePointerSession(state, {...cancel, ...malformed}), TypeError);
      assert.equal(state.lastSequence, sequence - 1);
      assert.deepEqual(state.owners, owners);
      assert.equal(state.closed, false);
    }
    for (const stale of [{token: 'old'}, {pointerId: 8}, {sequence: sequence - 1}]) {
      const ignored = advancePointerSession(state, {...cancel, button: 0, ...stale});
      assert.equal(ignored.state, state);
      assert.deepEqual(ignored.actions, []);
    }
    const closed = advancePointerSession(state, cancel);
    assert.deepEqual(closed.actions, owners.flatMap((target, button) => target === null ? [] : [{button, target, event: 'up'}]));
    assert.deepEqual(closed.state.owners, Array(5).fill(null));
    assert.equal(closed.state.lastSequence, sequence);
    assert.equal(closed.state.closed, true);
    assert.ok(Object.isFrozen(closed.state) && Object.isFrozen(closed.state.owners));
    assert.deepEqual(state.owners, owners);
    assert.equal(state.closed, false);
    const repeated = advancePointerSession(closed.state, cancel);
    assert.equal(repeated.state, closed.state);
    assert.deepEqual(repeated.actions, []);
    const local = closePointerSession(closed.state, 'current', 7);
    assert.equal(local.state, closed.state);
    assert.deepEqual(local.actions, []);
  }
});

test('reacquisition after a snapshot fences delayed release and press events', () => {
  const bits = [1, 4, 2, 8, 16];
  for (let i = 0; i < 5; i++) for (const firstBar of [false, true]) {
    for (let mask = 0; mask < 32; mask++) {
      if (mask & bits[i]) continue;
      const first = firstBar ? 'bar' : 'guest';
      const second = firstBar ? 'guest' : 'bar';
      const e = (sequence, kind, fields) => ({token: 'active', pointerId: 7, sequence, kind, ...fields});
      let state = createPointerSession('active', 7);
      state = advancePointerSession(state, e(1, 'down', {button: i, overBar: firstBar})).state;
      const recovered = advancePointerSession(state, e(3, 'snapshot', {mask}));
      assert.deepEqual(recovered.actions, [{button: i, target: first, event: 'up'}]);
      assert.deepEqual(recovered.state.owners, Array(5).fill(null));
      const reacquired = advancePointerSession(recovered.state, e(4, 'down', {button: i, overBar: !firstBar}));
      assert.deepEqual(reacquired.actions, [{button: i, target: second, event: 'down'}]);
      for (const delayed of [e(2, 'up', {button: i, overBar: firstBar}), e(3, 'snapshot', {mask}), e(1, 'down', {button: (i+1)%5, overBar: firstBar})]) {
        const ignored = advancePointerSession(reacquired.state, delayed);
        assert.equal(ignored.state, reacquired.state);
        assert.deepEqual(ignored.actions, []);
      }
      assert.equal(reacquired.state.lastSequence, 4);
      const released = advancePointerSession(reacquired.state, e(5, 'up', {button: i, overBar: firstBar}));
      assert.deepEqual(released.actions, [{button: i, target: second, event: 'up'}]);
      assert.deepEqual(released.state.owners, Array(5).fill(null));
      assert.deepEqual(closePointerSession(released.state, 'active', 7).actions, []);
      assert.equal(state.owners[i], first);
      assert.equal(reacquired.state.owners[i], second);
    }
  }
});

test('mixed owner snapshot recovery and reacquisition preserves each independent capture', () => {
  const values = [null, 'bar', 'guest'], bits = [1, 4, 2, 8, 16];
  const e = (sequence, kind, fields) => ({token: 'active', pointerId: 7, sequence, kind, ...fields});
  for (let code = 0; code < 243; code++) for (let mask = 0; mask < 32; mask++) {
    const original = Array.from({length: 5}, (_, i) => values[Math.floor(code / 3**i) % 3]);
    let state = createPointerSession('active', 7);
    for (const [button, owner] of original.entries()) if (owner !== null) {
      state = advancePointerSession(state, e(button, 'down', {button, overBar: owner === 'bar'})).state;
    }
    const recovered = advancePointerSession(state, e(10, 'snapshot', {mask}));
    const expected = original.map((owner, i) => mask & bits[i] ? owner : null);
    assert.deepEqual(recovered.actions, original.flatMap((target, button) =>
      target !== null && !(mask & bits[button]) ? [{button, target, event: 'up'}] : []));
    assert.deepEqual(recovered.state.owners, expected);
    let current = recovered.state;
    for (const [button, owner] of original.entries()) if (owner !== null && expected[button] === null) {
      const target = owner === 'bar' ? 'guest' : 'bar';
      const next = advancePointerSession(current, e(11 + button, 'down', {button, overBar: target === 'bar'}));
      assert.deepEqual(next.actions, [{button, target, event: 'down'}]);
      expected[button] = target;
      current = next.state;
    }
    assert.deepEqual(current.owners, expected);
    for (const stale of [e(10, 'snapshot', {mask: 0}), ...bits.map((_, button) => e(button, 'up', {button, overBar: false}))]) {
      const ignored = advancePointerSession(current, stale);
      assert.equal(ignored.state, current);
      assert.deepEqual(ignored.actions, []);
    }
    const closed = closePointerSession(current, 'active', 7);
    assert.deepEqual(closed.actions, expected.flatMap((target, button) => target === null ? [] : [{button, target, event: 'up'}]));
    assert.deepEqual(closed.state.owners, Array(5).fill(null));
    assert.deepEqual(state.owners, original);
    assert.deepEqual(current.owners, expected);
  }
});

test('accepted no-op pointer events still fence earlier captured transitions', () => {
  const values = [null, 'bar', 'guest'];
  const e = (sequence, kind, fields) => ({token: 'active', pointerId: 7, sequence, kind, ...fields});
  for (let code = 0; code < 243; code++) {
    const owners = Array.from({length: 5}, (_, i) => values[Math.floor(code / 3**i) % 3]);
    let initial = createPointerSession('active', 7);
    for (const [button, owner] of owners.entries()) if (owner !== null) {
      initial = advancePointerSession(initial, e(button, 'down', {button, overBar: owner === 'bar'})).state;
    }
    const noops = [e(10, 'snapshot', {mask: 31}), ...owners.map((owner, button) =>
      e(10, owner === null ? 'up' : 'down', {button, overBar: owner !== 'bar'}))];
    for (const noop of noops) {
      const accepted = advancePointerSession(initial, noop);
      assert.deepEqual(accepted.actions, []);
      assert.deepEqual(accepted.state.owners, owners);
      assert.equal(accepted.state.lastSequence, 10);
      assert.equal(accepted.state.closed, false);
      for (const [button, owner] of owners.entries()) {
        const fields = {button, overBar: owner !== 'bar'};
        const kind = owner === null ? 'down' : 'up';
        for (const sequence of [9, 10]) {
          const ignored = advancePointerSession(accepted.state, e(sequence, kind, fields));
          assert.equal(ignored.state, accepted.state);
          assert.deepEqual(ignored.actions, []);
        }
        const fresh = advancePointerSession(accepted.state, e(11, kind, fields));
        const target = owner === null ? 'bar' : owner;
        assert.deepEqual(fresh.actions, [{button, target, event: kind}]);
        const expected = owners.slice();
        expected[button] = owner === null ? target : null;
        assert.deepEqual(fresh.state.owners, expected);
        assert.equal(fresh.state.lastSequence, 11);
      }
      assert.deepEqual(accepted.state.owners, owners);
    }
    assert.deepEqual(initial.owners, owners);
  }
});

test('replacement incarnation resets sequence without accepting delayed old input', () => {
  const values = [null, 'bar', 'guest'];
  const stamp = (token, sequence, kind, fields = {}) => ({token, pointerId: 7, sequence, kind, ...fields});
  for (let code = 0; code < 243; code++) {
    const owners = Array.from({length: 5}, (_, i) => values[Math.floor(code / 3**i) % 3]);
    let old = createPointerSession('old', 7);
    for (const [button, owner] of owners.entries()) if (owner !== null) {
      old = advancePointerSession(old, stamp('old', button, 'down', {button, overBar: owner === 'bar'})).state;
    }
    old = advancePointerSession(old, stamp('old', Number.MAX_SAFE_INTEGER, 'snapshot', {mask: 31})).state;
    const closed = closePointerSession(old, 'old', 7);
    assert.deepEqual(closed.actions, owners.flatMap((target, button) =>
      target === null ? [] : [{button, target, event: 'up'}]));
    assert.equal(closed.state.closed, true);
    let current = createPointerSession('replacement', 7);
    assert.equal(current.lastSequence, -1);
    assert.deepEqual(current.owners, Array(5).fill(null));
    for (const [button, previous] of owners.entries()) {
      const target = previous === 'bar' ? 'guest' : 'bar';
      const next = advancePointerSession(current, stamp('replacement', button, 'down', {button, overBar: target === 'bar'}));
      assert.deepEqual(next.actions, [{button, target, event: 'down'}]);
      current = next.state;
    }
    for (const stale of [
      stamp('old', Number.MAX_SAFE_INTEGER, 'snapshot', {mask: 0}),
      stamp('old', Number.MAX_SAFE_INTEGER, 'cancel-all', {button: null, overBar: false}),
      ...owners.map((_, button) => stamp('old', Number.MAX_SAFE_INTEGER, 'up', {button, overBar: false}))
    ]) {
      const ignored = advancePointerSession(current, stale);
      assert.equal(ignored.state, current);
      assert.deepEqual(ignored.actions, []);
    }
    const oldClose = closePointerSession(current, 'old', 7);
    assert.equal(oldClose.state, current);
    assert.deepEqual(oldClose.actions, []);
    const released = advancePointerSession(current, stamp('replacement', 5, 'snapshot', {mask: 0}));
    assert.deepEqual(released.actions, owners.map((previous, button) =>
      ({button, target: previous === 'bar' ? 'guest' : 'bar', event: 'up'})));
    assert.deepEqual(released.state.owners, Array(5).fill(null));
    assert.equal(released.state.lastSequence, 5);
    assert.equal(released.state.closed, false);
    assert.deepEqual(old.owners, owners);
  }
});

test('simultaneous pointers sharing an incarnation cannot cross-release ownership', () => {
  const values = [null, 'bar', 'guest'];
  const stamp = (pointerId, sequence, kind, fields = {}) =>
    ({token: 'shared', pointerId, sequence, kind, ...fields});
  const release = owners => owners.flatMap((target, button) =>
    target === null ? [] : [{button, target, event: 'up'}]);
  for (let code = 0; code < 243; code++) {
    const left = Array.from({length: 5}, (_, i) => values[Math.floor(code / 3**i) % 3]);
    const right = left.map(owner => values[(values.indexOf(owner) + 1) % 3]);
    let a = createPointerSession('shared', 7);
    let b = createPointerSession('shared', 8);
    for (const [id, expected] of [[7, left], [8, right]]) {
      let state = id === 7 ? a : b;
      for (const [button, owner] of expected.entries()) if (owner !== null) {
        state = advancePointerSession(state, stamp(id, button, 'down',
          {button, overBar: owner === 'bar'})).state;
      }
      if (id === 7) a = state; else b = state;
    }
    // A high sequence from another pointer must not change either ownership
    // or sequence, even when the connection token matches.
    for (const [state, other] of [[a, 8], [b, 7]]) {
      for (const event of [stamp(other, 100, 'snapshot', {mask: 0}),
        stamp(other, 101, 'cancel-all', {button: null, overBar: false}),
        stamp(other, 102, 'down', {button: 0, overBar: true})]) {
        const ignored = advancePointerSession(state, event);
        assert.equal(ignored.state, state);
        assert.deepEqual(ignored.actions, []);
      }
      const ignoredClose = closePointerSession(state, 'shared', other);
      assert.equal(ignoredClose.state, state);
      assert.deepEqual(ignoredClose.actions, []);
    }
    const closed = closePointerSession(a, 'shared', 7);
    assert.deepEqual(closed.actions, release(left));
    assert.equal(closed.state.closed, true);
    assert.deepEqual(closed.state.owners, Array(5).fill(null));
    assert.deepEqual(b.owners, right);
    const recovered = advancePointerSession(b, stamp(8, 5, 'snapshot', {mask: 0}));
    assert.deepEqual(recovered.actions, release(right));
    assert.equal(recovered.state.lastSequence, 5);
    assert.equal(recovered.state.closed, false);
    assert.deepEqual(recovered.state.owners, Array(5).fill(null));
    assert.deepEqual(a.owners, left);
    assert.deepEqual(b.owners, right);
  }
});

test('pointer identifier validation precedes stale and closed filtering', () => {
  const invalid = [undefined, null, true, '7', 0.5, NaN, Infinity, -Infinity,
    Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, 7n, {}];
  const stamp = (pointerId, sequence, token = 'active') =>
    ({token, pointerId, sequence, kind: 'snapshot', mask: 0});
  const initial = createPointerSession('active', 7);
  const held = advancePointerSession(initial, {token: 'active', pointerId: 7,
    sequence: 2, kind: 'down', button: 0, overBar: true}).state;
  const closed = closePointerSession(held, 'active', 7).state;
  for (const id of invalid) {
    assert.throws(() => createPointerSession('active', id), TypeError);
    for (const state of [initial, held, closed]) {
      for (const token of ['active', 'foreign']) {
        assert.throws(() => closePointerSession(state, token, id), TypeError);
        for (const sequence of [0, 2, 3]) {
          assert.throws(() => advancePointerSession(state, stamp(id, sequence, token)), TypeError);
        }
      }
    }
  }
  for (const id of [Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER]) {
    const start = createPointerSession('active', id);
    const press = advancePointerSession(start, {token: 'active', pointerId: id,
      sequence: 0, kind: 'down', button: 4, overBar: false});
    const end = closePointerSession(press.state, 'active', id);
    assert.deepEqual(press.actions, [{button: 4, target: 'guest', event: 'down'}]);
    assert.deepEqual(end.actions, [{button: 4, target: 'guest', event: 'up'}]);
    assert.equal(end.state.pointerId, id);
  }
  assert.equal(held.lastSequence, 2);
  assert.deepEqual(held.owners, ['bar', null, null, null, null]);
  assert.deepEqual(advancePointerSession(held, stamp(7, 3)).actions,
    [{button: 0, target: 'bar', event: 'up'}]);
});

test('malformed sequence stamps are refused before lifecycle and ownership filtering', () => {
  const invalid = [undefined, null, false, '3', -1, 0.5, NaN, Infinity, -Infinity,
    Number.MAX_SAFE_INTEGER + 1, 3n, {}, Symbol('sequence')];
  const initial = createPointerSession('active', 7);
  const held = advancePointerSession(initial, {token: 'active', pointerId: 7,
    sequence: 2, kind: 'down', button: 1, overBar: false}).state;
  const closed = closePointerSession(held, 'active', 7).state;
  const exhausted = advancePointerSession(held, {token: 'active', pointerId: 7,
    sequence: Number.MAX_SAFE_INTEGER, kind: 'snapshot', mask: 31}).state;
  for (const state of [initial, held, closed, exhausted]) {
    for (const token of ['active', 'foreign']) for (const pointerId of [7, 8]) {
      for (const sequence of invalid) {
        assert.throws(() => advancePointerSession(state, {token, pointerId, sequence,
          kind: 'snapshot', mask: 0}), /invalid pointer event stamp/);
      }
    }
  }
  assert.equal(initial.lastSequence, -1);
  assert.equal(held.lastSequence, 2);
  assert.deepEqual(held.owners, [null, 'guest', null, null, null]);
  assert.equal(closed.closed, true);
  assert.equal(exhausted.lastSequence, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(exhausted.owners, held.owners);
  const retry = advancePointerSession(held, {token: 'active', pointerId: 7,
    sequence: 3, kind: 'snapshot', mask: 0});
  assert.deepEqual(retry.actions, [{button: 1, target: 'guest', event: 'up'}]);
  assert.equal(retry.state.lastSequence, 3);
  assert.deepEqual(closePointerSession(exhausted, 'active', 7).actions,
    [{button: 1, target: 'guest', event: 'up'}]);
});

test('published pointer states remain immutable and detached from returned actions', () => {
  for (let encoded = 0; encoded < 243; encoded++) {
    const expected = Array.from({length: 5}, (_, i) => [null, 'bar', 'guest'][Math.floor(encoded / 3 ** i) % 3]);
    const history = [];
    let state = createPointerSession('immutable', 7);
    for (let i = 0; i < 5; i++) {
      history.push([state, [...state.owners], state.lastSequence]);
      if (expected[i] === null) continue;
      const pressed = advancePointerSession(state, {token: 'immutable', pointerId: 7,
        sequence: i, kind: 'down', button: i, overBar: expected[i] === 'bar'});
      pressed.actions[0].target = 'changed by caller';
      pressed.actions.length = 0;
      state = pressed.state;
    }
    history.push([state, [...expected], state.lastSequence]);
    const released = advancePointerSession(state, {token: 'immutable', pointerId: 7,
      sequence: 5, kind: 'snapshot', mask: 0});
    const closed = closePointerSession(state, 'immutable', 7);
    assert.deepEqual(released.actions, closed.actions);
    if (released.actions.length) released.actions[0].target = 'changed by caller';
    assert.deepEqual(closed.actions, expected.flatMap((target, button) => target === null ? [] : [{button, target, event: 'up'}]));
    for (const [saved, owners, sequence] of [...history, [released.state, Array(5).fill(null), 5],
      [closed.state, Array(5).fill(null), state.lastSequence]]) {
      assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.owners));
      assert.throws(() => { saved.lastSequence = 100; }, TypeError);
      assert.throws(() => { saved.owners[0] = 'guest'; }, TypeError);
      assert.deepEqual(saved.owners, owners);
      assert.equal(saved.lastSequence, sequence);
    }
  }
});

test('pointer events use inert own fields without invoking getters or proxies', () => {
  const base = {token:'active', pointerId:7, sequence:0, kind:'down', button:0, overBar:false};
  const initial = createPointerSession('active',7);
  for (const field of Object.keys(base)) {
    let calls = 0;
    const event = {...base};
    Object.defineProperty(event,field,{get(){calls++; return base[field];}});
    assert.throws(()=>advancePointerSession(initial,event),TypeError);
    assert.equal(calls,0);
    assert.deepEqual(initial.owners,Array(5).fill(null));
  }
  let calls = 0;
  const proxy = new Proxy(base,{get(){calls++; throw Error('trap');},getOwnPropertyDescriptor(){calls++; throw Error('trap');}});
  assert.throws(()=>advancePointerSession(initial,proxy),TypeError);
  assert.equal(calls,0);
  const revoked = Proxy.revocable(base,{}); revoked.revoke();
  assert.throws(()=>advancePointerSession(initial,revoked.proxy),TypeError);
  assert.throws(()=>advancePointerSession(initial,Object.create(base)),TypeError);
  const state = advancePointerSession(initial,Object.freeze({...base})).state;
  const stale = {...base, get kind(){throw Error('stale payload read');}};
  assert.deepEqual(advancePointerSession(state,stale),{state,actions:[]});
  const snapshot = {...base,sequence:1,kind:'snapshot',get mask(){throw Error('mask getter');}};
  assert.throws(()=>advancePointerSession(state,snapshot),TypeError);
  const plain = Object.assign(Object.create(null),{token:'active',pointerId:7,sequence:1,kind:'snapshot',mask:0});
  const released = advancePointerSession(state,plain);
  assert.deepEqual(released.actions,[{button:0,target:'guest',event:'up'}]);
  assert.deepEqual(closePointerSession(state,'active',7).actions,released.actions);
});

test('inert payload refusal and fencing preserve every ownership state', () => {
  const stamp = {token:'active', pointerId:7, sequence:10};
  for (let code = 0; code < 243; code++) {
    let state = createPointerSession('active', 7);
    for (let button = 0; button < 5; button++) {
      const owner = Math.floor(code / 3**button) % 3;
      if (owner) state = advancePointerSession(state, {...stamp, sequence:button, kind:'down', button, overBar:owner===1}).state;
    }
    state = advancePointerSession(state, {...stamp, sequence:9, kind:'snapshot', mask:31}).state;
    const owners = [...state.owners];
    const closed = closePointerSession(state, 'active', 7).state;
    let calls = 0;
    const poisoned = (fields, key) => Object.defineProperty({...fields}, key, {get(){calls++; throw Error('payload getter');}});
    const activeEvents = [
      [{...stamp, kind:'snapshot', mask:0}, 'kind'],
      [{...stamp, kind:'snapshot', mask:0}, 'mask'],
      [{...stamp, kind:'down', button:0, overBar:false}, 'button'],
      [{...stamp, kind:'up', button:0, overBar:false}, 'overBar'],
      [{...stamp, kind:'cancel-all', button:null, overBar:false}, 'button'],
    ];
    for (const [fields, key] of activeEvents) {
      for (const override of [{sequence:8}, {sequence:9}, {token:'old'}, {pointerId:8}]) {
        const result = advancePointerSession(state, poisoned({...fields,...override},key));
        assert.equal(result.state,state); assert.deepEqual(result.actions,[]);
      }
      const result = advancePointerSession(closed, poisoned(fields,key));
      assert.equal(result.state,closed); assert.deepEqual(result.actions,[]);
      assert.throws(() => advancePointerSession(state, poisoned(fields,key)), TypeError);
      assert.deepEqual(state.owners,owners); assert.equal(state.lastSequence,9);
    }
    assert.equal(calls,0);
    const retry = advancePointerSession(state,{...stamp,kind:'snapshot',mask:0});
    assert.deepEqual(retry.actions,owners.flatMap((target,button)=>target===null?[]:[{button,target,event:'up'}]));
    assert.deepEqual(retry.state.owners,Array(5).fill(null));
    assert.equal(retry.state.lastSequence,10);
  }
});

test('pointer events require own primitive fields, not inherited values or coercion', () => {
  const stamp = {token:'active', pointerId:7, sequence:2};
  let state = createPointerSession('active', 7);
  state = advancePointerSession(state, {...stamp, sequence:0, kind:'down', button:0, overBar:true}).state;
  state = advancePointerSession(state, {...stamp, sequence:1, kind:'down', button:1, overBar:false}).state;
  const releases = [{button:0,target:'bar',event:'up'},{button:1,target:'guest',event:'up'}];
  let calls = 0;
  for (const record of [{...stamp,kind:'up',button:0,overBar:false},
                        {...stamp,kind:'snapshot',mask:0},
                        {...stamp,kind:'cancel-all',button:null,overBar:false}]) {
    for (const [key,value] of Object.entries(record)) {
      const rest = {...record}; delete rest[key];
      const inherited = Object.assign(Object.create({[key]:value}),rest);
      assert.throws(()=>advancePointerSession(state,inherited),TypeError,`inherited ${record.kind}.${key}`);
      const proto = Object.defineProperty({},key,{get(){calls++; throw Error('inherited getter');}});
      assert.throws(()=>advancePointerSession(state,Object.assign(Object.create(proto),rest)),TypeError);
      const poison = new Proxy(Object.create(null),{get(){calls++; throw Error('coercion');}});
      assert.throws(()=>advancePointerSession(state,{...record,[key]:poison}),TypeError);
      // An own field must shadow even an inherited throwing getter.
      const own = Object.create(proto);
      for (const [name,field] of Object.entries(record)) Object.defineProperty(own,name,{value:field});
      assert.deepEqual(advancePointerSession(state,own),advancePointerSession(state,record));
      assert.deepEqual(state.owners,['bar','guest',null,null,null]);
      assert.equal(state.lastSequence,1);
    }
  }
  assert.equal(calls,0);
  const retry = advancePointerSession(state,Object.assign(Object.create(null),{...stamp,kind:'cancel-all',button:null,overBar:false}));
  assert.deepEqual(retry.actions,releases);
  assert.equal(retry.state.closed,true);
  assert.equal(retry.state.lastSequence,2);
});

test('fresh event kinds ignore irrelevant accessor fields', () => {
  let state = createPointerSession('active', 7);
  let calls = 0;
  const poison = () => { calls++; throw Error('irrelevant accessor'); };
  const cases = [
    ['down', {button:0,overBar:true}, ['mask'], [{button:0,target:'bar',event:'down'}]],
    ['down', {button:1,overBar:false}, ['mask'], [{button:1,target:'guest',event:'down'}]],
    ['up', {button:0,overBar:false}, ['mask'], [{button:0,target:'bar',event:'up'}]],
    ['snapshot', {mask:0}, ['button','overBar'], [{button:1,target:'guest',event:'up'}]],
    ['down', {button:2,overBar:false}, ['mask'], [{button:2,target:'guest',event:'down'}]],
    ['cancel-all', {button:null,overBar:false}, ['mask'], [{button:2,target:'guest',event:'up'}]]
  ];
  for (const [sequence,[kind,fields,ignored,actions]] of cases.entries()) {
    const record = {token:'active',pointerId:7,sequence,kind,...fields};
    const clean = advancePointerSession(state,record);
    for (const key of ignored) Object.defineProperty(record,key,{get:poison});
    const actual = advancePointerSession(state,record);
    assert.deepEqual(actual,clean);
    assert.deepEqual(actual.actions,actions);
    assert.equal(actual.state.lastSequence,sequence);
    assert.equal(state.lastSequence,sequence-1);
    state = actual.state;
  }
  assert.equal(calls,0);
  assert.equal(state.closed,true);
  assert.deepEqual(state.owners,Array(5).fill(null));
});

test('pointer events accept immutable non-enumerable own data fields', () => {
  for (const prototype of [null,Object.prototype]) {
    let state = createPointerSession('active',7);
    const cases = [
      ['down',{button:0,overBar:true},[{button:0,target:'bar',event:'down'}]],
      ['down',{button:1,overBar:false},[{button:1,target:'guest',event:'down'}]],
      ['up',{button:0,overBar:false},[{button:0,target:'bar',event:'up'}]],
      ['snapshot',{mask:0},[{button:1,target:'guest',event:'up'}]],
      ['down',{button:2,overBar:false},[{button:2,target:'guest',event:'down'}]],
      ['cancel-all',{button:null,overBar:false},[{button:2,target:'guest',event:'up'}]]
    ];
    for (const [sequence,[kind,fields,actions]] of cases.entries()) {
      const event = Object.create(prototype);
      for (const [key,value] of Object.entries({token:'active',pointerId:7,sequence,kind,...fields})) {
        Object.defineProperty(event,key,{value});
      }
      Object.freeze(event);
      assert.deepEqual(Object.keys(event),[]);
      const result = advancePointerSession(state,event);
      assert.deepEqual(result.actions,actions);
      assert.equal(result.state.lastSequence,sequence);
      assert.equal(state.lastSequence,sequence-1);
      state = result.state;
    }
    assert.equal(state.closed,true);
    assert.deepEqual(state.owners,Array(5).fill(null));
  }
});
