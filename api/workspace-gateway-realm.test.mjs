import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openWorkspaceGateway} from './workspace-gateway.mjs';

test('verifier grants from another JavaScript realm are rejected before effects', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'emergmesh-cross-realm-'));
  const path = join(dir, 'db');
  const context = Object.freeze({});
  const localGrant = {kind: 'workspace.get', workspaceId: 'a'};
  const foreignArray = runInNewContext('[grant]', {grant: localGrant});
  const principal = {id: 'operator', tenant: 'red', grants: foreignArray};
  const api = openWorkspaceGateway(path, {
    initial: {workspaces: {a: {tenant: 'red', active: true, epoch: 1}}},
    verifyPrincipal: async candidate => candidate === context ? principal : null
  });
  t.after(() => {
    api.close();
    rmSync(dir, {recursive: true, force: true});
  });

  assert.notEqual(Object.getPrototypeOf(foreignArray), Array.prototype);
  assert.deepEqual(
    await api.handle(context, {version: 1, kind: 'workspace.get', workspaceId: 'a'}),
    {ok: false, reason: 'denied'}
  );
  assert.deepEqual(
    await api.handle(context, {version: 1, kind: 'workspace.list'}),
    {ok: false, reason: 'denied'}
  );

  const db = new DatabaseSync(path, {readOnly: true});
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0);
  } finally {
    db.close();
  }
});

test('verifier grant records from another JavaScript realm are rejected before effects', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'emergmesh-cross-realm-grant-'));
  const path = join(dir, 'db');
  const context = Object.freeze({});
  const foreignGrant = runInNewContext('({kind: "workspace.get", workspaceId: "a"})');
  const principal = {id: 'operator', tenant: 'red', grants: [foreignGrant]};
  const api = openWorkspaceGateway(path, {
    initial: {workspaces: {a: {tenant: 'red', active: true, epoch: 1}}},
    verifyPrincipal: async candidate => candidate === context ? principal : null
  });
  t.after(() => {
    api.close();
    rmSync(dir, {recursive: true, force: true});
  });

  assert.notEqual(Object.getPrototypeOf(foreignGrant), Object.prototype);
  assert.deepEqual(
    await api.handle(context, {version: 1, kind: 'workspace.get', workspaceId: 'a'}),
    {ok: false, reason: 'denied'}
  );
  assert.deepEqual(
    await api.handle(context, {version: 1, kind: 'workspace.list'}),
    {ok: false, reason: 'denied'}
  );

  const db = new DatabaseSync(path, {readOnly: true});
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0);
  } finally {
    db.close();
  }
});

