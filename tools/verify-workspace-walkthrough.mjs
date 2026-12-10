import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {openWorkspaceGateway} from '../api/workspace-gateway.mjs';

if (process.argv.length !== 2) {
 console.error('Usage: node tools/verify-workspace-walkthrough.mjs (no arguments)');
 process.exitCode = 2;
} else {
 await walkthrough();
}

function verifyFootprint(database, freeze) {
 const db = new DatabaseSync(database,{readOnly:true});
 try {
  const operationId = createHash('sha256').update(JSON.stringify([1,'red','operator-red',freeze.requestId])).digest('hex');
  const expected = {id:operationId,tenant:'red',kind:'workspace.freeze',revision:1};
  assert.deepEqual(db.prepare('SELECT id,tenant,actor,kind,revision FROM operations').all().map(row=>({...row})),[{...expected,actor:'operator-red'}]);
  assert.deepEqual(db.prepare('SELECT id,tenant,kind,revision,delivered FROM outbox').all().map(row=>({...row})),[{...expected,delivered:0}]);
  assert.equal(db.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
 } finally {db.close()}
}

async function walkthrough() {
 const GET = 'workspace.get', FREEZE = 'workspace.freeze';
 const red = Object.freeze({}), blue = Object.freeze({});
 const grants = (workspaceId, kinds) => kinds.map(kind => ({kind, workspaceId}));
 const principals = new Map([
  [red, {id:'operator-red', tenant:'red', grants:grants('lab-red',[GET,FREEZE])}],
  [blue, {id:'observer-blue', tenant:'blue', grants:grants('lab-blue',[GET])}],
 ]);
 const get = workspaceId => ({version:1, kind:GET, workspaceId});
 const freeze = {version:1, kind:FREEZE, workspaceId:'lab-red', requestId:'lab-freeze', expectedEpoch:1};
 const redBefore = {workspaceId:'lab-red', epoch:1, active:true};
 const redAfter = {workspaceId:'lab-red', epoch:2, active:false};
 const blueBefore = {workspaceId:'lab-blue', epoch:5, active:true};
 const verifyPrincipal = context => principals.get(context);
 const tempRoot = realpathSync(tmpdir());
 const prefix = 'emergmesh-walkthrough-';
 const dir = realpathSync(mkdtempSync(join(tempRoot,prefix)));
 if (dirname(dir) !== tempRoot || !basename(dir).startsWith(prefix)) throw Error('unexpected temporary directory');
 const database = join(dir,'workspace.sqlite');
 let gateway;
 let results;
 try {
  gateway = openWorkspaceGateway(database, {verifyPrincipal, initial:{workspaces:{
   'lab-red':{tenant:'red', epoch:1, active:true, owner:'internal-lab-host'},
   'lab-blue':{tenant:'blue', epoch:5, active:true, owner:'internal-lab-host'},
  }}});
  const read = await gateway.handle(red,get('lab-red'));
  assert.deepEqual(read,{ok:true,workspace:redBefore});
  assert.deepEqual(await gateway.handle(blue,get('lab-blue')),{ok:true,workspace:blueBefore});
  const crossTenantRead = await gateway.handle(red,get('lab-blue'));
  assert.deepEqual(crossTenantRead,{ok:false,reason:'denied'});
  const frozen = await gateway.handle(red,freeze);
  assert.deepEqual(frozen,{ok:true,replayed:false,workspace:redAfter});
  gateway.close();
  gateway = undefined;

  // Reopen the existing store without bootstrap state and repeat the same request.
  gateway = openWorkspaceGateway(database,{verifyPrincipal});
  const replay = await gateway.handle(red,freeze);
  assert.deepEqual(replay,{ok:true,replayed:true,workspace:redAfter});
  const persisted = await gateway.handle(red,get('lab-red'));
  assert.deepEqual(persisted,{ok:true,workspace:redAfter});
  const otherTenant = await gateway.handle(blue,get('lab-blue'));
  assert.deepEqual(otherTenant,{ok:true,workspace:blueBefore});
  gateway.close();
  gateway = undefined;
  // Inspect durable state only after the replay and before reporting success.
  verifyFootprint(database, freeze);
  results = {version:1, mode:'synthetic-offline', read, crossTenantRead,
   desiredStateFreeze:frozen, replayAfterReopen:replay, persisted, otherTenant};
 } finally {
  try {gateway?.close()}
  finally {rmSync(dir,{recursive:true,force:true})}
 }
 // Print success only after all checks and cleanup have passed.
 console.log(JSON.stringify(results,null,2));
}
