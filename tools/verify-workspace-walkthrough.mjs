import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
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

function durableSnapshot(database) {
 const db = new DatabaseSync(database,{readOnly:true});
 try {
  return {
   state:db.prepare('SELECT * FROM control_state ORDER BY id').all(),
   operations:db.prepare('SELECT * FROM operations ORDER BY revision').all(),
   outbox:db.prepare('SELECT * FROM outbox ORDER BY revision').all(),
   receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),
  };
 } finally {db.close()}
}

function journalEvidence(database) {
 const db = new DatabaseSync(database,{readOnly:true});
 try {
  const operations = db.prepare('SELECT id,tenant,actor,kind,revision FROM operations ORDER BY revision').all();
  const outbox = db.prepare('SELECT id,tenant,kind,revision,delivered FROM outbox ORDER BY revision').all();
  const revision = db.prepare('SELECT revision FROM control_state WHERE id=1').get()?.revision;
  const receipts = db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n;
  const expected = ['workspace.freeze','workspace.thaw'];
  assert.equal(revision,2);
  assert.equal(operations.length,expected.length);
  assert.equal(outbox.length,expected.length);
  assert.equal(receipts,0);
  assert.notEqual(operations[0].id,operations[1].id);
  for (const [index,kind] of expected.entries()) {
   const op = operations[index];
   assert.deepEqual({...op},{id:op.id,tenant:'red',actor:'operator-red',kind,revision:index+1});
   assert.deepEqual({...outbox[index]},{id:op.id,tenant:'red',kind,revision:index+1,delivered:0});
  }
  return {revision,operations:operations.length,pendingOutbox:outbox.length,receipts};
 } finally {db.close()}
}

// Run only under the parent-created disposable lab directory. Fresh module
// loading and a new opaque principal token rule out reusing an in-process cache.
async function replayWorker(moduleUrl, snapshot) {
 const {openWorkspaceGateway}=await import(moduleUrl);
 const {default:assert}=await import('node:assert/strict');
 const token=Object.freeze({});
 const kinds=['workspace.get','workspace.freeze','workspace.thaw'];
 const authorized={id:'operator-red',tenant:'red',grants:kinds.map(kind=>({kind,workspaceId:'lab-red'}))};
 let principal=authorized;
 const baseline=snapshot('workspace.sqlite');
 const unchanged=()=>assert.deepEqual(snapshot('workspace.sqlite'),baseline,'fresh process operation must preserve durable rows');
 const gateway=openWorkspaceGateway('workspace.sqlite',{verifyPrincipal:ctx=>ctx===token?principal:undefined});
 let evidence;
 try {
  unchanged();
  const attemptContext=async (context,request)=>{
   const response=await gateway.handle(context,request);
   unchanged();
   return response;
  };
  const attempt=request=>attemptContext(token,request);
  const common={version:1,workspaceId:'lab-red'};
  const freezeRequest={...common,kind:kinds[1],requestId:'lab-freeze',expectedEpoch:1};
  const thawRequest={...common,kind:kinds[2],requestId:'lab-thaw',expectedEpoch:2};
  const refusals=[];
  for(const identity of [{...authorized,grants:[]},{...authorized,tenant:'blue'},{...authorized,id:'other-red'}]){
   principal=identity;
   refusals.push([await attempt(freezeRequest),await attempt(thawRequest)]);
  }
  principal=authorized;
  // Integrate #755: identical-looking or missing opaque contexts cannot
  // inherit the authorized identity. Check durable rows after every refusal.
  const listRequest={version:1,kind:'workspace.list'};
  const getRequest={...common,kind:kinds[0]};
  const denied={ok:false,reason:'denied'};
  for(const context of [Object.freeze({}),undefined,null]){
   for(const request of [listRequest,getRequest,freezeRequest,thawRequest]){
    assert.deepEqual(await attemptContext(context,request),denied);
   }
  }
  const freeze=await attempt(freezeRequest);
  const thaw=await attempt(thawRequest);
  const current=await attempt(getRequest);
  assert.deepEqual(await attempt(listRequest),{ok:true,workspaces:[current.workspace]});
  evidence={pid:process.pid,refusals,freeze,thaw,current};
 } finally {gateway.close()}
 unchanged();
 console.log(JSON.stringify(evidence));
}

