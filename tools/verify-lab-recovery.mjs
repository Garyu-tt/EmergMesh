// Synthetic operator drill only. Never accepts paths, inventory, or secrets.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants,copyFileSync,existsSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,statSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {ControlStore} from '../core/store.mjs';
import {openWorkspaceGateway} from '../api/workspace-gateway.mjs';

assert.equal(process.argv.length,2,'The synthetic drill takes no arguments.');
const temp=realpathSync(tmpdir());
const root=mkdtempSync(join(temp,'emergmesh-recovery-'));
assert.equal(dirname(root),temp);
const primary=join(root,'primary');
const isolated=join(root,'isolated');
const artifact=join(root,'snapshot.sqlite');
const source=join(primary,'control.sqlite');
const restored=join(isolated,'control.sqlite');
const east=Symbol('synthetic east'), west=Symbol('synthetic west');
function verifyPrincipal(context){
 const which=context===east?'east':context===west?'west':null;
 return which ? {id:'operator',tenant:which,grants:['workspace.get','workspace.freeze'].flatMap(kind=>
  ['desk-east','desk-west'].map(workspaceId=>({kind,workspaceId})))} : null;
}
const initial={workspaces:{
 'desk-east':{tenant:'east',epoch:0,active:true},
 'desk-west':{tenant:'west',epoch:0,active:true}
}};
const read=workspaceId=>({version:1,kind:'workspace.get',workspaceId});
const freeze=(workspaceId,requestId)=>({version:1,kind:'workspace.freeze',workspaceId,requestId,expectedEpoch:0});
function withDb(path,options,fn){
 const db=new DatabaseSync(path,options);
 try{return fn(db)}finally{db.close()}
}
const row=data=>({...data});
const id=createHash('sha256').update(JSON.stringify([1,'east','operator','first'])).digest('hex');
const event={id,tenant:'east',kind:'workspace.freeze',revision:1};
function reserve(path){
 const store=new ControlStore(path,{authorize:()=>false,transition:()=>({ok:false}),verifyReceipt:()=>false});
 try{return store.reserveDelivery(event,'synthetic-consumer')}finally{store.close()}
}
function evidence(path){
 return withDb(path,{readOnly:true},db=>{
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row),[{integrity_check:'ok'}]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  const state=db.prepare('SELECT revision FROM control_state WHERE id=1').get().revision;
  const operations=db.prepare('SELECT id,tenant,revision FROM operations ORDER BY revision').all().map(row);
  const outbox=db.prepare('SELECT id,tenant,revision,delivered FROM outbox ORDER BY revision').all().map(row);
  const reservations=db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts ORDER BY id').all().map(row);
  return {state,operations,outbox,reservations};
 });
}

try{
 mkdirSync(primary);mkdirSync(isolated);
 const writer=openWorkspaceGateway(source,{initial,verifyPrincipal});
 let snapshot;
 try{
  withDb(source,{},db=>db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get());
  assert.deepEqual(await writer.handle(east,freeze('desk-east','first')),
   {ok:true,replayed:false,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
  assert.deepEqual(reserve(source),{ok:true,state:'reserved'});
  assert.ok(statSync(source+'-wal').size>32,'expected committed frames in the live WAL');
  withDb(source,{readOnly:true},db=>db.prepare('VACUUM INTO ?').run(artifact));
  assert.equal(existsSync(artifact+'-wal'),false);
  snapshot=evidence(artifact);
  const op={id,tenant:'east',revision:1};
  assert.deepEqual(snapshot,{state:1,operations:[op],outbox:[{...op,delivered:0}],
   reservations:[{id,consumer:'synthetic-consumer',receipt_digest:null}]});
  assert.equal((await writer.handle(west,freeze('desk-west','later'))).ok,true);
  assert.equal(evidence(source).state,2);
 }finally{writer.close()}

 renameSync(primary,join(root,'source-offline'));
 assert.equal(existsSync(source),false,'the original path must be unavailable');
 copyFileSync(artifact,restored,constants.COPYFILE_EXCL);
 assert.deepEqual(evidence(restored),snapshot);
 assert.deepEqual(reserve(restored),{ok:true,state:'reconcile'});

 const ready=openWorkspaceGateway(restored,{verifyPrincipal});
 try{
  assert.deepEqual(await ready.handle(east,read('desk-east')),{ok:true,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
  assert.deepEqual(await ready.handle(west,read('desk-west')),{ok:true,workspace:{workspaceId:'desk-west',active:true,epoch:0}});
  assert.deepEqual(await ready.handle(west,read('desk-east')),{ok:false,reason:'denied'});
  assert.deepEqual(await ready.handle(east,freeze('desk-east','first')),
   {ok:true,replayed:true,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
 }finally{ready.close()}
 assert.deepEqual(evidence(restored),snapshot,'replay must not append an operation or an outbox record');
 console.log(JSON.stringify({ok:true,mode:'synthetic-offline',snapshotRevision:1,laterSourceRevision:2,
  journalRows:1,outboxRows:1,sourcePathUnavailable:true,outboxReservation:'reconcile',integrity:'ok',tenantIsolation:'pass',replayWithoutDuplicate:'pass'}));
}finally{
 rmSync(root,{recursive:true,force:true});
}
