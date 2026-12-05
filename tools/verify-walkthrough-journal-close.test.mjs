import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const cli = fileURLToPath(new URL('./verify-workspace-walkthrough.mjs', import.meta.url));

test('journal inspection close failure suppresses success and removes the fixture', t => {
 const root = mkdtempSync(join(tmpdir(), 'emergmesh-journal-close-test-'));
 t.after(() => rmSync(root, {recursive:true, force:true}));
 const preload = join(root, 'fault.mjs');
 // Target the independent journal query, not the gateway's SQLite handles.
 // Close the real handle before injecting failure so Windows can remove it too.
 writeFileSync(preload, `
import {DatabaseSync} from 'node:sqlite';
const handles = new WeakSet();
const prepare = DatabaseSync.prototype.prepare;
const close = DatabaseSync.prototype.close;
DatabaseSync.prototype.prepare = function(sql, ...args) {
 const statement = prepare.call(this, sql, ...args);
 if (sql === 'SELECT count(*) AS n FROM delivery_receipts') handles.add(this);
 return statement;
};
DatabaseSync.prototype.close = function(...args) {
 const result = close.apply(this, args);
 if (handles.has(this)) throw Error('synthetic journal inspection close failure');
 return result;
};
`);
 const env = {...process.env, TMPDIR:root, TMP:root, TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const run = (...args) => {
  const result = spawnSync(process.execPath, [...args, cli], {
   env, encoding:'utf8', timeout:30_000, killSignal:'SIGKILL', windowsHide:true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.deepEqual(readdirSync(root), ['fault.mjs']);
  return result;
 };
 const before = run();
 assert.equal(before.status, 0, before.stderr);
 assert.equal(JSON.parse(before.stdout).journal.receipts, 0);
 const failed = run('--import', pathToFileURL(preload).href);
 assert.notEqual(failed.status, 0);
 assert.match(failed.stderr, /synthetic journal inspection close failure/);
 assert.equal(failed.stdout, '');
 const after = run();
 assert.equal(after.status, 0, after.stderr);
 assert.deepEqual(JSON.parse(after.stdout), JSON.parse(before.stdout));
});
