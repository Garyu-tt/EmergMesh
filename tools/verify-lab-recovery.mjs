// Synthetic operator drill only. Never accepts paths, inventory, or secrets.
import assert from 'node:assert/strict';
import {constants,copyFileSync,existsSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,statSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {openWorkspaceBoundary} from '../core/workspace-boundary.mjs';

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
function verifyIdentity(context){
 const which=context===east?'east':context===west?'west':null;
 return which ? {id:'operator',tenant:which,capabilities:['workspace.read','workspace.freeze'],
  workspaces:['desk-east','desk-west']} : null;
}
const initial={workspaces:{
 'desk-east':{tenant:'east',version:0,active:true},
 'desk-west':{tenant:'west',version:0,active:true}
}};
const read=workspace=>JSON.stringify({version:1,action:'read',workspace});
const freeze=(workspace,operation)=>JSON.stringify({version:1,action:'freeze',workspace,operation,expectedVersion:0});
function withDb(path,options,fn){
 const db=new DatabaseSync(path,options);
 try{return fn(db)}finally{db.close()}
}
const row=data=>({...data});
function evidence(path){
 return withDb(path,{readOnly:true},db=>{
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row),[{integrity_check:'ok'}]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  const state=db.prepare('SELECT revision FROM control_state WHERE id=1').get().revision;
  const operations=db.prepare('SELECT id,tenant,revision FROM operations ORDER BY revision').all().map(row);
  const outbox=db.prepare('SELECT id,tenant,revision,delivered FROM outbox ORDER BY revision').all().map(row);
  return {state,operations,outbox};
 });
}

try{
 mkdirSync(primary);mkdirSync(isolated);
 const writer=openWorkspaceBoundary(source,{initial,verifyIdentity});
 let snapshot;
 try{
  withDb(source,{},db=>db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get());
  assert.deepEqual(writer.dispatch(east,freeze('desk-east','first')),
   {ok:true,workspace:'desk-east',active:false,version:1,replayed:false});
  assert.ok(statSync(source+'-wal').size>32,'expected committed frames in the live WAL');
  withDb(source,{readOnly:true},db=>db.prepare('VACUUM INTO ?').run(artifact));
  assert.equal(existsSync(artifact+'-wal'),false);
  snapshot=evidence(artifact);
  const op={id:JSON.stringify(['east','operator','first']),tenant:'east',revision:1};
  assert.deepEqual(snapshot,{state:1,operations:[op],outbox:[{...op,delivered:0}]});
  assert.equal(writer.dispatch(west,freeze('desk-west','later')).ok,true);
  assert.equal(evidence(source).state,2);
 }finally{writer.close()}

 renameSync(primary,join(root,'source-offline'));
 assert.equal(existsSync(source),false,'the original path must be unavailable');
 copyFileSync(artifact,restored,constants.COPYFILE_EXCL);
 assert.deepEqual(evidence(restored),snapshot);

 const ready=openWorkspaceBoundary(restored,{verifyIdentity});
 try{
  assert.deepEqual(ready.dispatch(east,read('desk-east')),{ok:true,workspace:'desk-east',active:false,version:1});
  assert.deepEqual(ready.dispatch(west,read('desk-west')),{ok:true,workspace:'desk-west',active:true,version:0});
  assert.deepEqual(ready.dispatch(west,read('desk-east')),{ok:false,reason:'denied'});
  assert.deepEqual(ready.dispatch(east,freeze('desk-east','first')),
   {ok:true,workspace:'desk-east',active:false,version:1,replayed:true});
 }finally{ready.close()}
 assert.deepEqual(evidence(restored),snapshot,'replay must not append an operation or an outbox record');
 console.log(JSON.stringify({ok:true,mode:'synthetic-offline',snapshotRevision:1,laterSourceRevision:2,
  journalRows:1,outboxRows:1,sourcePathUnavailable:true,integrity:'ok',tenantIsolation:'pass',replayWithoutDuplicate:'pass'}));
}finally{
 rmSync(root,{recursive:true,force:true});
}