function freshProcessReplay(dir,freeze,thaw,current) {
 const moduleUrl=new URL('../api/workspace-gateway.mjs',import.meta.url).href;
 const env={...process.env};
 delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,[
  '--input-type=module','--eval',"import {DatabaseSync} from 'node:sqlite'; await ("+replayWorker+')(process.argv[1],('+durableSnapshot+'))',moduleUrl,
 ],{cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:15000,killSignal:'SIGKILL',maxBuffer:65536});
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.equal(result.status,0,result.stderr);
 const evidence=JSON.parse(result.stdout);
 const {pid,refusals,...responses}=evidence;
 const denied={ok:false,reason:'denied'},conflict={ok:false,reason:'conflict'};
 assert.deepEqual(refusals,[[denied,denied],[denied,denied],[conflict,conflict]]);
 assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==process.pid);
 assert.deepEqual(responses,{freeze,thaw,current});
 return responses;
}

function checkedHandle(gateway, database, baseline) {
 return async (principal,request)=>{
  assert.deepEqual(durableSnapshot(database),baseline(),'before '+request.kind+': durable rows changed');
  const response=await gateway().handle(principal,request);
  assert.deepEqual(durableSnapshot(database),baseline(),'after '+request.kind+': durable rows changed');
  return response;
 };
}

