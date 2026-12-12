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

test('malformed stamp fields are rejected before stale, foreign and closed fences', () => {
  const initial = createPointerSession('current', 7);
  const held = advancePointerSession(initial, {token: 'current', pointerId: 7, sequence: 2, kind: 'down', button: 0, overBar: false}).state;
  const closed = closePointerSession(held, 'current', 7).state;
  const badIds = [undefined, null, '7', 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  const badTokens = [undefined, null, 7, false, {}, []];
  const badSequences = [...badIds, -1];
  for (const state of [initial, held, closed]) {
    const baseline = {token: 'current', pointerId: 7, sequence: 3, kind: 'snapshot', mask: 0};
    const before = {...state, owners: [...state.owners]};
    for (const sequence of [0, 2, 3]) {
      for (const pointerId of badIds) for (const token of ['current', 'foreign']) {
        assert.throws(() => advancePointerSession(state, {...baseline, sequence, pointerId, token}), /invalid pointer event stamp/);
      }
      for (const token of badTokens) for (const pointerId of [7, 8]) {
        assert.throws(() => advancePointerSession(state, {...baseline, sequence, pointerId, token}), /invalid pointer event stamp/);
      }
    }
    for (const sequence of badSequences) for (const token of ['current', 'foreign']) for (const pointerId of [7, 8]) {
      assert.throws(() => advancePointerSession(state, {...baseline, sequence, token, pointerId}), /invalid pointer event stamp/);
    }
    for (const pointerId of badIds) assert.throws(() => closePointerSession(state, 'foreign', pointerId), /invalid pointer session/);
    for (const token of badTokens) assert.throws(() => closePointerSession(state, token, 8), /invalid pointer session/);
    assert.deepEqual(state, before);
    for (const e of [{...baseline, token: 'foreign'}, {...baseline, pointerId: 8}]) {
      const ignored = advancePointerSession(state, e);
      assert.equal(ignored.state, state);
      assert.deepEqual(ignored.actions, []);
    }
  }
  const recovered = advancePointerSession(held, {token: 'current', pointerId: 7, sequence: 3, kind: 'snapshot', mask: 0});
  assert.deepEqual(recovered.actions, [{button: 0, target: 'guest', event: 'up'}]);
  assert.equal(recovered.state.lastSequence, 3);
});
