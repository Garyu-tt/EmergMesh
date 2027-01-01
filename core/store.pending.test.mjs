import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlStore } from './store.mjs';

test('pending delivery rows are detached from durable outbox state', t => {
  const directory = mkdtempSync(join(tmpdir(), 'emergmesh-pending-'));
  const path = join(directory, 'control.sqlite');
  const store = new ControlStore(path, {
    initial: {},
    authorize: () => true,
    transition: () => ({ ok: true, accepted: true })
  });
  let reopened;
  t.after(() => {
    reopened?.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const command = {
    id: 'pending-detachment',
    kind: 'record',
    expectedRevision: 0,
    args: {}
  };
  assert.equal(store.execute({ id: 'actor', tenant: 'tenant-a' }, command).ok, true);

  const rows = store.pending();
  assert.equal(rows.length, 1);
  rows[0].id = 'forged-id';
  rows[0].tenant = 'tenant-b';
  rows.push({ id: 'forged-extra' });

  // SQLite rows are null-prototype records. Normalize only for structural
  // comparison; the assertions below still prove caller mutations are detached.
  const expected = [{
    id: 'pending-detachment',
    tenant: 'tenant-a',
    kind: 'record',
    revision: 1
  }];
  assert.deepEqual(store.pending().map(row => ({ ...row })), expected);

  // A second connection must read the durable row, not the caller-mutated
  // objects returned by the first connection.
  reopened = new ControlStore(path, {
    initial: {},
    authorize: () => true,
    transition: () => ({ ok: true, accepted: true })
  });
  assert.deepEqual(reopened.pending().map(row => ({ ...row })), expected);
});
