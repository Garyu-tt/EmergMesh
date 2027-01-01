import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ControlStore} from './store.mjs';
import {DatabaseSync} from 'node:sqlite';
import {CONTROL_APPLICATION_ID,CONTROL_SCHEMA_VERSION} from './schema.mjs';

const actor={id:'admin',tenant:'t1',allowed:true};
const handlers={
 initial:{workspaces:{w:{tenant:'t1',owner:'n1',epoch:1,active:true}}},
 authorize:(s,r,state)=>s.allowed===true&&state.workspaces[r.args?.workspace]?.tenant===s.tenant,
 transition:(state,kind,args)=>{
  const w=state.workspaces[args.workspace];
  if(!w?.active||w.epoch!==args.epoch)return {ok:false};
  if(kind==='move'){if(args.fenced!==true)return {ok:false};w.owner=args.target;w.epoch++;return {ok:true,epoch:w.epoch}}
  if(kind==='freeze'){w.active=false;return {ok:true}}
  if(kind==='fault'){w.owner='corrupt';throw Error('injected')}
  return {ok:false}
 }
};
const req=(id='move',expectedRevision=0)=>({id,kind:'move',expectedRevision,args:{workspace:'w',epoch:1,target:'n2',fenced:true}});
const cleanup = new WeakMap();
function fixture(t) {
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-'));
 const stores=[];
 cleanup.set(t,stores);
 t.after(()=>{
  try {
   for(const store of stores.reverse()) store.close();
  } finally {
   rmSync(dir,{recursive:true,force:true});
  }
 });
 return join(dir,'control.sqlite');
}
function use(t,path){
 const s=new ControlStore(path,handlers);
 cleanup.get(t).push(s);
 return s;
}
if(process.argv[2]==='crash-child'){
 const s=new ControlStore(process.argv[3],handlers);
 s.execute(actor,req(),{faultHook:phase=>{
  if(phase!==process.argv[4])return;
  // A synchronous marker identifies the exact crash boundary without closing SQLite.
  writeSync(1,'crash-phase:'+phase+'\n');
  process.kill(process.pid,'SIGKILL');
 }});
 s.close();
 process.exit(0);
}else{
 test('durable commit and reopen, replay does not repeat effect',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).revision,1)}finally{s.close()}
  const r=use(t,path);assert.equal(r.snapshot().state.workspaces.w.owner,'n2');assert.equal(r.execute(actor,req()).replayed,true);assert.equal(r.pending().length,1);assert.equal(r.snapshot().revision,1);
 });
 test('authorization precedes replay and tenant isolation',t=>{
  const s=use(t,fixture(t));assert.equal(s.execute(actor,req()).ok,true);assert.equal(s.execute({...actor,allowed:false},req()).reason,'authorization');assert.equal(s.execute({...actor,tenant:'t2'},req()).reason,'authorization');
 });
 test('ID collision and stale revision',t=>{
  const s=use(t,fixture(t));s.execute(actor,req());assert.equal(s.execute(actor,{...req(),args:{...req().args,target:'n3'}}).reason,'id_conflict');assert.equal(s.execute(actor,req('new')).reason,'revision_conflict');
 });
 test('two connections serialize optimistic changes',t=>{
  const path=fixture(t),a=use(t,path),b=use(t,path);assert.equal(a.execute(actor,req()).ok,true);assert.equal(b.execute(actor,{...req('freeze'),kind:'freeze'}).reason,'revision_conflict');assert.equal(b.snapshot().revision,1);
 });
 test('exception rolls back all records',t=>{
  const s=use(t,fixture(t));assert.throws(()=>s.execute(actor,{...req(),kind:'fault'}),/injected/);assert.equal(s.snapshot().state.workspaces.w.owner,'n1');assert.equal(s.snapshot().revision,0);assert.equal(s.pending().length,0);
 });
 test('unfenced move does not commit',t=>{
  const s=use(t,fixture(t));assert.equal(s.execute(actor,{...req(),args:{...req().args,fenced:false}}).reason,'transition_rejected');assert.equal(s.snapshot().revision,0);
 });
 test('outbox acknowledgement persists',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{s.execute(actor,req());assert.equal(s.acknowledge('move',2),false);assert.equal(s.acknowledge('move',1),true)}finally{s.close()}
  const r=use(t,path);assert.equal(r.pending().length,0);assert.equal(r.acknowledge('move',1),true);
 });
 test('adopt exact v0 without replacing the persisted journal or outbox',t=>{
  const path=fixture(t);
  const initialStore=new ControlStore(path,handlers);
  try{assert.equal(initialStore.execute(actor,req()).ok,true)}finally{initialStore.close()}
  const raw=new DatabaseSync(path);
  try{
   assert.equal(raw.prepare('PRAGMA application_id').get().application_id,CONTROL_APPLICATION_ID);
   assert.equal(raw.prepare('PRAGMA user_version').get().user_version,CONTROL_SCHEMA_VERSION);
   raw.exec('PRAGMA application_id=0; PRAGMA user_version=0;');
  }finally{raw.close()}
  const migrated=use(t,path);
  assert.equal(migrated.snapshot().revision,1);
  assert.equal(migrated.execute(actor,req()).replayed,true);
  assert.deepEqual(migrated.pending().map(x=>[x.id,x.revision]),[['move',1]]);
  const peer=use(t,path);assert.equal(peer.snapshot().state.workspaces.w.owner,'n2');
 });
 test('reject a foreign database and leave its content and journal mode intact',t=>{
  const path=fixture(t);
  const raw=new DatabaseSync(path);
  try{
   raw.exec('CREATE TABLE notes(v TEXT); INSERT INTO notes VALUES (\'keep\');');
   assert.throws(()=>new ControlStore(path,handlers),/unrecognized_control_layout/);
   assert.equal(raw.prepare('SELECT v FROM notes').get().v,'keep');
   assert.equal(raw.prepare('PRAGMA application_id').get().application_id,0);
   assert.equal(raw.prepare('PRAGMA user_version').get().user_version,0);
   assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
   raw.exec('PRAGMA application_id=123;');
   assert.throws(()=>new ControlStore(path,handlers),/foreign_control_database/);
  }finally{raw.close()}
 });
 test('reject future and altered formats instead of initializing or downgrading',t=>{
  const path=fixture(t);
  const first=new ControlStore(path,handlers);first.close();
  const raw=new DatabaseSync(path);
  try{
   raw.exec('PRAGMA user_version=99;');
   assert.throws(()=>new ControlStore(path,handlers),/unsupported_control_schema/);
   assert.equal(raw.prepare('PRAGMA user_version').get().user_version,99);
   raw.exec('PRAGMA user_version=1; CREATE VIEW extra AS SELECT * FROM control_state;');
   assert.throws(()=>new ControlStore(path,handlers),/unrecognized_control_layout/);
   assert.equal(raw.prepare('SELECT revision FROM extra').get().revision,0);
  }finally{raw.close()}
 });
 test('failed initialization rolls back schema, version and application identifier',t=>{
  const path=fixture(t);
  assert.throws(()=>new ControlStore(path,{...handlers,initial:()=>null}),/invalid_json/);
  const raw=new DatabaseSync(path);
  try{
   assert.equal(raw.prepare('PRAGMA application_id').get().application_id,0);
   assert.equal(raw.prepare('PRAGMA user_version').get().user_version,0);
   assert.equal(raw.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n,0);
  }finally{raw.close()}
  assert.equal(use(t,path).snapshot().revision,0);
 });
 test('open readers observe a newly committed snapshot after writer commit',t=>{
  const path=fixture(t),store=use(t,path),peer=use(t,path),writer=new DatabaseSync(path);
  try{
   assert.equal(peer.snapshot().revision,0);
   writer.exec('BEGIN IMMEDIATE');
   writer.prepare('UPDATE control_state SET revision=1,payload=? WHERE id=1').run(
    JSON.stringify({workspaces:{w:{tenant:'t1',owner:'n2',epoch:2,active:true}}}));
   writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(
    'external','t1','admin','move','fingerprint',JSON.stringify({ok:true}),1);
   writer.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(
    'external','t1','move',1);
   assert.equal(store.snapshot().revision,0);
   assert.equal(store.snapshot().state.workspaces.w.owner,'n1');
   assert.deepEqual(store.pending(),[]);
   writer.exec('COMMIT');
   assert.equal(store.snapshot().revision,1);
   assert.equal(store.snapshot().state.workspaces.w.owner,'n2');
   assert.deepEqual(store.pending().map(x=>[x.id,x.revision]),[['external',1]]);
   assert.equal(peer.snapshot().revision,1);
   assert.equal(peer.snapshot().state.workspaces.w.owner,'n2');
   assert.deepEqual(peer.pending().map(x=>[x.id,x.revision]),[['external',1]]);
  }finally{
   try{writer.exec('ROLLBACK')}catch{}
   writer.close();
  }
 });
 test('WAL reader transaction keeps its snapshot until the read transaction ends',t=>{
  const path=fixture(t),store=use(t,path),reader=new DatabaseSync(path),writer=new DatabaseSync(path);
  try{
   reader.exec('BEGIN');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,0);
   writer.exec('BEGIN IMMEDIATE');
   writer.prepare('UPDATE control_state SET revision=1,payload=? WHERE id=1').run(
    JSON.stringify({workspaces:{w:{tenant:'t1',owner:'n2',epoch:2,active:true}}}));
   writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(
    'snapshot','t1','admin','move','fingerprint',JSON.stringify({ok:true}),1);
   writer.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(
    'snapshot','t1','move',1);
   writer.exec('COMMIT');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,0);
   assert.equal(store.snapshot().revision,1);
   reader.exec('COMMIT');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,1);
   assert.deepEqual(store.pending().map(x=>[x.id,x.revision]),[['snapshot',1]]);
  }finally{
   try{reader.exec('ROLLBACK')}catch{}
   try{writer.exec('ROLLBACK')}catch{}
   reader.close();
   writer.close();
  }
 });
 test('WAL reader survives writer rollback before observing a later commit',t=>{
  const path=fixture(t),store=use(t,path),reader=new DatabaseSync(path),writer=new DatabaseSync(path);
  try{
   reader.exec('BEGIN');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,0);
   writer.exec('BEGIN IMMEDIATE');
   writer.prepare('UPDATE control_state SET revision=1,payload=? WHERE id=1').run(
    JSON.stringify({workspaces:{w:{tenant:'t1',owner:'rolled-back',epoch:2,active:true}}}));
   writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(
    'rolled-back','t1','admin','move','rollback-fingerprint',JSON.stringify({ok:true}),1);
   writer.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(
    'rolled-back','t1','move',1);
   writer.exec('ROLLBACK');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,0);
   assert.equal(store.snapshot().state.workspaces.w.owner,'n1');
   assert.deepEqual(store.pending(),[]);
   writer.exec('BEGIN IMMEDIATE');
   writer.prepare('UPDATE control_state SET revision=1,payload=? WHERE id=1').run(
    JSON.stringify({workspaces:{w:{tenant:'t1',owner:'committed',epoch:3,active:true}}}));
   writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(
    'committed-after-rollback','t1','admin','move','commit-fingerprint',JSON.stringify({ok:true}),1);
   writer.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(
    'committed-after-rollback','t1','move',1);
   writer.exec('COMMIT');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,0);
   assert.equal(store.snapshot().state.workspaces.w.owner,'committed');
   assert.deepEqual(store.pending().map(x=>x.id),['committed-after-rollback']);
   reader.exec('COMMIT');
   assert.equal(reader.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,1);
   assert.equal(reader.prepare('SELECT payload FROM control_state WHERE id=1').get().payload.includes('committed'),true);
  }finally{
   try{reader.exec('ROLLBACK')}catch{}
   try{writer.exec('ROLLBACK')}catch{}
   reader.close();
   writer.close();
  }
 });
 test('readers observe only committed state while a writer holds an uncommitted update',t=>{
  const path=fixture(t),store=use(t,path),blocker=new DatabaseSync(path);
  try{
   blocker.exec('BEGIN IMMEDIATE');
   blocker.prepare('UPDATE control_state SET payload=? WHERE id=1').run(
    JSON.stringify({workspaces:{w:{tenant:'t1',owner:'uncommitted',epoch:99,active:true}}}));
   assert.equal(store.snapshot().state.workspaces.w.owner,'n1');
   assert.equal(store.snapshot().revision,0);
   assert.deepEqual(store.pending(),[]);
  }finally{
   blocker.exec('ROLLBACK');
   blocker.close();
  }
  assert.equal(store.snapshot().state.workspaces.w.owner,'n1');
  assert.equal(store.snapshot().revision,0);
 });
 for(const phase of ['before_commit','after_commit'])test('SIGKILL '+phase+' then recover',t=>{
  const path=fixture(t);const init=new ControlStore(path,handlers);init.close();
  const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'crash-child',path,phase],{timeout:10000});
  assert.ifError(child.error);
  assert.equal(String(child.stdout).trim(),'crash-phase:'+phase,String(child.stderr));
  // Windows forcefully terminates but reports an exit code, not a POSIX signal.
  if(process.platform==='win32'){
   assert.equal(child.signal,null);
   assert.equal(child.status,1,String(child.stderr));
  }else{
   assert.equal(child.signal,'SIGKILL',String(child.stderr));
   assert.equal(child.status,null);
  }
  const r=use(t,path);
  const committed=phase==='after_commit';
  assert.equal(r.snapshot().revision,committed?1:0);assert.equal(r.pending().length,committed?1:0);assert.equal(r.snapshot().state.workspaces.w.owner,committed?'n2':'n1');
  const retry=r.execute(actor,req());assert.equal(retry.ok,true);assert.equal(retry.replayed===true,committed);assert.equal(r.snapshot().revision,1);assert.equal(r.pending().length,1);
 });

 test('busy writer prevents first-open schema mutation and permits clean retry',t=>{
  const path=fixture(t),blocker=new DatabaseSync(path);
  try{
   blocker.exec('BEGIN IMMEDIATE');
   assert.throws(()=>new ControlStore(path,handlers),/busy|locked/i);
   assert.deepEqual([blocker.prepare('PRAGMA application_id').get().application_id,
    blocker.prepare('PRAGMA user_version').get().user_version],[0,0]);
   assert.equal(blocker.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
  }finally{
   blocker.exec('ROLLBACK');
   blocker.close();
  }
  const recovered=use(t,path);
  const check=new DatabaseSync(path,{readOnly:true});
  try{
   assert.deepEqual([check.prepare('PRAGMA application_id').get().application_id,
    check.prepare('PRAGMA user_version').get().user_version],[0x454d5348,1]);
   assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,3);
  }finally{check.close()}
  assert.equal(recovered.snapshot().revision,0);
 });
}
