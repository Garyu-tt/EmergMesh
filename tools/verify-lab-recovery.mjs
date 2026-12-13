// Synthetic operator drill only. Never accepts paths, inventory, or secrets.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,statSync,truncateSync,writeFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {ControlStore} from '../core/store.mjs';
import {openWorkspaceGateway} from '../api/workspace-gateway.mjs';

assert.equal(process.argv.length,2,'The synthetic drill takes no arguments.');
const temp=realpathSync(tmpdir());
const prefix='emergmesh-recovery-';
const root=realpathSync(mkdtempSync(join(temp,prefix)));
assert.equal(dirname(root),temp);
assert.ok(basename(root).startsWith(prefix));
const primary=join(root,'primary');
const isolated=join(root,'isolated');
const artifact=join(root,'snapshot.sqlite');
const source=join(primary,'control.sqlite');
const restored=join(isolated,'control.sqlite');
const east=Symbol('synthetic east'), west=Symbol('synthetic west');
function verifyPrincipal(context){
 const which=context===east?'east':context===west?'west':null;
 if(!which)return null;
 const grants=['workspace.get','workspace.freeze'].flatMap(kind=>
  ['desk-east','desk-west','desk-later'].map(workspaceId=>({kind,workspaceId})));
 if(which==='west')grants.push({kind:'workspace.thaw',workspaceId:'desk-west'});
 return {id:'operator',tenant:which,grants};
}
const initial={workspaces:{
 'desk-east':{tenant:'east',epoch:0,active:true},
 'desk-west':{tenant:'west',epoch:0,active:true},
 'desk-later':{tenant:'west',epoch:0,active:true}
}};
const read=workspaceId=>({version:1,kind:'workspace.get',workspaceId});
const freeze=(workspaceId,requestId)=>({version:1,kind:'workspace.freeze',workspaceId,requestId,expectedEpoch:0});
function withDb(path,options,fn){
 const db=new DatabaseSync(path,options);
 try{return fn(db)}finally{db.close()}
}
const row=data=>({...data});
const sha256=value=>createHash('sha256').update(value).digest('hex');
// This is a lab check on a fresh disposable path; never open unverified bytes.
function copyVerified(source,destination,expectedDigest){
 copyFileSync(source,destination,constants.COPYFILE_EXCL);
 try{
  if(sha256(readFileSync(destination))!==expectedDigest) throw Error('backup copy digest mismatch');
  return destination;
 }catch(error){
  // Only remove a copy we created successfully; COPYFILE_EXCL failures above
  // must never delete or overwrite an existing destination.
  rmSync(destination);
  throw error;
 }
}
const eventFor=(tenant,requestId,revision,kind='workspace.freeze')=>({id:sha256(JSON.stringify([1,tenant,'operator',requestId])),tenant,kind,revision});
const pendingEvent=eventFor('east','first',1), completedEvent=eventFor('west','second',2);
const consumer='synthetic-consumer';
const digest=sha256('synthetic receipt A'), otherDigest=sha256('synthetic receipt B');
const thawEvent=eventFor('west','restored-thaw',3,'workspace.thaw');
const sourceOnlyEvent=eventFor('west','later',3);
const thawDigest=sha256('synthetic restored thaw receipt');
// Both digests are deliberately accepted by the synthetic verifier to exercise
// the store's persisted receipt-conflict rule separately from verification.
function verifyReceipt(e){
 const matches=(event,digests)=>e.id===event.id&&e.tenant===event.tenant&&e.kind===event.kind&&
  e.revision===event.revision&&e.consumer===consumer&&digests.includes(e.digest);
 return matches(completedEvent,[digest,otherDigest])||matches(thawEvent,[thawDigest]);
}
function withDelivery(path,fn){
 const store=new ControlStore(path,{authorize:()=>false,transition:()=>({ok:false}),verifyReceipt});
 try{return fn(store)}finally{store.close()}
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
// Compare complete logical rows, including the state payload and replay
// fingerprint/result/actor omitted by the compact fixture assertions above.
// The drill owns all writers, so no concurrent mutation occurs during these reads.
function durableRows(path){
 return withDb(path,{readOnly:true},db=>({
  state:db.prepare('SELECT * FROM control_state ORDER BY id').all().map(row),
  operations:db.prepare('SELECT * FROM operations ORDER BY revision').all().map(row),
  outbox:db.prepare('SELECT * FROM outbox ORDER BY revision').all().map(row),
  receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all().map(row)
 }));
}
const operation=({id,tenant,revision})=>({id,tenant,revision});

let report;
try{
 mkdirSync(primary);mkdirSync(isolated);
 const writer=openWorkspaceGateway(source,{initial,verifyPrincipal});
 let snapshot, durableSnapshot, artifactDigest, laterSourceRows;
 try{
  withDb(source,{},db=>db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get());
  assert.deepEqual(await writer.handle(east,freeze('desk-east','first')),
   {ok:true,replayed:false,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
  assert.deepEqual(await writer.handle(west,freeze('desk-west','second')),
   {ok:true,replayed:false,workspace:{workspaceId:'desk-west',active:false,epoch:1}});
  withDelivery(source,store=>{
   assert.deepEqual(store.reserveDelivery(pendingEvent,consumer),{ok:true,state:'reserved'});
   assert.deepEqual(store.reserveDelivery(completedEvent,consumer),{ok:true,state:'reserved'});
   assert.deepEqual(store.finishDelivery(completedEvent,consumer,digest),{ok:true,replayed:false});
  });
  assert.ok(statSync(source+'-wal').size>32,'expected committed frames in the live WAL');
  durableSnapshot=durableRows(source);
  withDb(source,{readOnly:true},db=>db.prepare('VACUUM INTO ?').run(artifact));
  assert.deepEqual(durableRows(artifact),durableSnapshot,'backup must preserve every committed row value');
  assert.equal(existsSync(artifact+'-wal'),false);
  snapshot=evidence(artifact);
  const ops=[pendingEvent,completedEvent].map(operation);
  const reservations=[{id:pendingEvent.id,consumer,receipt_digest:null},{id:completedEvent.id,consumer,receipt_digest:digest}]
   .sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  assert.deepEqual(snapshot,{state:2,operations:ops,outbox:[{...ops[0],delivered:0},{...ops[1],delivered:1}],reservations});
  artifactDigest=sha256(readFileSync(artifact));
  assert.equal((await writer.handle(west,freeze('desk-later','later'))).ok,true);
  assert.equal(evidence(source).state,3);
  laterSourceRows=durableRows(source);
  assert.notDeepEqual(laterSourceRows,durableSnapshot,'later source commit must change durable evidence');
 }finally{writer.close()}

 renameSync(primary,join(root,'source-offline'));
 assert.equal(existsSync(source),false,'the original path must be unavailable');
 // Simulate a short copy as a separate disposable fixture. The trusted digest
 // is from the intact backup and must not be recalculated from the received file.
 const shortTransfer=join(root,'short-transfer.sqlite');
 const rejected=join(isolated,'rejected.sqlite');
 copyFileSync(artifact,shortTransfer,constants.COPYFILE_EXCL);
 truncateSync(shortTransfer,statSync(shortTransfer).size-1);
 assert.throws(()=>copyVerified(shortTransfer,rejected,artifactDigest),/backup copy digest mismatch/);
 assert.equal(existsSync(rejected),false,'a rejected short copy must be removed');
 // Equal-length corruption also has to fail, not just truncated transfers.
 const alteredTransfer=join(root,'altered-transfer.sqlite');
 const alteredBytes=readFileSync(artifact);
 alteredBytes[alteredBytes.length-1]^=1;
 writeFileSync(alteredTransfer,alteredBytes,{flag:'wx'});
 assert.equal(statSync(alteredTransfer).size,statSync(artifact).size);
 assert.throws(()=>copyVerified(alteredTransfer,rejected,artifactDigest),/backup copy digest mismatch/);
 assert.equal(existsSync(rejected),false,'a rejected altered copy must be removed');
 // A failed exclusive copy must not remove a pre-existing directory or its contents.
 const directoryTarget=join(isolated,'directory-target.sqlite');
 mkdirSync(directoryTarget);
 const marker=join(directoryTarget,'marker');
 writeFileSync(marker,'unrelated synthetic data',{flag:'wx'});
 assert.throws(()=>copyVerified(artifact,directoryTarget,artifactDigest));
 assert.equal(readFileSync(marker,'utf8'),'unrelated synthetic data');
 assert.equal(sha256(readFileSync(artifact)),artifactDigest);
 // An unavailable source must leave no target; a subsequent good copy must succeed.
 const missingSource=join(root,'missing-source.sqlite');
 const retryTarget=join(isolated,'retry-target.sqlite');
 assert.throws(()=>copyVerified(missingSource,retryTarget,artifactDigest),{code:'ENOENT'});
 assert.equal(existsSync(retryTarget),false);
 assert.equal(copyVerified(artifact,retryTarget,artifactDigest),retryTarget);
 assert.equal(sha256(readFileSync(retryTarget)),artifactDigest);
 rmSync(retryTarget);
 rmSync(directoryTarget,{recursive:true});
 assert.equal(existsSync(restored),false);
 assert.equal(existsSync(rejected+'-wal'),false);
 assert.equal(existsSync(rejected+'-shm'),false);
 assert.deepEqual(evidence(copyVerified(artifact,restored,artifactDigest)),snapshot);
 assert.deepEqual(durableRows(restored),durableSnapshot,'restored rows must match the backup boundary');
 assert.throws(()=>copyVerified(alteredTransfer,restored,artifactDigest),{code:'EEXIST'});
 assert.equal(sha256(readFileSync(restored)),artifactDigest,'exclusive copy must preserve the existing verified destination');
 withDelivery(restored,store=>{
  assert.deepEqual(store.pending().map(row),[pendingEvent]);
  assert.deepEqual(store.reserveDelivery(pendingEvent,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(store.reserveDelivery(completedEvent,consumer),{ok:true,state:'delivered'});
  assert.deepEqual(store.finishDelivery(completedEvent,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(store.finishDelivery(completedEvent,consumer,otherDigest),{ok:false,reason:'receipt_conflict'});
  assert.deepEqual(store.finishDelivery(pendingEvent,consumer,digest),{ok:false,reason:'unverified'});
 });

 const ready=openWorkspaceGateway(restored,{verifyPrincipal});
 try{
  assert.deepEqual(await ready.handle(east,read('desk-east')),{ok:true,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
  assert.deepEqual(await ready.handle(west,read('desk-west')),{ok:true,workspace:{workspaceId:'desk-west',active:false,epoch:1}});
  assert.deepEqual(await ready.handle(west,read('desk-later')),{ok:true,workspace:{workspaceId:'desk-later',active:true,epoch:0}});
  assert.deepEqual(await ready.handle(west,read('desk-east')),{ok:false,reason:'denied'});
  assert.deepEqual(await ready.handle(east,freeze('desk-east','first')),
   {ok:true,replayed:true,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
  assert.deepEqual(await ready.handle(west,freeze('desk-west','second')),
   {ok:true,replayed:true,workspace:{workspaceId:'desk-west',active:false,epoch:1}});
 }finally{ready.close()}
 assert.deepEqual(evidence(restored),snapshot,'replay must not modify the journal, outbox or receipt records');
 assert.deepEqual(durableRows(restored),durableSnapshot,'replay must not modify any durable row value');
 // Only the isolated synthetic copy may accept this new desired-state command.
 const thaw={version:1,kind:'workspace.thaw',workspaceId:'desk-west',requestId:'restored-thaw',expectedEpoch:1};
 const thawed={workspaceId:'desk-west',active:true,epoch:2};
 const resume=openWorkspaceGateway(restored,{verifyPrincipal});
 try{
  assert.deepEqual(await resume.handle(east,thaw),{ok:false,reason:'denied'});
  assert.deepEqual(await resume.handle(west,thaw),{ok:true,replayed:false,workspace:thawed});
 }finally{resume.close()}
 const resumed=evidence(restored);
 assert.deepEqual(resumed,{state:3,operations:[...snapshot.operations,operation(thawEvent)],
  outbox:[...snapshot.outbox,{...operation(thawEvent),delivered:0}],reservations:snapshot.reservations});
 const resumedRows=durableRows(restored);
 // The source and restored copy both reached revision 3, but on different
 // commands. Check the entire logical state, not only revision or projections.
 const expectedState=JSON.parse(durableSnapshot.state[0].payload);
 expectedState.workspaces['desk-west'].active=true;
 expectedState.workspaces['desk-west'].epoch=2;
 assert.deepEqual(resumedRows.state.map(({id,revision,payload})=>({id,revision,payload:JSON.parse(payload)})),
  [{id:1,revision:3,payload:expectedState}]);
 assert.equal(laterSourceRows.state[0].revision,resumedRows.state[0].revision);
 assert.notDeepEqual(JSON.parse(laterSourceRows.state[0].payload),expectedState);
 assert.equal(laterSourceRows.operations[2].id,eventFor('west','later',3).id);
 assert.equal(resumedRows.operations[2].id,thawEvent.id);
 assert.notEqual(laterSourceRows.operations[2].id,resumedRows.operations[2].id);
 assert.equal(resumedRows.operations[2].kind,'workspace.thaw');
 assert.deepEqual(resumedRows.operations.slice(0,2),durableSnapshot.operations);
 assert.deepEqual(resumedRows.outbox.slice(0,2),durableSnapshot.outbox);
 assert.deepEqual(resumedRows.receipts,durableSnapshot.receipts);
 const again=openWorkspaceGateway(restored,{verifyPrincipal});
 try{
  assert.deepEqual(await again.handle(west,thaw),{ok:true,replayed:true,workspace:thawed});
  // An old success is historical evidence, not the current desired state.
  assert.deepEqual(await again.handle(west,freeze('desk-west','second')),
   {ok:true,replayed:true,workspace:{workspaceId:'desk-west',active:false,epoch:1}});
  assert.deepEqual(await again.handle(west,read('desk-west')),{ok:true,workspace:thawed});
  assert.deepEqual(await again.handle(west,read('desk-later')),{ok:true,workspace:{workspaceId:'desk-later',active:true,epoch:0}});
  assert.deepEqual(await again.handle(east,read('desk-east')),{ok:true,workspace:{workspaceId:'desk-east',active:false,epoch:1}});
 }finally{again.close()}
 withDelivery(restored,store=>{
  assert.deepEqual(store.pending().map(row),[pendingEvent,thawEvent]);
  assert.deepEqual(store.reserveDelivery(pendingEvent,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(store.reserveDelivery(completedEvent,consumer),{ok:true,state:'delivered'});
 });
 assert.deepEqual(durableRows(restored),resumedRows,'replayed thaw must not add or modify durable rows');
 // A source-only event at the same revision must never be claimable on the
 // restored branch. Exercise only a synthetic receipt for its own thaw.
 withDelivery(restored,store=>{
  assert.deepEqual(store.reserveDelivery(sourceOnlyEvent,consumer),{ok:false,reason:'rejected'});
  assert.deepEqual(store.finishDelivery(sourceOnlyEvent,consumer,thawDigest),{ok:false,reason:'rejected'});
 });
 assert.deepEqual(durableRows(restored),resumedRows,'source-only event must not change restored history');
 withDelivery(restored,store=>{
  assert.deepEqual(store.reserveDelivery(thawEvent,consumer),{ok:true,state:'reserved'});
 });
 const reservedRows=durableRows(restored);
 const thawClaim={id:thawEvent.id,consumer,receipt_digest:null};
 const sortedReceipts=rows=>[...rows].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 assert.deepEqual(reservedRows,{...resumedRows,receipts:sortedReceipts([...resumedRows.receipts,thawClaim])});
 withDelivery(restored,store=>{
  assert.deepEqual(store.reserveDelivery(thawEvent,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(store.finishDelivery(thawEvent,'another-synthetic-consumer',thawDigest),{ok:false,reason:'rejected'});
  assert.deepEqual(store.finishDelivery(thawEvent,consumer,digest),{ok:false,reason:'unverified'});
 });
 assert.deepEqual(durableRows(restored),reservedRows,'refused receipts must not change any durable row');
 withDelivery(restored,store=>{
  assert.deepEqual(store.finishDelivery(thawEvent,consumer,thawDigest),{ok:true,replayed:false});
 });
 const finishedRows=durableRows(restored);
 assert.deepEqual(finishedRows,{...resumedRows,
  outbox:resumedRows.outbox.map(e=>e.id===thawEvent.id?{...e,delivered:1}:e),
  receipts:sortedReceipts([...resumedRows.receipts,{...thawClaim,receipt_digest:thawDigest}])});
 withDelivery(restored,store=>{
  assert.deepEqual(store.pending().map(row),[pendingEvent]);
  assert.deepEqual(store.reserveDelivery(thawEvent,consumer),{ok:true,state:'delivered'});
  assert.deepEqual(store.finishDelivery(thawEvent,consumer,thawDigest),{ok:true,replayed:true});
  assert.deepEqual(store.reserveDelivery(sourceOnlyEvent,consumer),{ok:false,reason:'rejected'});
  assert.deepEqual(store.reserveDelivery(pendingEvent,consumer),{ok:true,state:'reconcile'});
 });
 assert.deepEqual(durableRows(restored),finishedRows,'receipt replay must preserve all durable rows');
 // Recheck the completed restore, not just the original copied snapshot.
 const final=evidence(restored);
 assert.deepEqual(final,{...resumed,outbox:resumed.outbox.map(e=>e.id===thawEvent.id?{...e,delivered:1}:e),
  reservations:finishedRows.receipts});
 // The moved source is still an independent fixture; no restored write or
 // synthetic receipt may have altered its later committed history.
 assert.deepEqual(durableRows(join(root,'source-offline',basename(source))),laterSourceRows,
  'restored operations must not modify the moved source');
 assert.equal(existsSync(source),false);
 assert.equal(sha256(readFileSync(artifact)),artifactDigest,'restore must leave the backup artifact unchanged');
 report={ok:true,mode:'synthetic-offline',snapshotRevision:2,laterSourceRevision:3,
  journalRows:2,outboxRows:2,sourcePathUnavailable:true,outboxReservation:'reconcile',completedReceipt:'replay_and_conflict',
  backupUnchanged:true,restoredThaw:{revision:3,replayed:true,dispatched:false},completeRowsPreserved:true,
  finalRestore:{revision:final.state,journalRows:final.operations.length,outboxRows:final.outbox.length,
   pendingRows:final.outbox.filter(e=>e.delivered===0).length,completedRows:final.outbox.filter(e=>e.delivered===1).length,
   reservedReceipts:final.reservations.filter(e=>e.receipt_digest===null).length,
   completedReceipts:final.reservations.filter(e=>e.receipt_digest!==null).length,
   integrity:'ok',sourceRowsUnchanged:true},shortTransferRefused:true,sameSizeTransferRefused:true,rejectedCopiesRemoved:true,existingDestinationPreserved:true,integrity:'ok',tenantIsolation:'pass',replayWithoutDuplicate:'pass'};
}finally{
 rmSync(root,{recursive:true,force:true});
}
// Success is evidence of both the drill and its disposable fixture cleanup.
console.log(JSON.stringify(report));
