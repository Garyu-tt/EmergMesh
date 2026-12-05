import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'node:test';

test('walkthrough refuses missing receipt-count evidence and cleans up', t => {
 const root = mkdtempSync(join(tmpdir(),'emergmesh-journal-query-test-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const preload = join(root,'journal-query-fault.mjs');
 writeFileSync(preload, `
import {DatabaseSync} from 'node:sqlite';
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function(sql,...args) {
 if (sql === 'SELECT count(*) AS n FROM delivery_receipts') {
  throw Error('synthetic receipt count unavailable');
 }
 return prepare.call(this,sql,...args);
};
`);
 const env = {...process.env,TMPDIR:root,TMP:root,TEMP:root};
 delete env.NODE_TEST_CONTEXT;
 const script = fileURLToPath(new URL('./verify-workspace-walkthrough.mjs',import.meta.url));
 const run = (args=[]) => {
  const result = spawnSync(process.execPath,[...args,script],{
   env,encoding:'utf8',timeout:30_000,killSignal:'SIGKILL',windowsHide:true
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.deepEqual(readdirSync(root),['journal-query-fault.mjs']);
  return result;
 };
 const checkSuccess = result => {
  assert.equal(result.status,0,result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode,'synthetic-offline');
  assert.deepEqual(report.journal,{revision:2,operations:2,pendingOutbox:2,receipts:0});
 };
 checkSuccess(run());
 const fault = run(['--import',pathToFileURL(preload).href]);
 assert.notEqual(fault.status,0);
 assert.match(fault.stderr,/synthetic receipt count unavailable/);
 assert.equal(fault.stdout,'','unavailable journal evidence cannot be reported as success');
 checkSuccess(run());
});
