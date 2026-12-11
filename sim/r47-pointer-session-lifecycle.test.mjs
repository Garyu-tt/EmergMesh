import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPointerSession, advancePointerSession, closePointerSession} from './r47-pointer-session.mjs';

test('snapshot and local or queued teardown release each owner exactly once', () => {
  const bits = [1, 4, 2, 8, 16];
  const kinds = [null, 'bar', 'guest'];
  const event = (sequence, kind, fields = {}) => ({token: 'old', pointerId: 7, sequence, kind, ...fields});
  const cancel = event(11, 'cancel-all', {button: null, overBar: false});
  for (let code = 0; code < 243; code++) for (let mask = 0; mask < 32; mask++) {
    const owners = bits.map((_, i) => kinds[Math.floor(code / 3**i) % 3]);
    let state = createPointerSession('old', 7);
    for (const [button, owner] of owners.entries()) if (owner !== null) {
      state = advancePointerSession(state, event(button, 'down', {button, overBar: owner === 'bar'})).state;
    }
    const snap = advancePointerSession(state, event(10, 'snapshot', {mask}));
    const releases = present => owners.flatMap((target, button) =>
      target !== null && Boolean(mask & bits[button]) === present ? [{button, target, event: 'up'}] : []);
    assert.deepEqual(snap.actions, releases(false));
    for (const localFirst of [true, false]) {
      const closed = localFirst ? closePointerSession(snap.state, 'old', 7) : advancePointerSession(snap.state, cancel);
      assert.deepEqual(closed.actions, releases(true));
      assert.deepEqual(closed.state.owners, Array(5).fill(null));
      assert.equal(closed.state.closed, true);
      assert.equal(closed.state.lastSequence, localFirst ? 10 : 11);
      const repeated = localFirst ? advancePointerSession(closed.state, cancel) : closePointerSession(closed.state, 'old', 7);
      assert.equal(repeated.state, closed.state);
      assert.deepEqual(repeated.actions, []);
      const fresh = advancePointerSession(createPointerSession('new', 7),
        {...event(0, 'down', {button: 2, overBar: false}), token: 'new'}).state;
      for (const stale of [closePointerSession(fresh, 'old', 7), advancePointerSession(fresh, cancel)]) {
        assert.equal(stale.state, fresh);
        assert.deepEqual(stale.actions, []);
      }
      assert.equal(fresh.owners[2], 'guest');
    }
    assert.deepEqual(state.owners, owners);
  }
});