async function walkthrough() {
 const GET = 'workspace.get', FREEZE = 'workspace.freeze', THAW = 'workspace.thaw', LIST = 'workspace.list';
 const red = Object.freeze({}), blue = Object.freeze({});
 const grants = (workspaceId, kinds) => kinds.map(kind => ({kind, workspaceId}));
 const principals = new Map([
  [red, {id:'operator-red', tenant:'red', grants:grants('lab-red',[GET,FREEZE])}],
  [blue, {id:'observer-blue', tenant:'blue', grants:grants('lab-blue',[GET])}],
 ]);
 const list = {version:1, kind:LIST};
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
  const initialSnapshot = durableSnapshot(database);
  let baseline = initialSnapshot;
  const handle = checkedHandle(()=>gateway,database,()=>baseline);
  const read = await handle(red,get('lab-red'));
  assert.deepEqual(read,{ok:true,workspace:redBefore});
  assert.deepEqual(await handle(blue,get('lab-blue')),{ok:true,workspace:blueBefore});
  const assignedBefore = await handle(red,list);
  assert.deepEqual(assignedBefore,{ok:true,workspaces:[redBefore]});
  assert.deepEqual(await handle(blue,list),{ok:true,workspaces:[blueBefore]});
  const crossTenantRead = await handle(red,get('lab-blue'));
  assert.deepEqual(crossTenantRead,{ok:false,reason:'denied'});
  assert.deepEqual(durableSnapshot(database),initialSnapshot,'initial reads and denied requests must preserve durable rows');
  const frozen = await gateway.handle(red,freeze);
  assert.deepEqual(frozen,{ok:true,replayed:false,workspace:redAfter});
  const afterFreeze = durableSnapshot(database);
  baseline = afterFreeze;
  gateway.close();
  gateway = undefined;
  assert.deepEqual(durableSnapshot(database),afterFreeze,'closing after freeze must preserve durable rows');

  // Reopen the existing store without bootstrap state and repeat the same request.
  gateway = openWorkspaceGateway(database,{verifyPrincipal});
  const replay = await handle(red,freeze);
  assert.deepEqual(replay,{ok:true,replayed:true,workspace:redAfter});
  const persisted = await handle(red,get('lab-red'));
  assert.deepEqual(persisted,{ok:true,workspace:redAfter});
  const otherTenant = await handle(blue,get('lab-blue'));
  assert.deepEqual(otherTenant,{ok:true,workspace:blueBefore});
  const assignedAfter = await handle(red,list);
  assert.deepEqual(assignedAfter,{ok:true,workspaces:[redAfter]});
  assert.deepEqual(await handle(blue,list),{ok:true,workspaces:[blueBefore]});
  // A trusted policy update must take effect without restarting the gateway.
  const authorizedRed = principals.get(red);
  principals.set(red,{...authorizedRed, grants:[]});
  const listedAfterRevocation = await handle(red,list);
  const readAfterRevocation = await handle(red,get('lab-red'));
  const replayAfterRevocation = await handle(red,freeze);
  const denied = {ok:false,reason:'denied'};
  assert.deepEqual(listedAfterRevocation,{ok:true,workspaces:[]});
  assert.deepEqual(readAfterRevocation,denied);
  assert.deepEqual(replayAfterRevocation,denied);
  assert.deepEqual(await handle(blue,list),{ok:true,workspaces:[blueBefore]});

  principals.set(red,authorizedRed);
  const replayAfterRegrant = await handle(red,freeze);
  assert.deepEqual(replayAfterRegrant,replay);
  assert.deepEqual(await handle(red,list),assignedAfter);
  const thaw = {version:1, kind:THAW, workspaceId:'lab-red', requestId:'lab-thaw', expectedEpoch:2};
  const withoutGrant = await handle(red,thaw);
  assert.deepEqual(withoutGrant,denied);
  const authorizedBlue = principals.get(blue);
  principals.set(blue,{...authorizedBlue,grants:[...authorizedBlue.grants,...grants('lab-red',[THAW])]});
  const crossTenantThaw = await handle(blue,thaw);
  assert.deepEqual(crossTenantThaw,denied);
  principals.set(blue,authorizedBlue);
  const thawPrincipal = {...authorizedRed,grants:[...authorizedRed.grants,...grants('lab-red',[THAW])]};
  principals.set(red,thawPrincipal);
  const staleThaw = await handle(red,{...thaw,requestId:'lab-stale-thaw',expectedEpoch:1});
  assert.deepEqual(staleThaw,{ok:false,reason:'conflict'});
  assert.deepEqual(await handle(red,get('lab-red')),{ok:true,workspace:redAfter});
  const thawed = {workspaceId:'lab-red',epoch:3,active:true};
  assert.deepEqual(durableSnapshot(database),afterFreeze,'freeze reopen, replay and denied requests must preserve durable rows');
  const desiredStateThaw = await gateway.handle(red,thaw);
  assert.deepEqual(desiredStateThaw,{ok:true,replayed:false,workspace:thawed});
  const afterThaw = durableSnapshot(database);
  baseline = afterThaw;
  gateway.close();
  gateway = undefined;
  assert.deepEqual(durableSnapshot(database),afterThaw,'closing after thaw must preserve durable rows');
  gateway = openWorkspaceGateway(database,{verifyPrincipal});
  const thawReplay = await handle(red,thaw);
  assert.deepEqual(thawReplay,{ok:true,replayed:true,workspace:thawed});
  // Revoking only thaw must deny both replay and fresh thaw while read/freeze
  // remain authorized. Restoring the grant must not create a second write.
  principals.set(red,authorizedRed);
  const thawReplayAfterRevocation = await handle(red,thaw);
  assert.deepEqual(thawReplayAfterRevocation,denied);
  const freshThawAfterRevocation = await handle(red,{...thaw,requestId:'lab-denied-thaw',expectedEpoch:3});
  assert.deepEqual(freshThawAfterRevocation,denied);
  assert.deepEqual(await handle(red,get('lab-red')),{ok:true,workspace:thawed});
  assert.deepEqual(await handle(red,freeze),replay);
  principals.set(red,thawPrincipal);
  const thawReplayAfterRegrant = await handle(red,thaw);
  assert.deepEqual(thawReplayAfterRegrant,thawReplay);
  const assignedAfterThaw = await handle(red,list);
  assert.deepEqual(assignedAfterThaw,{ok:true,workspaces:[thawed]});
  assert.deepEqual(await handle(red,get('lab-red')),{ok:true,workspace:thawed});
  assert.deepEqual(await handle(blue,list),{ok:true,workspaces:[blueBefore]});
  // Independently inspect the disposable database after the gateway is closed.
  // Replays and denied requests must not create new durable intent or delivery.
  gateway.close();
  gateway = undefined;
  const beforeRestart = durableSnapshot(database);
  assert.deepEqual(beforeRestart,afterThaw,'thaw reopen, replay and denied requests must preserve durable rows');
  const restartedProcess = freshProcessReplay(dir,replay,thawReplay,{ok:true,workspace:thawed});
  assert.deepEqual(durableSnapshot(database),beforeRestart,'fresh process replay must preserve durable rows');
  const journal = journalEvidence(database);
  results = {version:1, mode:'synthetic-offline', journal, restartedProcess, read, assignedBefore, assignedAfter, crossTenantRead,
   desiredStateFreeze:frozen, replayAfterReopen:replay, persisted, otherTenant,
   revocation:{listedAfterRevocation, readAfterRevocation, replayAfterRevocation, replayAfterRegrant},
   thaw:{withoutGrant,crossTenantThaw,staleThaw,desiredStateThaw,thawReplay,
    thawReplayAfterRevocation,freshThawAfterRevocation,thawReplayAfterRegrant,assignedAfterThaw}};
 } finally {
  try {gateway?.close()}
  finally {rmSync(dir,{recursive:true,force:true})}
 }
 // Print success only after all checks and cleanup have passed.
 console.log(JSON.stringify(results,null,2));
}
