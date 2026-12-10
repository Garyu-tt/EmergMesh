import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ControlStore} from './store.mjs';
import {DatabaseSync} from 'node:sqlite';
import {initializeSchema,CONTROL_APPLICATION_ID,CONTROL_SCHEMA_VERSION} from './schema.mjs';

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
 for(const tagged of [false,true])for(const [damage,sql,reason] of [
 ['missing singleton','DELETE FROM control_state','missing_control_state'],
 ['extra index','CREATE INDEX extra ON operations(tenant)','unrecognized_control_layout'],
 ['extra trigger','CREATE TRIGGER extra AFTER INSERT ON operations BEGIN SELECT 1; END','unrecognized_control_layout']
])test(`schema refusal: ${tagged?'v1':'v0'} ${damage}`,()=>{
 const db=new DatabaseSync(':memory:');
 try{
  initializeSchema(db,()=>'{"original":true}');
  db.exec("INSERT INTO operations VALUES('op','t','a','move','hash','{}',1); INSERT INTO outbox(id,tenant,kind,revision) VALUES('op','t','move',1);");
  if(!tagged)db.exec('PRAGMA application_id=0; PRAGMA user_version=0;');
  db.exec(sql);
  const snapshot=()=>[
   db.prepare('PRAGMA application_id').get(),db.prepare('PRAGMA user_version').get(),
   db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY name').all(),
   ...['control_state','operations','outbox'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all())
  ];
  const before=snapshot();let calls=0;
  assert.throws(()=>initializeSchema(db,()=>{calls++;return '{}'}),new RegExp(reason));
  assert.deepEqual(snapshot(),before);assert.equal(calls,0);
  assert.equal(before[0].application_id,tagged?CONTROL_APPLICATION_ID:0);
  assert.equal(before[1].user_version,tagged?CONTROL_SCHEMA_VERSION:0);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }finally{db.close()}
});
 for(const [id,version,reason] of [
 [0,1,'unsupported_control_schema'],[0,-1,'unsupported_control_schema'],
 [CONTROL_APPLICATION_ID,0,'unsupported_control_schema'],[CONTROL_APPLICATION_ID,-1,'unsupported_control_schema'],
 [CONTROL_APPLICATION_ID,2,'unsupported_control_schema'],[123,0,'foreign_control_database'],
 [123,1,'foreign_control_database'],[123,99,'foreign_control_database']
 ])test(`schema header refusal: ${id}/${version}`,()=>{
  const db=new DatabaseSync(':memory:');
  try{
   initializeSchema(db,()=>'{"original":true}');
   db.exec("INSERT INTO operations VALUES('op','t','a','move','hash','{}',1); INSERT INTO outbox(id,tenant,kind,revision) VALUES('op','t','move',1);");
   db.exec(`PRAGMA application_id=${id}; PRAGMA user_version=${version};`);
   const snapshot=()=>[
    db.prepare('PRAGMA application_id').get(),db.prepare('PRAGMA user_version').get(),
    db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY name').all(),
    ...['control_state','operations','outbox'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all())
   ];
   const before=snapshot();let calls=0;
   assert.equal(before[0].application_id,id);assert.equal(before[1].user_version,version);
   assert.throws(()=>initializeSchema(db,()=>{calls++;return '{}'}),{message:reason});
   assert.deepEqual(snapshot(),before);assert.equal(calls,0);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
   db.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID}; PRAGMA user_version=${CONTROL_SCHEMA_VERSION};`);
   const restored=snapshot();initializeSchema(db,()=>{calls++;return '{}'});
   assert.deepEqual(snapshot(),restored);assert.equal(calls,0);
  }finally{db.close()}
 });
 for(const mode of ['empty','v0','v1'])test(`schema busy retry: ${mode}`,()=>{
  const dir=mkdtempSync(join(tmpdir(),'schema-busy-'));
  const path=join(dir,'control.db');
  let writer,reader;
  try{
   writer=new DatabaseSync(path);reader=new DatabaseSync(path);
   reader.exec('PRAGMA busy_timeout=0');
   if(mode!=='empty'){
    initializeSchema(writer,()=>'{"original":true}');
    if(mode==='v0')writer.exec('PRAGMA application_id=0; PRAGMA user_version=0');
   }
   const snapshot=db=>[
    db.prepare('PRAGMA application_id').get(),db.prepare('PRAGMA user_version').get(),
    db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY name').all(),
    ...(mode==='empty'?[]:[db.prepare('SELECT * FROM control_state').all()])
   ];
   const before=snapshot(reader);let calls=0;
   const payload=()=>{calls++;return '{"fresh":true}'};
   writer.exec('BEGIN IMMEDIATE');
   if(mode!=='empty')writer.exec("UPDATE control_state SET revision=7,payload='{}' WHERE id=1");
   assert.throws(()=>initializeSchema(reader,payload),/database is locked/);
   assert.equal(calls,0);assert.deepEqual(snapshot(reader),before);
   assert.throws(()=>reader.exec('BEGIN IMMEDIATE'),/database is locked/);
   if(mode!=='empty')assert.equal(writer.prepare('SELECT revision FROM control_state').get().revision,7);
   writer.exec('ROLLBACK');assert.deepEqual(snapshot(reader),before);
   initializeSchema(reader,payload);
   assert.equal(calls,mode==='empty'?1:0);
   assert.equal(reader.prepare('PRAGMA application_id').get().application_id,CONTROL_APPLICATION_ID);
   assert.equal(reader.prepare('PRAGMA user_version').get().user_version,CONTROL_SCHEMA_VERSION);
   assert.equal(reader.prepare('SELECT revision FROM control_state').get().revision,0);
   assert.equal(reader.prepare('SELECT payload FROM control_state').get().payload,mode==='empty'?'{"fresh":true}':'{"original":true}');
   reader.exec('BEGIN IMMEDIATE; ROLLBACK');
  }finally{
   try{reader?.close()}finally{try{writer?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
  }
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
}
