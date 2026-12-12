import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ControlStore} from './store.mjs';
import {requireWal} from './sqlite-wal.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';

const actor={id:'admin',tenant:'t1',allowed:true};
const receipt="a".repeat(64);
const event={id:"move",tenant:"t1",kind:"move",revision:1};
const handlers={
 verifyReceipt:e=>e.digest===receipt||e.digest==="b".repeat(64),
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
function inspect(t,path){
 const db=new DatabaseSync(path,{readOnly:true});
 cleanup.get(t).push(db);
 return db;
}
// Independent fixture for the released, unversioned R04 SQL layout.
function legacy(db){
 db.exec(`CREATE TABLE IF NOT EXISTS control_state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0), payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY REFERENCES operations(id), tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)));`);
}
const meta=db=>[db.prepare('PRAGMA application_id').get().application_id,db.prepare('PRAGMA user_version').get().user_version];
if(process.argv[2]==='race-child'){
 const s=new ControlStore(process.argv[3],handlers);
 const [mode,identity]=process.argv.slice(4);
 process.once('message',message=>{
  try{
   assert.equal(message,'go');
   let result;
   if(mode==='finish')result=s.finishDelivery(event,'worker',identity);
   else if(mode==='claim')result=s.reserveDelivery(event,identity);
   else result=s.execute(actor,req(identity));
   console.log(JSON.stringify(result));
  }finally{s.close();process.disconnect()}
 });
 process.send('ready');
}else if(process.argv[2]==='wal-child'){
 const db=new DatabaseSync(process.argv[3]);
 try{requireWal(db)}finally{db.close()}
}else if(process.argv[2]==='open-child'){
 const s=new ControlStore(process.argv[3],handlers);
 console.log(s.snapshot().revision);
 s.close();
}else if(process.argv[2]==='reserve-child'){
 const s=new ControlStore(process.argv[3],handlers);
 assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'reserved'});
 writeSync(1,'crash-phase:after_reservation\n');
 process.kill(process.pid,'SIGKILL');
}else if(process.argv[2]==='crash-child'){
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
 for(const walFails of [false,true])for(const closeFails of [false,true])test('WAL timeout restoration failure closes store (WAL failure '+walFails+', close failure '+closeFails+')',t=>{
  const path=fixture(t);
  const primary=Object.assign(Error('injected WAL IOERR'),{code:'ERR_SQLITE_ERROR',errcode:10});
  const restoreError=Error('injected timeout restoration failure'),closeError=Error('injected close failure');
  const originalExec=DatabaseSync.prototype.exec,originalPrepare=DatabaseSync.prototype.prepare,originalClose=DatabaseSync.prototype.close;
  const events=[];
  const exec=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
   if(sql==='COMMIT'||sql==='ROLLBACK')events.push(sql);
   if(sql==='PRAGMA busy_timeout=5000'){events.push('restore');throw restoreError}
   return originalExec.call(this,sql);
  });
  const prepare=t.mock.method(DatabaseSync.prototype,'prepare',function(sql){
   if(sql==='PRAGMA journal_mode=WAL'){events.push('wal');if(walFails)throw primary}
   return originalPrepare.call(this,sql);
  });
  const close=t.mock.method(DatabaseSync.prototype,'close',function(){
   events.push('close');originalClose.call(this);if(closeFails)throw closeError;
  });
  try{
   assert.throws(()=>new ControlStore(path,handlers),error=>{
    let walError=error;
    if(closeFails){
     assert.ok(error instanceof AggregateError);
     assert.equal(error.errors.length,2);
     assert.equal(error.errors[1],closeError);
     walError=error.errors[0];assert.equal(error.cause,walError);
    }
    if(walFails){
     assert.ok(walError instanceof AggregateError);
     assert.equal(walError.cause,primary);
     assert.deepEqual(walError.errors,[primary,restoreError]);
    }else assert.equal(walError,restoreError);
    return true;
   });
   assert.deepEqual(events,['COMMIT','wal','restore','close']);
  }finally{close.mock.restore();prepare.mock.restore();exec.mock.restore()}
  const db=new DatabaseSync(path,{readOnly:true});
  try{
   assert.deepEqual(meta(db),[0x454d4347,2]);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,walFails?'delete':'wal');
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.deepEqual(JSON.parse(db.prepare('SELECT payload FROM control_state').get().payload),handlers.initial);
  }finally{db.close()}
  const recovered=new ControlStore(path,{...handlers,initial:undefined});
  try{assert.deepEqual(recovered.snapshot(),{revision:0,state:handlers.initial})}finally{recovered.close()}
 });
 for(const preexisting of [false,true])for(const closeFails of [false,true])test('WAL refusal preserves committed schema (legacy '+preexisting+', close failure '+closeFails+')',t=>{
  const path=fixture(t);
  if(preexisting){
   const old=new DatabaseSync(path);
   try{legacy(old);old.prepare('INSERT INTO control_state VALUES(1,0,?)').run(JSON.stringify(handlers.initial))}finally{old.close()}
  }
  const primary=Object.assign(Error('injected WAL IOERR'),{code:'ERR_SQLITE_ERROR',errcode:10});
  const closeError=Error('injected close failure');
  const originalExec=DatabaseSync.prototype.exec,originalPrepare=DatabaseSync.prototype.prepare,originalClose=DatabaseSync.prototype.close;
  const events=[];
  const exec=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
   if(sql==='COMMIT'||sql==='ROLLBACK')events.push(sql);
   return originalExec.call(this,sql);
  });
  const prepare=t.mock.method(DatabaseSync.prototype,'prepare',function(sql){
   if(sql==='PRAGMA journal_mode=WAL'){events.push('wal');throw primary}
   return originalPrepare.call(this,sql);
  });
  const close=t.mock.method(DatabaseSync.prototype,'close',function(){
   events.push('close');
   const timeout=originalPrepare.call(this,'PRAGMA busy_timeout').get().timeout;
   originalClose.call(this);
   assert.equal(timeout,5000);
   if(closeFails)throw closeError;
  });
  try{
   assert.throws(()=>new ControlStore(path,handlers),error=>{
    if(!closeFails)return error===primary;
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause,primary);
    assert.equal(error.errors.length,2);
    assert.equal(error.errors[0],primary);
    assert.equal(error.errors[1],closeError);
    return true;
   });
   assert.deepEqual(events,['COMMIT','wal','close']);
  }finally{close.mock.restore();prepare.mock.restore();exec.mock.restore()}
  const db=new DatabaseSync(path,{readOnly:true});
  try{
   assert.deepEqual(meta(db),[0x454d4347,2]);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
   assert.deepEqual(JSON.parse(db.prepare('SELECT payload FROM control_state').get().payload),handlers.initial);
  }finally{db.close()}
  const recovered=new ControlStore(path,{...handlers,initial:undefined});
  try{assert.deepEqual(recovered.snapshot(),{revision:0,state:handlers.initial})}finally{recovered.close()}
 });
 test('failed store construction preserves its primary error even if close fails',t=>{
  const originalClose=DatabaseSync.prototype.close;
  for(const primary of [Error('injected initialization failure'),undefined])for(const closeFails of [false,true]){
   const closeError=Error('injected close failure');
   let closes=0;
   const setup=t.mock.method(DatabaseSync.prototype,'exec',()=>{throw primary});
   const close=t.mock.method(DatabaseSync.prototype,'close',function(){
    closes++;originalClose.call(this);
    if(closeFails)throw closeError;
   });
   try{
    let caught=false;
    try{new ControlStore(':memory:',handlers)}catch(error){
     caught=true;
     if(closeFails){
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause,primary);
      assert.deepEqual(error.errors,[primary,closeError]);
     }else assert.equal(error,primary);
    }
    assert.equal(caught,true);
    assert.equal(closes,1);
   }finally{close.mock.restore();setup.mock.restore()}
  }
 });
 for(const closeFails of [false,true])test('failed schema DDL rolls back before closing (close failure '+closeFails+')',t=>{
  const path=fixture(t);
  const primary=Error('injected failure after DDL'),closeError=Error('injected close failure');
  const originalExec=DatabaseSync.prototype.exec,originalClose=DatabaseSync.prototype.close;
  const events=[];
  const exec=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
   const result=originalExec.call(this,sql);
   if(sql.startsWith('CREATE TABLE operations ')){
    events.push('ddl');
    throw primary;
   }
   if(sql==='ROLLBACK')events.push('rollback');
   return result;
  });
  const close=t.mock.method(DatabaseSync.prototype,'close',function(){
   events.push('close');
   originalClose.call(this);
   if(closeFails)throw closeError;
  });
  try{
   assert.throws(()=>new ControlStore(path,handlers),error=>{
    if(!closeFails)return error===primary;
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause,primary);
    assert.deepEqual(error.errors,[primary,closeError]);
    return true;
   });
   assert.deepEqual(events,['ddl','rollback','close']);
  }finally{close.mock.restore();exec.mock.restore()}
  const db=new DatabaseSync(path);
  try{
   assert.deepEqual(meta(db),[0,0]);
   assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close()}
  assert.deepEqual(use(t,path).snapshot(),{revision:0,state:handlers.initial});
 });
 for(const closeFails of [false,true])test('failed schema rollback preserves all errors (close failure '+closeFails+')',t=>{
  const path=fixture(t);
  const primary=Error('injected failure after DDL'),rollbackError=Error('injected rollback failure'),closeError=Error('injected close failure');
  const originalExec=DatabaseSync.prototype.exec,originalClose=DatabaseSync.prototype.close;
  const events=[];
  const exec=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
   if(sql==='ROLLBACK'){events.push('rollback');throw rollbackError}
   const result=originalExec.call(this,sql);
   if(sql.startsWith('CREATE TABLE operations ')){events.push('ddl');throw primary}
   return result;
  });
  const close=t.mock.method(DatabaseSync.prototype,'close',function(){
   events.push('close');originalClose.call(this);if(closeFails)throw closeError;
  });
  try{
   assert.throws(()=>new ControlStore(path,handlers),error=>{
    if(closeFails){
     assert.ok(error instanceof AggregateError);
     assert.equal(error.errors[1],closeError);
     assert.equal(error.cause,error.errors[0]);
     error=error.cause;
    }
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause,primary);
    assert.deepEqual(error.errors,[primary,rollbackError]);
    return true;
   });
   assert.deepEqual(events,['ddl','rollback','close']);
  }finally{close.mock.restore();exec.mock.restore()}
  const db=new DatabaseSync(path);
  try{
   assert.deepEqual(meta(db),[0,0]);
   assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close()}
  assert.deepEqual(use(t,path).snapshot(),{revision:0,state:handlers.initial});
 });
 for(const closeFails of [false,true])test('failed schema BEGIN does not roll back an unowned transaction (close failure '+closeFails+')',t=>{
  const path=fixture(t);
  const holder=new DatabaseSync(path);
  holder.exec('BEGIN IMMEDIATE');
  const closeError=Error('injected close failure');
  const originalExec=DatabaseSync.prototype.exec,originalClose=DatabaseSync.prototype.close;
  let primary;
  const events=[];
  const exec=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
   if(sql==='BEGIN IMMEDIATE'){
    events.push('begin');
    try{return originalExec.call(this,sql)}catch(error){primary=error;throw error}
   }
   if(sql==='ROLLBACK')events.push('rollback');
   const result=originalExec.call(this,sql);
   // Real competing writer, but no five-second busy wait in this test.
   if(sql.startsWith('PRAGMA busy_timeout='))originalExec.call(this,'PRAGMA busy_timeout=0');
   return result;
  });
  const close=t.mock.method(DatabaseSync.prototype,'close',function(){
   events.push('close');originalClose.call(this);if(closeFails)throw closeError;
  });
  try{
   try{
    assert.throws(()=>new ControlStore(path,handlers),error=>{
     assert.equal(primary?.errcode,5);
     if(!closeFails)return error===primary;
     assert.ok(error instanceof AggregateError);
     assert.equal(error.cause,primary);
     assert.deepEqual(error.errors,[primary,closeError]);
     return true;
    });
    assert.deepEqual(events,['begin','close']);
   }finally{close.mock.restore();exec.mock.restore()}
   assert.deepEqual(meta(holder),[0,0]);
   assert.equal(holder.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
  }finally{try{holder.exec('ROLLBACK')}finally{holder.close()}}
  assert.deepEqual(use(t,path).snapshot(),{revision:0,state:handlers.initial});
 });
 for(const rollbackFails of [false,true])for(const closeFails of [false,true])test('native schema COMMIT busy rolls back owned transaction (rollback failure '+rollbackFails+', close failure '+closeFails+')',t=>{
  const path=fixture(t);
  const holder=new DatabaseSync(path);
  const closeError=Error('injected close failure'),rollbackError=Error('injected rollback failure');
  const originalExec=DatabaseSync.prototype.exec,originalClose=DatabaseSync.prototype.close;
  let primary;
  const events=[];
  try{
   holder.exec('PRAGMA journal_mode=DELETE; BEGIN');
   holder.prepare('SELECT count(*) FROM sqlite_schema').get();
   const exec=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    if(sql==='COMMIT'){
     events.push('commit');
     try{return originalExec.call(this,sql)}catch(error){primary=error;throw error}
    }
    if(sql==='ROLLBACK'){
     events.push('rollback');
     if(rollbackFails)throw rollbackError;
    }
    const result=originalExec.call(this,sql);
    if(sql.startsWith('PRAGMA busy_timeout='))originalExec.call(this,'PRAGMA busy_timeout=0');
    return result;
   });
   const close=t.mock.method(DatabaseSync.prototype,'close',function(){
    events.push('close');originalClose.call(this);if(closeFails)throw closeError;
   });
   try{
    assert.throws(()=>new ControlStore(path,handlers),error=>{
     assert.equal(primary?.errcode,5);
     if(closeFails){
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[1],closeError);
      assert.equal(error.cause,error.errors[0]);
      error=error.cause;
     }
     if(!rollbackFails)return error===primary;
     assert.ok(error instanceof AggregateError);
     assert.equal(error.cause,primary);
     assert.deepEqual(error.errors,[primary,rollbackError]);
     return true;
    });
    assert.deepEqual(events,['commit','rollback','close']);
   }finally{close.mock.restore();exec.mock.restore()}
   holder.exec('ROLLBACK');
   assert.deepEqual(meta(holder),[0,0]);
   assert.equal(holder.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
   assert.equal(holder.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{holder.close()}
  assert.deepEqual(use(t,path).snapshot(),{revision:0,state:handlers.initial});
 });
 test('sparse initial state is refused before schema creation',t=>{
  const path=fixture(t);
  const opts={authorize:()=>true,transition:()=>({ok:true})};
  for(const values of [Array(1),[1,,2]])
   assert.throws(()=>new ControlStore(path,{...opts,initial:{values}}),/invalid_json/);
  const db=new DatabaseSync(path);try{
   assert.deepEqual(meta(db),[0,0]);
   assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
  }finally{db.close()}
  const s=new ControlStore(path,{...opts,initial:{values:[null,[]]}});cleanup.get(t).push(s);
  assert.deepEqual(s.snapshot(),{revision:0,state:{values:[null,[]]}});
 });
 test('sparse request cannot collide with existing replay',t=>{
  const path=fixture(t);let calls=0;
  const s=new ControlStore(path,{initial:{},authorize:()=>true,transition:()=>{calls++;return {ok:true}}});cleanup.get(t).push(s);
  const command={id:'array',kind:'array',expectedRevision:0,args:{values:[]}};
  assert.equal(s.execute(actor,command).ok,true);
  const inherited=Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:1}));
  for(const values of [Array(1),[1,,2],inherited])
   assert.deepEqual(s.execute(actor,{...command,args:{values}}),{ok:false,reason:'invalid_payload'});
  assert.equal(s.execute(actor,command).replayed,true);
  assert.equal(calls,1);assert.equal(s.snapshot().revision,1);assert.equal(s.pending().length,1);
 });
 test('dense nested arrays preserve canonical identity without calling custom map',t=>{
  const path=fixture(t);let calls=0;
  const s=new ControlStore(path,{initial:{},authorize:()=>true,transition:(state,kind,args)=>{calls++;state.values=args.values;return {ok:true}}});cleanup.get(t).push(s);
  const values=[{b:2,a:1},[null,false],[]];
  Object.defineProperty(values,'map',{value:()=>{throw Error('unexpected_map')}});
  const command={id:'array',kind:'array',expectedRevision:0,args:{values}};
  assert.equal(s.execute(actor,command).ok,true);
  assert.equal(s.execute(actor,{...command,args:{values:[{a:1,b:2},[null,false],[]]}}).replayed,true);
  assert.deepEqual(s.snapshot().state,{values:[{a:1,b:2},[null,false],[]]});assert.equal(calls,1);
 });
 for(const target of ['state','result'])test('sparse transition '+target+' rolls back durable writes',t=>{
  const path=fixture(t);let malformed=true;
  const opts={initial:{values:[]},authorize:()=>true,transition:state=>{
   state.values=malformed&&target==='state'?Array(2):[1];
   return {ok:true,values:malformed&&target==='result'?Array(1):[1]};
  }};
  const s=new ControlStore(path,opts);cleanup.get(t).push(s);
  const command={id:'array',kind:'array',expectedRevision:0,args:{}};
  assert.throws(()=>s.execute(actor,command),/invalid_json/);
  assert.deepEqual(s.snapshot(),{revision:0,state:{values:[]}});assert.deepEqual(s.pending(),[]);
  const db=inspect(t,path);assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  malformed=false;assert.equal(s.execute(actor,command).revision,1);
  const reopened=new ControlStore(path,opts);cleanup.get(t).push(reopened);
  assert.equal(reopened.execute(actor,command).replayed,true);assert.equal(reopened.pending().length,1);
 });
 test('canonical records reject accessors, hidden fields, symbols and proxies before replay',t=>{
  const s=use(t,fixture(t));
  assert.equal(s.execute(actor,req()).ok,true);
  let reads=0,traps=0;
  const args=req().args;
  const malformed=[
   Object.defineProperty({...args},'target',{enumerable:true,get(){reads++;return args.target}}),
   Object.defineProperty({...args},'hidden',{value:1}),
   {...args,[Symbol('hidden')]:1},
   new Proxy({...args},{getPrototypeOf(target){traps++;return Reflect.getPrototypeOf(target)}})
  ];
  for(const value of malformed)assert.equal(s.execute(actor,{...req(),args:value}).reason,'invalid_payload');
  assert.equal(reads,0);assert.equal(traps,0);
  assert.equal(s.snapshot().revision,1);assert.equal(s.pending().length,1);
  assert.equal(s.execute(actor,{...req(),args:Object.freeze({...args})}).replayed,true);
 });
 test('canonical records reject malformed initial state without tagging database',t=>{
  const path=fixture(t);
  assert.throws(()=>new ControlStore(path,{...handlers,initial:{...handlers.initial,[Symbol('hidden')]:1}}),/invalid_json/);
  const s=use(t,path);assert.equal(s.snapshot().revision,0);
 });
 for(const location of ['state','result'])test('canonical records roll back malformed transition '+location,t=>{
  const path=fixture(t);
  const s=new ControlStore(path,{...handlers,transition:(state,kind,args,subject)=>{
   const result=handlers.transition(state,kind,args,subject);
   Object.defineProperty(location==='state'?state:result,'hidden',{value:1});
   return result;
  }});
  try{
   assert.throws(()=>s.execute(actor,req()),/invalid_json/);
   assert.equal(s.snapshot().revision,0);
   assert.equal(s.snapshot().state.workspaces.w.owner,'n1');
   assert.deepEqual(s.pending(),[]);
   const db=inspect(t,path);
   assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  }finally{s.close()}
  const reopened=use(t,path);assert.equal(reopened.execute(actor,req()).ok,true);
 });
 test('canonical arrays reject proxies and accessor indices without invoking traps',t=>{
  const path=fixture(t);let calls=0,reads=0;
  const s=new ControlStore(path,{initial:{},authorize:()=>true,transition:()=>{calls++;return {ok:true}}});cleanup.get(t).push(s);
  const command={id:'proxy-array',kind:'array',expectedRevision:0,args:{values:[1]}};
  assert.equal(s.execute(actor,command).ok,true);
  const revoked=Proxy.revocable([1],{});revoked.revoke();
  const proxy=new Proxy([1],{get(target,key){reads++;return Reflect.get(target,key)}});
  const accessor=[1];Object.defineProperty(accessor,'0',{get(){reads++;return 1}});
  for(const values of [proxy,revoked.proxy,accessor])
   assert.deepEqual(s.execute(actor,{...command,args:{values}}),{ok:false,reason:'invalid_payload'});
  assert.equal(reads,0);assert.equal(calls,1);
  assert.equal(s.execute(actor,command).replayed,true);
  assert.equal(s.snapshot().revision,1);assert.equal(s.pending().length,1);
 });
 test('command producer refuses identities outside the delivery contract before authorization',t=>{
  const path=fixture(t);let policyCalls=0;
  const s=new ControlStore(path,{initial:{},authorize:()=>{policyCalls++;return true},transition:()=>({ok:true}),verifyReceipt:()=>true});
  cleanup.get(t).push(s);
  const long='x'.repeat(129),limit='x'.repeat(128);
  const command={id:limit,kind:limit,expectedRevision:0,args:{}};
  const principal={id:'actor',tenant:limit};
  for(const [subject,request] of [
   [{...principal,tenant:long},command],
   [principal,{...command,id:long}],
   [principal,{...command,kind:long}]
  ])assert.deepEqual(s.execute(subject,request),{ok:false,reason:'invalid'});
  assert.equal(policyCalls,0);
  assert.deepEqual(s.snapshot(),{revision:0,state:{}});
  assert.deepEqual(s.pending(),[]);
  const db=inspect(t,path);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(s.execute(principal,command).ok,true);
  const [pending]=s.pending();
  assert.equal(pending.id,limit);assert.equal(pending.kind,limit);assert.equal(pending.tenant,limit);
  assert.deepEqual(s.reserveDelivery(pending,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(s.finishDelivery(pending,'worker',receipt),{ok:true,replayed:false});
  assert.deepEqual(s.pending(),[]);
  const reopened=new ControlStore(path,{authorize:()=>true,transition:()=>({ok:true}),verifyReceipt:()=>true});
  cleanup.get(t).push(reopened);
  assert.equal(reopened.execute(principal,command).replayed,true);
  assert.deepEqual(reopened.finishDelivery(pending,'worker',receipt),{ok:true,replayed:true});
 });
 test('lossy SQLite identities are refused before command authorization or delivery writes',t=>{
  const path=fixture(t);let policyCalls=0,verifyCalls=0;
  const opts={initial:{},authorize:()=>{policyCalls++;return true},transition:()=>({ok:true}),verifyReceipt:()=>{verifyCalls++;return true}};
  const s=new ControlStore(path,opts);cleanup.get(t).push(s);
  const principal={id:'actor-😀',tenant:'tenant-東京'};
  const command={id:'cmd-😀',kind:'kind-é',expectedRevision:0,args:{}};
  const invalid=['a\0b','a\ud800b','a\udc00b'];
  for(const bad of invalid){
   for(const [subject,request] of [
    [{...principal,id:bad},command],[{...principal,tenant:bad},command],
    [principal,{...command,id:bad}],[principal,{...command,kind:bad}]
   ])assert.deepEqual(s.execute(subject,request),{ok:false,reason:'invalid'});
  }
  assert.equal(policyCalls,0);
  assert.deepEqual(s.snapshot(),{revision:0,state:{}});assert.deepEqual(s.pending(),[]);
  const db=inspect(t,path);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(s.execute(principal,command).ok,true);
  const [pending]=s.pending();
  assert.deepEqual({...pending},{id:command.id,kind:command.kind,tenant:principal.tenant,revision:1});
  assert.equal(db.prepare('SELECT actor FROM operations').get().actor,principal.id);
  for(const bad of invalid){
   for(const key of ['id','kind','tenant']){
    assert.equal(s.reserveDelivery({...pending,[key]:bad},'worker').ok,false);
    assert.equal(s.finishDelivery({...pending,[key]:bad},'worker',receipt).ok,false);
   }
   assert.equal(s.reserveDelivery(pending,bad).ok,false);
   assert.equal(s.finishDelivery(pending,bad,receipt).ok,false);
  }
  assert.equal(verifyCalls,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
  const consumer='worker-🧰';
  assert.deepEqual(s.reserveDelivery(pending,consumer),{ok:true,state:'reserved'});
  assert.equal(db.prepare('SELECT consumer FROM delivery_receipts').get().consumer,consumer);
  for(const bad of invalid)assert.equal(s.finishDelivery(pending,bad,receipt).ok,false);
  assert.equal(verifyCalls,0);
  assert.deepEqual(s.finishDelivery(pending,consumer,receipt),{ok:true,replayed:false});
  const reopened=new ControlStore(path,opts);cleanup.get(t).push(reopened);
  assert.equal(reopened.execute(principal,command).replayed,true);
  assert.deepEqual(reopened.finishDelivery(pending,consumer,receipt),{ok:true,replayed:true});
  assert.deepEqual(reopened.pending(),[]);
 });
 test('transition success cannot be supplied by an array or inherited flag',t=>{
  const path=fixture(t);let outcome;
  const opts={initial:{},authorize:()=>true,transition:state=>{state.changed=true;return outcome}};
  const s=new ControlStore(path,opts);cleanup.get(t).push(s);
  const command={id:'result',kind:'result',expectedRevision:0,args:{}};
  const disguisedArray=Object.assign(Object.setPrototypeOf([1],Object.prototype),{ok:true});
  for(outcome of [Object.assign([1],{ok:true}),disguisedArray,Object.create({ok:true}),null,{ok:false}]){
   assert.deepEqual(s.execute(actor,command),{ok:false,reason:'transition_rejected'});
   assert.deepEqual(s.snapshot(),{revision:0,state:{}});assert.deepEqual(s.pending(),[]);
  }
  const db=inspect(t,path);assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  outcome={ok:true};assert.equal(s.execute(actor,command).ok,true);
 });
 test('transition success rejects getters and proxies without invoking traps',t=>{
  const path=fixture(t);let reads=0,outcome;
  const s=new ControlStore(path,{initial:{},authorize:()=>true,transition:state=>{state.changed=true;return outcome}});
  cleanup.get(t).push(s);
  const command={id:'result',kind:'result',expectedRevision:0,args:{}};
  const revoked=Proxy.revocable({ok:true},{});revoked.revoke();
  for(outcome of [{get ok(){reads++;return true}},new Proxy({ok:true},{get(){reads++;return true}}),revoked.proxy,Object.defineProperty({},'ok',{value:true})]){
   assert.throws(()=>s.execute(actor,command),/invalid_json/);
   assert.deepEqual(s.snapshot(),{revision:0,state:{}});assert.deepEqual(s.pending(),[]);
  }
  assert.equal(reads,0);
  const db=inspect(t,path);assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
 });
 test('initial success returns the same canonical result as durable replay after reopen',t=>{
  const path=fixture(t);
  const outcome=Object.freeze({ok:true,negativeZero:-0,items:[1]});
  const opts={initial:{},authorize:()=>true,transition:()=>outcome};
  const s=new ControlStore(path,opts);cleanup.get(t).push(s);
  const command={id:'result',kind:'result',expectedRevision:0,args:{}};
  const first=s.execute(actor,command);
  assert.deepEqual(first,{ok:true,result:{ok:true,negativeZero:0,items:[1]},revision:1});
  assert.notEqual(first.result,outcome);
  const reopened=new ControlStore(path,opts);cleanup.get(t).push(reopened);
  assert.deepEqual(reopened.execute(actor,command),{...first,replayed:true});
  assert.equal(reopened.pending().length,1);
 });
 test('fresh database has an application layout marker and schema version',t=>{
  const path=fixture(t),s=use(t,path);
  const db=inspect(t,path);
  assert.deepEqual(meta(db),[0x454d4347,2]);
  assert.equal(s.snapshot().revision,0);
 });
 test('recognized v0 keeps state, replay and delivered messages',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  legacy(old);
  const args={epoch:1,fenced:true,target:'n2',workspace:'w'};
  const hash=createHash('sha256').update(JSON.stringify({actor:'admin',args,kind:'move',tenant:'t1'})).digest('hex');
  old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify({workspaces:{w:{tenant:'t1',owner:'n2',epoch:2,active:true}}}));
  old.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('move','t1','admin','move',hash,'{"ok":true,"epoch":2}',1);
  old.exec("INSERT INTO outbox VALUES('move','t1','move',1,1)");
  assert.deepEqual(meta(old),[0,0]);old.close();
  const s=use(t,path);
  assert.equal(s.snapshot().state.workspaces.w.owner,'n2');
  assert.equal(s.execute(actor,req()).replayed,true);
  assert.equal(s.snapshot().revision,1);
  assert.deepEqual(s.pending(),[]);
  const db=inspect(t,path);
  assert.deepEqual(meta(db),[0x454d4347,2]);
 });
 for(const [label,sql,error] of [
  ['foreign database','PRAGMA application_id=12345; CREATE TABLE unrelated(id INTEGER)','foreign_database'],
  ['newer schema','PRAGMA application_id=0x454d4347; PRAGMA user_version=9; CREATE TABLE sentinel(id INTEGER)','unsupported_schema_version'],
  ['unknown unversioned layout','CREATE TABLE unrelated(id INTEGER)','unexpected_schema'],
  ['unbranded versioned DB','PRAGMA user_version=1; CREATE TABLE control_state(id INTEGER)','invalid_schema_identity']
 ])test(label+' is refused without writes',t=>{
  const path=fixture(t),old=new DatabaseSync(path);old.exec(sql);old.close();
  const bytes=readFileSync(path);assert.throws(()=>new ControlStore(path,handlers),new RegExp(error));
  assert.deepEqual(readFileSync(path),bytes);
 });
 // Simulate offline corruption without changing the recognized table layout.
 for(const version of [0,1,2])for(const [label,sql] of [
  ['NUL-truncated JSON', "UPDATE control_state SET payload=CAST(X'7B7D0078' AS TEXT)"],
  ['BLOB payload', "UPDATE control_state SET payload=X'7B7D'"],
  ['malformed JSON', "UPDATE control_state SET payload='{'"],
  ['unexpected state row', "PRAGMA ignore_check_constraints=ON; INSERT INTO control_state VALUES(2,0,'{}')"],
  ['missing state row', "DELETE FROM control_state"]
 ])test('v'+version+' refuses '+label+' before opening or migration',t=>{
  const path=fixture(t);
  if(version===2)new ControlStore(path,handlers).close();
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE');
   if(version!==2){
    legacy(db);
    db.prepare('INSERT INTO control_state VALUES(1,0,?)').run(JSON.stringify(handlers.initial));
    if(version===1)db.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   }
   db.exec(sql);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_control_state/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('escaped NUL in valid JSON survives migration and reopen',t=>{
  const path=fixture(t),db=new DatabaseSync(path);
  const initial={value:'a\0b'};
  try{
   legacy(db);
   db.prepare('INSERT INTO control_state VALUES(1,0,?)').run(JSON.stringify(initial));
  }finally{db.close()}
  for(let i=0;i<2;i++){
   const store=new ControlStore(path,handlers);
   try{assert.deepEqual(store.snapshot(),{revision:0,state:initial})}finally{store.close()}
  }
 });
 test('concurrent openers converge on the same v0 migration',async t=>{
  const path=fixture(t),old=new DatabaseSync(path);legacy(old);
  old.prepare('INSERT INTO control_state VALUES(1,0,?)').run(JSON.stringify(handlers.initial));old.close();
  const open=()=>new Promise((resolve,reject)=>{
   const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'open-child',path],{timeout:10000});
   let result='',error='';
   child.stdout.on('data',d=>{result+=d});child.stderr.on('data',d=>{error+=d});
   child.once('error',reject);
   child.once('close',code=>code===0?resolve(result.trim()):reject(Error(error||String(code))));
  });
  assert.deepEqual(await Promise.all(Array.from({length:4},open)),['0','0','0','0']);
  const db=inspect(t,path);
  assert.deepEqual(meta(db),[0x454d4347,2]);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 });
 test('WAL retry does not start a new handshake after the deadline',t=>{
  for(const overshoot of [-1,0,1,100]){
   let now=0,attempts=0;const timeouts=[];
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const db={exec(sql){timeouts.push(sql)},prepare(sql){
    assert.equal(sql,'PRAGMA journal_mode=WAL');
    return {get(){if(++attempts===1){now=4990;throw busy}return {journal_mode:'wal'}}};
   }};
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    assert.equal(ms,10);now+=ms+overshoot;return 'timed-out';
   });
   try{
    if(overshoot<0){
     requireWal(db);assert.equal(attempts,2);
     assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=1','PRAGMA busy_timeout=5000']);
    }else{
     assert.throws(()=>requireWal(db),e=>e===busy);
     assert.equal(attempts,1);
     assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
    }
   }finally{wait.mock.restore();clock.mock.restore()}
  }
 });
 test('WAL retry does not start after timeout setup consumes the budget',t=>{
  for(const setupTime of [0,1,2,100]){
   let now=0,attempts=0;const timeouts=[];
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const db={exec(sql){timeouts.push(sql);if(timeouts.length===2)now+=setupTime},prepare(sql){
    assert.equal(sql,'PRAGMA journal_mode=WAL');
    return {get(){if(++attempts===1){now=4990;throw busy}return {journal_mode:'wal'}}};
   }};
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{assert.equal(ms,10);now+=9;return 'timed-out'});
   try{
    if(setupTime===0){requireWal(db);assert.equal(attempts,2)}
    else{assert.throws(()=>requireWal(db),e=>e===busy);assert.equal(attempts,1)}
    assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=1','PRAGMA busy_timeout=5000']);
   }finally{wait.mock.restore();clock.mock.restore()}
  }
 });
 test('WAL negotiation bounds a held reader wait and reopens after release',t=>{
  const path=fixture(t);
  const initial=new ControlStore(path,handlers);
  initial.close();
  const reader=new DatabaseSync(path);
  try{
   assert.equal(reader.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
   reader.exec('BEGIN');
   // A real read starts the transaction and keeps its shared lock until
   // the child exits. Exercise the actual post-validation helper so
   // the fixture cannot get stuck earlier at the schema transaction.
   assert.equal(reader.prepare('SELECT revision FROM control_state').get().revision,0);
   const mark=performance.now();
   const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'wal-child',path],{
    encoding:'utf8',timeout:10000,windowsHide:true,
   });
   assert.ifError(child.error);
   assert.equal(child.status,1,child.stderr);
   assert.match(child.stderr,/database is locked/);
   assert.match(child.stderr,/at requireWal\b/);
   // Leave margin for clock/scheduler variance; catch an immediate BUSY.
   assert.ok(performance.now()-mark>=4000,'WAL returned BUSY without its wait budget');
   assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
   reader.exec('ROLLBACK');
  }finally{reader.close()}
  const reopened=use(t,path);
  assert.deepEqual(reopened.snapshot(),{revision:0,state:handlers.initial});
  const db=inspect(t,path);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 });
 test('WAL negotiation retries real BUSY and restores timeout on success or failure',t=>{
  const path=fixture(t),initial=new ControlStore(path,handlers);initial.close();
  const db=new DatabaseSync(path),reader=new DatabaseSync(path);
  try{
   assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
   reader.exec('BEGIN');
   assert.equal(reader.prepare('SELECT revision FROM control_state').get().revision,0);
   let attempts=0,busy=0;
   // Keep a real shared lock for exactly two WAL attempts.
   const wrapped={exec:sql=>db.exec(sql),prepare:sql=>({get(){
    if(++attempts===3)reader.exec('COMMIT');
    try{return db.prepare(sql).get()}catch(e){if(e.errcode===5)busy++;throw e}
   }})};
   requireWal(wrapped);
   assert.equal(attempts,3);
   assert.equal(busy,2);
   assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   const error=Object.assign(Error('injected non-BUSY'),{code:'ERR_SQLITE_ERROR',errcode:1});
   let failures=0;
   assert.throws(()=>requireWal({exec:sql=>db.exec(sql),prepare:()=>({get(){
    failures++;throw error;
   }})}),e=>e===error);
   assert.equal(failures,1);
   assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
  }finally{reader.close();db.close()}
  assert.deepEqual(use(t,path).snapshot(),{revision:0,state:handlers.initial});
 });
 test('WAL negotiation handles prepare failures before a statement exists',t=>{
  for(const terminal of [null,1,6,10]){
   let now=0,prepares=0,gets=0,waits=0;const timeouts=[];
   const busy=Object.assign(Error('prepare busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const failure=Object.assign(Error('prepare terminal'),{code:'ERR_SQLITE_ERROR',errcode:terminal});
   const db={exec(sql){timeouts.push(sql)},prepare(sql){
    assert.equal(sql,'PRAGMA journal_mode=WAL');
    if(++prepares===1)throw busy;
    if(terminal!==null)throw failure;
    return {get(){gets++;return {journal_mode:'wal'}}};
   }};
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    assert.equal(ms,20);waits++;now+=ms;return 'timed-out';
   });
   try{
    if(terminal===null)requireWal(db);
    else assert.throws(()=>requireWal(db),e=>e===failure);
    assert.equal(prepares,2);assert.equal(gets,terminal===null?1:0);assert.equal(waits,1);
    assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
   }finally{wait.mock.restore();clock.mock.restore()}
  }
 });
 test('WAL timeout setup failures stop negotiation and restore the normal timeout',t=>{
  for(const failAt of [1,2])for(const errcode of [5,10]){
   const db=new DatabaseSync(':memory:');
   const failure=Object.assign(Error('timeout setup failed'),{code:'ERR_SQLITE_ERROR',errcode});
   const busy=Object.assign(Error('handshake busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   let setups=0,prepares=0,waits=0,now=0;const timeouts=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits++;now+=ms;return 'timed-out'});
   try{
    db.exec('PRAGMA busy_timeout=5000');
    const wrapped={exec(sql){
     timeouts.push(sql);db.exec(sql);
     if(sql!=='PRAGMA busy_timeout=5000'&&++setups===failAt)throw failure;
    },prepare(sql){assert.equal(sql,'PRAGMA journal_mode=WAL');prepares++;throw busy}};
    assert.throws(()=>requireWal(wrapped),e=>e===failure);
    assert.equal(prepares,failAt-1);assert.equal(waits,failAt-1);
    assert.deepEqual(timeouts,[...Array(failAt).fill('PRAGMA busy_timeout=20'),'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL retries only errors with both exact SQLite BUSY fields',t=>{
  for(const fields of [{code:'OTHER',errcode:5},{errcode:5},
   {code:'ERR_SQLITE_ERROR',errcode:'5'},{code:'ERR_SQLITE_ERROR'},
   {code:'ERR_SQLITE_ERROR',errcode:6}])for(const afterBusy of [false,true])for(const phase of ['prepare','get']){
   const db=new DatabaseSync(':memory:');
   const failure=Object.assign(Error('not an exact SQLite BUSY'),fields);
   const busy=Object.assign(Error('real BUSY shape'),{code:'ERR_SQLITE_ERROR',errcode:5});
   let now=0,attempts=0,gets=0,waits=0;const timeouts=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    waits++;assert.ok(waits<=Number(afterBusy),'unexpected retry');now+=ms;return 'timed-out';
   });
   try{
    const wrapped={exec(sql){timeouts.push(sql);db.exec(sql)},prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     const error=++attempts===1&&afterBusy?busy:failure;
     if(phase==='prepare')throw error;
     return {get(){gets++;throw error}};
    }};
    assert.throws(()=>requireWal(wrapped),e=>e===failure);
    assert.equal(attempts,1+Number(afterBusy));
    assert.equal(gets,phase==='get'?attempts:0);
    assert.equal(waits,Number(afterBusy));
    assert.deepEqual(timeouts,[...Array(attempts).fill('PRAGMA busy_timeout=20'),'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL refuses an exhausted deadline before its first handshake',t=>{
  for(const phase of ['before-setup','after-setup'])for(const elapsed of [5000,5001]){
   const db=new DatabaseSync(':memory:');
   let now=0,reads=0,attempts=0;const timeouts=[];
   const clock=t.mock.method(performance,'now',()=>{
    if(++reads===2&&phase==='before-setup')now=elapsed;
    return now;
   });
   try{
    const wrapped={exec(sql){timeouts.push(sql);db.exec(sql);
     if(phase==='after-setup'&&sql!=='PRAGMA busy_timeout=5000')now=elapsed;
    },prepare(){attempts++;return {get(){return {journal_mode:'wal'}}}}};
    assert.throws(()=>requireWal(wrapped),/^Error: wal_timeout$/);
    assert.equal(attempts,0);
    assert.deepEqual(timeouts,phase==='before-setup'?['PRAGMA busy_timeout=5000']:
     ['PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
   }finally{clock.mock.restore();db.close()}
  }
 });
 test('WAL allows its first handshake strictly before the deadline',t=>{
  for(const phase of ['before-setup','after-setup'])for(const elapsed of [4999,4999.75]){
   const path=fixture(t),db=new DatabaseSync(path);
   let now=0,reads=0,attempts=0;const timeouts=[];
   const clock=t.mock.method(performance,'now',()=>{
    if(++reads===2&&phase==='before-setup')now=elapsed;
    return now;
   });
   try{
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
    const wrapped={exec(sql){timeouts.push(sql);db.exec(sql);
     if(phase==='after-setup'&&sql!=='PRAGMA busy_timeout=5000')now=elapsed;
    },prepare(sql){attempts++;return db.prepare(sql)}};
    requireWal(wrapped);
    assert.equal(attempts,1);
    const expected=phase==='before-setup'?Math.floor(5000-elapsed):20;
    assert.deepEqual(timeouts,['PRAGMA busy_timeout='+expected,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{clock.mock.restore();db.close()}
  }
 });
 test('WAL retry retains a fractional budget without rounding it up',t=>{
  for(const phase of ['prepare','get'])for(const terminal of [false,true]){
   const path=fixture(t),db=new DatabaseSync(path);
   const first=Object.assign(Error('first busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const last=Object.assign(Error('last busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   let now=0,attempts=0;const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    waits.push(ms);assert.equal(waits.length,1);return 'timed-out';
   });
   try{
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
    const wrapped={exec(sql){timeouts.push(sql);db.exec(sql)},prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     const attempt=++attempts;
     const fail=()=>{now=attempt===1?4999.75:5000;throw attempt===1?first:last};
     if(attempt===1||terminal){
      if(phase==='prepare')return fail();
      return {get:fail};
     }
     return db.prepare(sql);
    }};
    if(terminal)assert.throws(()=>requireWal(wrapped),e=>e===last);
    else requireWal(wrapped);
    assert.equal(attempts,2);
    assert.deepEqual(waits,[0.25]);
    assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=0','PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,terminal?'delete':'wal');
    assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL keeps a successful in-flight handshake that crosses the deadline',t=>{
  for(const phase of ['none','prepare','get'])for(const finished of [5000,5001]){
   const path=fixture(t),db=new DatabaseSync(path);
   const busy=Object.assign(Error('first busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   let now=0,attempts=0,gets=0;const waits=[],timeouts=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    waits.push(ms);now+=ms;return 'timed-out';
   });
   try{
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
    const wrapped={exec(sql){timeouts.push(sql);db.exec(sql)},prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     if(++attempts===1&&phase!=='none'){
      const fail=()=>{now=4979;throw busy};
      if(phase==='prepare')return fail();
      return {get:fail};
     }
     assert.ok(now<5000,'handshake started after deadline');
     return {get(){gets++;const row=db.prepare(sql).get();now=finished;return row}};
    }};
    requireWal(wrapped);
    assert.equal(attempts,phase==='none'?1:2);
    assert.equal(gets,1);
    assert.deepEqual(waits,phase==='none'?[]:[20]);
    assert.deepEqual(timeouts,phase==='none'?['PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']:
     ['PRAGMA busy_timeout=20','PRAGMA busy_timeout=1','PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL retains both failures if restoring the timeout also fails',t=>{
  for(const phase of ['none','setup','prepare','get'])for(const restoreFails of [false,true]){
   const db=new DatabaseSync(fixture(t));
   const primary=Error('injected negotiation failure'),restore=Error('injected restoration failure');
   const calls=[];let attempts=0;
   try{
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
    const wrapped={exec(sql){
     calls.push(sql);
     if(sql==='PRAGMA busy_timeout=5000'&&restoreFails)throw restore;
     if(sql!=='PRAGMA busy_timeout=5000'&&phase==='setup')throw primary;
     db.exec(sql);
    },prepare(sql){
     attempts++;
     if(phase==='prepare')throw primary;
     return {get(){if(phase==='get')throw primary;return db.prepare(sql).get()}};
    }};
    if(phase==='none'&&!restoreFails)requireWal(wrapped);
    else assert.throws(()=>requireWal(wrapped),error=>{
     if(phase==='none')assert.equal(error,restore);
     else if(!restoreFails)assert.equal(error,primary);
     else{
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause,primary);
      assert.deepEqual(error.errors,[primary,restore]);
     }
     return true;
    });
    assert.equal(calls.filter(sql=>sql==='PRAGMA busy_timeout=5000').length,1);
    assert.equal(attempts,phase==='setup'?0:1);
    if(!restoreFails)assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,phase==='none'?'wal':'delete');
    assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
   }finally{db.close()}
  }
 });
 test('WAL preserves falsy thrown negotiation values with or without restoration failure',()=>{
  for(const primary of [undefined,null,false,0,-0,NaN,''])for(const restoreFails of [false,true]){
   const db=new DatabaseSync(':memory:');
   const restore=Error('injected restoration failure');
   let restored=0,attempts=0,caught=false;
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){
      restored++;
      if(restoreFails)throw restore;
     }
     db.exec(sql);
    },prepare(){attempts++;throw primary}};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(restoreFails){
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.equal(error.errors[1],restore);
     }else assert.ok(Object.is(error,primary));
    }
    assert.ok(caught);
    assert.equal(restored,1);
    assert.equal(attempts,1);
    if(!restoreFails)assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{db.close()}
  }
 });
 test('WAL retains the terminal falsy failure after an earlier BUSY',t=>{
  for(const phase of ['setup','prepare','get'])for(const primary of [undefined,null,false,0,-0,NaN,''])for(const restoreFails of [false,true]){
   const db=new DatabaseSync(':memory:');
   const busy=Object.assign(Error('first BUSY'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const restore=Error('restore');
   let now=0,attempts=0,setups=0,gets=0,waits=0,restored=0,caught=false;
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits++;assert.equal(ms,20);now+=ms;return 'timed-out'});
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){
      restored++;if(restoreFails)throw restore;
     }else if(++setups===2&&phase==='setup')throw primary;
     db.exec(sql);
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     if(++attempts===1)throw busy;
     if(phase==='prepare')throw primary;
     return {get(){gets++;throw primary}};
    }};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(restoreFails){
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.equal(error.errors[1],restore);
     }else assert.ok(Object.is(error,primary));
    }
    assert.ok(caught);assert.equal(restored,1);assert.equal(waits,1);assert.equal(setups,2);
    assert.equal(attempts,phase==='setup'?1:2);assert.equal(gets,phase==='get'?1:0);
    if(!restoreFails)assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL preserves falsy timeout restoration failures after success or primary failure',t=>{
  for(const restore of [undefined,null,false,0,-0,NaN,''])for(const failPrimary of [false,true]){
   const db=new DatabaseSync(fixture(t));
   const primary=Error('injected negotiation failure');
   let attempts=0,restored=0,caught=false;
   try{
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){restored++;throw restore}
     db.exec(sql);
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');attempts++;
     if(failPrimary)throw primary;
     return db.prepare(sql);
    }};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(failPrimary){
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause,primary);
      assert.equal(error.errors.length,2);
      assert.equal(error.errors[0],primary);
      assert.ok(Object.is(error.errors[1],restore));
     }else assert.ok(Object.is(error,restore));
    }
    assert.ok(caught);assert.equal(attempts,1);assert.equal(restored,1);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,failPrimary?'delete':'wal');
    assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{db.close()}
  }
 });
 test('WAL negotiation refuses non-WAL mode and restores timeout',()=>{
  const db=new DatabaseSync(':memory:');
  try{
   assert.throws(()=>requireWal(db),/wal_required/);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
   assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
  }finally{db.close()}
 });
 test('WAL negotiation propagates non-BUSY SQLite errors without retry',t=>{
  const path=fixture(t),writer=new DatabaseSync(path);
  try{
   assert.equal(writer.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
   writer.exec('CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(1)');
  }finally{writer.close()}
  const db=new DatabaseSync(path,{readOnly:true});
  let attempts=0;
  const observed={exec:sql=>db.exec(sql),prepare:sql=>{attempts++;return db.prepare(sql)}};
  try{
   assert.throws(()=>requireWal(observed),{code:'ERR_SQLITE_ERROR',errcode:8});
   assert.equal(attempts,1);
   assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
   assert.equal(db.prepare('SELECT id FROM probe').get().id,1);
  }finally{db.close()}
 });
 test('v0 with orphaned outbox rolls back migration and stays unversioned',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  old.exec('PRAGMA foreign_keys=OFF');legacy(old);
  old.prepare('INSERT INTO control_state VALUES(1,0,?)').run(JSON.stringify(handlers.initial));
  old.exec("INSERT INTO outbox VALUES('orphan','t1','move',1,0)");
  old.close();const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_legacy_references/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 // Synthetic offline corruption: valid DDL alone must not authorize dispatch.
 for(const [label,sql,error] of [
  ['missing outbox', "DELETE FROM outbox WHERE id='move'", 'invalid_outbox_identity'],
  ['wrong tenant', "UPDATE outbox SET tenant='other' WHERE id='move'", 'invalid_outbox_identity'],
  ['wrong kind', "UPDATE outbox SET kind='freeze' WHERE id='move'", 'invalid_outbox_identity'],
  ['wrong revision', "UPDATE outbox SET revision=2 WHERE id='move'", 'invalid_outbox_identity'],
  ['null outbox identity', "UPDATE outbox SET id=NULL WHERE id='move'", 'invalid_outbox_identity'],
  ['orphan receipt', "INSERT INTO delivery_receipts VALUES('absent','worker',NULL)", 'invalid_durable_references'],
  ['pending with receipt', "INSERT INTO delivery_receipts VALUES('move','worker','"+receipt+"')", 'invalid_delivery_receipt_state'],
  ['delivered with unresolved claim', "INSERT INTO delivery_receipts VALUES('move','worker',NULL); UPDATE outbox SET delivered=1", 'invalid_delivery_receipt_state']
 ])test('v2 reopen rejects '+label+' without repair',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA foreign_keys=OFF; PRAGMA journal_mode=DELETE;');
   db.exec(sql);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),new RegExp(error));
  assert.deepEqual(readFileSync(path),bytes);
 });
 for(const [label,result] of [
  ['malformed JSON','{'],
  ['non-object','[]'],
  ['missing outcome','{}'],
  ['failed outcome','{"ok":false}'],
  ['nonboolean outcome','{"ok":1}'],
  ['duplicate outcome','{"ok":true,"ok":false}'],
  ['NUL suffix','{"ok":true}'+String.fromCharCode(0)+'junk'],
  ['BLOB',Buffer.from('{"ok":true}')]
 ])test('v2 reopen rejects invalid operation result: '+label,t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE');
   db.prepare('UPDATE operations SET result=? WHERE id=?').run(result,'move');
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_operation_result/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('v1 invalid operation result is refused before migration',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  try{
   legacy(old);old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
   old.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('move','t1','admin','move','f','null',1);
   old.exec("INSERT INTO outbox VALUES('move','t1','move',1,0)");
  }finally{old.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_operation_result/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 // Matching journal/outbox pairs alone do not establish a complete history.
 for(const [label,sql] of [
  ['state ahead', 'UPDATE control_state SET revision=2'],
  ['state behind', 'UPDATE control_state SET revision=0'],
  ['missing matched pair', "DELETE FROM outbox WHERE id='move'; DELETE FROM operations WHERE id='move'"],
  ['zero journal revision', 'UPDATE operations SET revision=0; UPDATE outbox SET revision=0'],
  ['future journal revision', 'UPDATE operations SET revision=2; UPDATE outbox SET revision=2'],
  ['fractional journal revision', 'UPDATE operations SET revision=0.5; UPDATE outbox SET revision=0.5']
 ])test('v2 reopen rejects journal revision discontinuity: '+label,t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
  const db=new DatabaseSync(path);
  try{db.exec('PRAGMA journal_mode=DELETE;');db.exec(sql)}finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_journal_revision/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('v1 missing history is refused before migration',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  try{
   legacy(old);old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
  }finally{old.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_journal_revision/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 // Even matching journal/outbox records must obey the producer's identity contract.
 for(const [label,sql] of [
  ['raw NUL id', "UPDATE operations SET id='move'||char(0)||'suffix'; UPDATE outbox SET id='move'||char(0)||'suffix'"],
  ['BLOB tenant', "UPDATE operations SET tenant=x'7431'; UPDATE outbox SET tenant=x'7431'"],
  ['empty kind', "UPDATE operations SET kind=''; UPDATE outbox SET kind=''"],
  ['overlong tenant', "UPDATE operations SET tenant=printf('%0129d',0); UPDATE outbox SET tenant=printf('%0129d',0)"],
  ['overlong UTF-16 kind', "UPDATE operations SET kind=replace(printf('%065d',0),'0','😀'); UPDATE outbox SET kind=replace(printf('%065d',0),'0','😀')"],
  ['raw NUL actor', "UPDATE operations SET actor='admin'||char(0)||'suffix'"],
  ['empty actor', "UPDATE operations SET actor=''"]
 ])test('v2 reopen refuses malformed operation identity: '+label,t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=OFF;');
   db.exec(sql);
   assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_operation_identity/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 for(const version of [0,1])test('legacy v'+version+' rejects matching malformed operation identities before migration',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  try{
   legacy(old);
   if(version===1)old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
   old.exec("INSERT INTO operations VALUES('move','t1','admin','', 'f','{\"ok\":true}',1); INSERT INTO outbox VALUES('move','t1','',1,0)");
  }finally{old.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_operation_identity/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('actor identity is not subject to delivery identifier length bound on reopen',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers),longActor={...actor,id:'a'.repeat(129)};
  try{assert.equal(s.execute(longActor,req()).ok,true)}finally{s.close()}
  const reopened=new ControlStore(path,handlers);
  try{assert.equal(reopened.execute(longActor,req()).replayed,true)}finally{reopened.close()}
 });
 // JSON exponent overflow parses without a syntax error but yields Infinity.
 for(const version of [0,1,2])for(const target of ['state','result'])for(const exponent of ['1e400','-1e400'])
  test('v'+version+' refuses non-finite persisted '+target+': '+exponent,t=>{
   const path=fixture(t);
   if(version===2){
    const s=new ControlStore(path,handlers);
    try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
   }
   const db=new DatabaseSync(path);
   try{
    db.exec('PRAGMA journal_mode=DELETE');
    if(version!==2){
     legacy(db);
     if(version===1)db.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
     const args={epoch:1,fenced:true,target:'n2',workspace:'w'};
     const hash=createHash('sha256').update(JSON.stringify({actor:'admin',args,kind:'move',tenant:'t1'})).digest('hex');
     db.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
     db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('move','t1','admin','move',hash,'{"ok":true}',1);
     db.exec("INSERT INTO outbox VALUES('move','t1','move',1,0)");
    }
    const payload='{"ok":true,"nested":[{"value":'+exponent+'}]}';
    assert.equal(Number.isFinite(JSON.parse(payload).nested[0].value),false);
    db.prepare(target==='state'?'UPDATE control_state SET payload=?':'UPDATE operations SET result=?').run(payload);
   }finally{db.close()}
   const bytes=readFileSync(path);
   assert.throws(()=>new ControlStore(path,handlers),target==='state'?/invalid_control_state/:/invalid_operation_result/);
   assert.deepEqual(readFileSync(path),bytes);
  });
 test('finite large exponents survive durable state and replay validation',t=>{
  const path=fixture(t);
  const opts={initial:{},authorize:()=>true,transition:state=>{
   state.values=[1e308,-1e308];return {ok:true,values:state.values};
  }};
  const command={id:'finite',kind:'finite',expectedRevision:0,args:{}};
  const s=new ControlStore(path,opts);
  try{assert.equal(s.execute(actor,command).ok,true)}finally{s.close()}
  const reopened=new ControlStore(path,opts);
  try{
   assert.deepEqual(reopened.snapshot().state.values,[1e308,-1e308]);
   const replay=reopened.execute(actor,command);
   assert.equal(replay.replayed,true);
   assert.deepEqual(replay.result.values,[1e308,-1e308]);
  }finally{reopened.close()}
 });
 // The JSON reviver has a smaller depth limit than plain JSON.parse.
 // Use raw durable fixtures so the test does not depend on platform-specific
 // recursion limits in the writer or structuredClone.
 for(const target of ['state','result'])for(const finite of [true,false])
  test('deep persisted '+target+' '+(finite?'accepts finite numbers':'rejects overflow'),t=>{
   const path=fixture(t),s=new ControlStore(path,handlers);
   try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
   const depth=5000;
   const payload='{"ok":true,"nested":'+'['.repeat(depth)+(finite?'42':'1e400')+']'.repeat(depth)+'}';
   const db=new DatabaseSync(path);
   try{
    db.exec('PRAGMA journal_mode=DELETE');
    db.prepare(target==='state'?'UPDATE control_state SET payload=?':'UPDATE operations SET result=?').run(payload);
   }finally{db.close()}
   if(!finite){
    const bytes=readFileSync(path);
    assert.throws(()=>new ControlStore(path,handlers),target==='state'?/invalid_control_state/:/invalid_operation_result/);
    assert.deepEqual(readFileSync(path),bytes);
    return;
   }
   const reopened=new ControlStore(path,handlers);
   try{
    let value=target==='state'?reopened.snapshot().state.nested:reopened.execute(actor,req()).result.nested;
    for(let i=0;i<depth;i++){assert.equal(Array.isArray(value),true);value=value[0]}
    assert.equal(value,42);
   }finally{reopened.close()}
  });
 // SQLite's TEXT binding may decode malformed byte sequences as a different
 // valid string. Inject raw encoded bytes without going through JS strings.
 function encodedText(encoding,text){
  if(encoding==='UTF-8')return Buffer.from(text);
  const bytes=Buffer.from(text,'utf16le');
  return encoding==='UTF-16be'?bytes.swap16():bytes;
 }
 function malformedText(encoding,before,after=''){
  const invalid=encoding==='UTF-8'?[0xff]:encoding==='UTF-16le'?[0,0xd8]:[0xd8,0];
  return Buffer.concat([encodedText(encoding,before),Buffer.from(invalid),encodedText(encoding,after)]);
 }
 // A blob parameter cast to TEXT can use the statement's UTF-8 encoding
 // before conversion to the database encoding. A synthetic hex literal
 // preserves the exact malformed bytes in UTF-16 fixtures too.
 function injectEncoded(db,table,column,bytes){
  db.exec("UPDATE "+table+" SET "+column+"=CAST(X'"+bytes.toString('hex')+"' AS TEXT)");
  assert.deepEqual(Buffer.from(db.prepare("SELECT CAST("+column+" AS BLOB) AS bytes FROM "+table).get().bytes),bytes);
 }
 function seedEncoded(path,encoding){
  const db=new DatabaseSync(path);
  try{
   db.exec("PRAGMA encoding='"+encoding+"'");
   legacy(db);
   db.prepare('INSERT INTO control_state VALUES(1,0,?)').run(JSON.stringify(handlers.initial));
   assert.equal(db.prepare('PRAGMA encoding').get().encoding,encoding);
  }finally{db.close()}
 }
 for(const encoding of ['UTF-8','UTF-16le','UTF-16be']){
  const targets=encoding==='UTF-8'?['state','result','id','tenant','kind','actor','consumer']:['state','result','consumer'];
  for(const target of targets)test('reopen refuses malformed '+encoding+' '+target+' without repair',t=>{
   const path=fixture(t);seedEncoded(path,encoding);
   const s=new ControlStore(path,handlers);
   try{
    assert.equal(s.execute(actor,req()).ok,true);
    if(target==='consumer')assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'reserved'});
   }finally{s.close()}
   const db=new DatabaseSync(path);
   let error;
   try{
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=OFF');
    if(target==='state'||target==='result'){
     const bytes=malformedText(encoding,'{"ok":true,"value":"','"}');
     injectEncoded(db,target==='state'?'control_state':'operations',target==='state'?'payload':'result',bytes);
     error=target==='state'?'invalid_control_state':'invalid_operation_result';
    }else if(target==='consumer'){
     injectEncoded(db,'delivery_receipts','consumer',malformedText(encoding,'worker'));
     error='invalid_delivery_receipt_consumer';
    }else{
     const bytes=malformedText(encoding,'identity');
     injectEncoded(db,'operations',target,bytes);
     if(target!=='actor')injectEncoded(db,'outbox',target,bytes);
     error='invalid_operation_identity';
    }
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
   }finally{db.close()}
   const bytes=readFileSync(path);
   assert.throws(()=>new ControlStore(path,handlers),new RegExp(error));
   assert.deepEqual(readFileSync(path),bytes);
  });
  test('valid '+encoding+' replacement, BOM and astral characters survive reopen and replay',t=>{
   const path=fixture(t);seedEncoded(path,encoding);
   const value='\uFEFF\uFFFD\u{1F600}';
   const subject={id:value,tenant:value};
   const command={id:value,kind:value,expectedRevision:0,args:{value}};
   const opts={authorize:()=>true,transition:state=>{state.value=value;return {ok:true,value}},verifyReceipt:()=>true};
   const s=new ControlStore(path,opts);
   const delivery={id:value,tenant:value,kind:value,revision:1};
   try{
    assert.deepEqual(s.execute(subject,command),{ok:true,result:{ok:true,value},revision:1});
    assert.deepEqual(s.reserveDelivery(delivery,value),{ok:true,state:'reserved'});
   }finally{s.close()}
   const reopened=new ControlStore(path,opts);
   try{
    assert.equal(reopened.snapshot().state.value,value);
    assert.deepEqual(reopened.execute(subject,command),{ok:true,replayed:true,result:{ok:true,value},revision:1});
    assert.deepEqual(reopened.finishDelivery(delivery,value,receipt),{ok:true,replayed:false});
   }finally{reopened.close()}
  });
 }
 for(const version of [0,1])test('legacy v'+version+' refuses malformed UTF-8 state before migration',t=>{
  const path=fixture(t);seedEncoded(path,'UTF-8');
  const db=new DatabaseSync(path);
  try{
   if(version===1)db.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   injectEncoded(db,'control_state','payload',malformedText('UTF-8','{"value":"','"}'));
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_control_state/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 // A malformed fingerprint must not be truncated to a valid replay identity.
 for(const version of [0,1,2])for(const [label,expression] of [
  ['NUL suffix',"fingerprint||char(0)||'suffix'"],
  ['BLOB',"CAST(fingerprint AS BLOB)"],
  ['uppercase',"upper(fingerprint)"],
  ['short',"substr(fingerprint,1,63)"],
  ['nonhex',"'g'||substr(fingerprint,2)"],
  ['long',"fingerprint||'a'"]
 ])test('v'+version+' refuses malformed operation fingerprint: '+label,t=>{
  const path=fixture(t);
  if(version===2){
   const s=new ControlStore(path,handlers);
   try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
  }else{
   const old=new DatabaseSync(path);
   try{
    legacy(old);
    if(version===1)old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
    const args={epoch:1,fenced:true,target:'n2',workspace:'w'};
    const hash=createHash('sha256').update(JSON.stringify({actor:'admin',args,kind:'move',tenant:'t1'})).digest('hex');
    old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify({workspaces:{w:{tenant:'t1',owner:'n2',epoch:2,active:true}}}));
    old.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('move','t1','admin','move',hash,'{"ok":true,"epoch":2}',1);
    old.exec("INSERT INTO outbox VALUES('move','t1','move',1,0)");
   }finally{old.close()}
  }
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE');
   db.exec('UPDATE operations SET fingerprint='+expression);
   assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_operation_fingerprint/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('v1 mismatched outbox is refused before migration',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  try{
   legacy(old);old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
   old.exec("INSERT INTO operations VALUES('move','t1','admin','move','f','{\"ok\":true}',1); INSERT INTO outbox VALUES('move','other','move',1,0)");
  }finally{old.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_outbox_identity/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 // An invalid delivery flag is neither pending nor a completed delivery.
 for(const version of [0,1,2])for(const [label,value] of [
  ['out of range',2],['negative',-1],['fraction',0.5],['text','unknown'],['BLOB',Buffer.from('0')]
 ])test('v'+version+' refuses '+label+' delivery flag without repair',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).ok,true)}finally{s.close()}
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE');
   if(version!==2){
    db.exec('DROP TABLE delivery_receipts');
    db.exec(version===0?'PRAGMA application_id=0; PRAGMA user_version=0':'PRAGMA user_version=1');
   }
   db.exec('PRAGMA ignore_check_constraints=ON');
   db.prepare('UPDATE outbox SET delivered=? WHERE id=?').run(value,event.id);
   assert.equal(db.prepare('SELECT count(*) AS n FROM outbox WHERE delivered=0').get().n,0);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_outbox_delivery_flag/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 // The original SQL CHECK can admit BLOBs or TEXT with a hidden NUL suffix.
 for(const [label,value,ignoreCheck] of [
  ['NUL suffix',receipt+'\0suffix',false],
  ['BLOB',Buffer.from(receipt),false],
  ['short digest',receipt.slice(1),true],
  ['uppercase digest',receipt.toUpperCase(),true],
  ['nonhex digest','g'.repeat(64),true]
 ])test('reopen rejects completed receipt with '+label+' without repair',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{
   assert.equal(s.execute(actor,req()).ok,true);
   assert.equal(s.reserveDelivery(event,'worker').state,'reserved');
   assert.equal(s.finishDelivery(event,'worker',receipt).ok,true);
  }finally{s.close()}
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE');
   if(ignoreCheck)db.exec('PRAGMA ignore_check_constraints=ON');
   db.prepare('UPDATE delivery_receipts SET receipt_digest=? WHERE id=?').run(value,event.id);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_delivery_receipt_digest/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('durable commit and reopen, replay does not repeat effect',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{assert.equal(s.execute(actor,req()).revision,1)}finally{s.close()}
  const r=use(t,path);assert.equal(r.snapshot().state.workspaces.w.owner,'n2');assert.equal(r.execute(actor,req()).replayed,true);assert.equal(r.pending().length,1);assert.equal(r.snapshot().revision,1);
 });
 for(const [label,value] of [
  ['NUL suffix','worker\0other'],
  ['BLOB',Buffer.from('worker')],
  ['empty',''],
  ['overlong ASCII','x'.repeat(129)],
  ['overlong astral','😀'.repeat(65)]
 ])test('reopen rejects receipt consumer '+label+' without repair',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{
   assert.equal(s.execute(actor,req()).ok,true);
   assert.equal(s.reserveDelivery(event,'worker').state,'reserved');
  }finally{s.close()}
  const db=new DatabaseSync(path);
  try{
   db.exec('PRAGMA journal_mode=DELETE');
   db.prepare('UPDATE delivery_receipts SET consumer=? WHERE id=?').run(value,event.id);
  }finally{db.close()}
  const bytes=readFileSync(path);
  assert.throws(()=>new ControlStore(path,handlers),/invalid_delivery_receipt_consumer/);
  assert.deepEqual(readFileSync(path),bytes);
 });
 test('receipt consumer at UTF-16 length bound survives reopen and replay',t=>{
  const path=fixture(t),consumer='😀'.repeat(64),s=new ControlStore(path,handlers);
  try{
   assert.equal(s.execute(actor,req()).ok,true);
   assert.equal(s.reserveDelivery(event,consumer).state,'reserved');
  }finally{s.close()}
  const reopened=use(t,path);
  assert.equal(reopened.reserveDelivery(event,consumer).state,'reconcile');
  assert.deepEqual(reopened.finishDelivery(event,consumer,receipt),{ok:true,replayed:false});
  assert.deepEqual(reopened.finishDelivery(event,consumer,receipt),{ok:true,replayed:true});
 });
 test('principal snapshot isolates policy and transition mutations from durable attribution',t=>{
  const path=fixture(t),principal={...actor,grants:[{kind:'move',workspace:'w'}]};
  const original=JSON.parse(JSON.stringify(principal));
  let calls=0;
  const s=new ControlStore(path,{...handlers,authorize:(subject,request,state)=>{
   const allowed=handlers.authorize(subject,request,state);
   subject.id='changed-policy';subject.tenant='other';subject.grants[0].workspace='other';
   principal.id='changed-caller';principal.tenant='other';principal.grants[0].workspace='other';
   return allowed;
  },transition:(state,kind,args,subject)=>{
   calls++;
   assert.deepEqual(subject,original);
   subject.id='changed-transition';subject.tenant='another';
   return handlers.transition(state,kind,args);
  }});
  try{
   assert.equal(s.execute(principal,req()).ok,true);
   assert.deepEqual(s.pending().map(x=>({...x})),[event]);
   assert.equal(s.snapshot().revision,1);
  }finally{s.close()}
  const reopened=use(t,path),db=inspect(t,path);
  assert.deepEqual({...db.prepare('SELECT actor,tenant FROM operations').get()},{actor:'admin',tenant:'t1'});
  assert.equal(reopened.execute(original,req()).replayed,true);
  assert.equal(reopened.execute({...original,id:'changed-caller'},req()).reason,'id_conflict');
  assert.equal(reopened.snapshot().revision,1);assert.equal(reopened.pending().length,1);
  assert.equal(calls,1);
 });
 test('malformed principal records fail before policy, replay or writes',t=>{
  const path=fixture(t);let calls=0,reads=0;
  const s=new ControlStore(path,{...handlers,authorize:(...args)=>{calls++;return handlers.authorize(...args)}});
  cleanup.get(t).push(s);
  const accessor={...actor,get tenant(){reads++;return 't1'}};
  const proxy=new Proxy(actor,{get(){reads++;throw Error('unexpected get')},getPrototypeOf(){reads++;throw Error('unexpected prototype')}});
  const revoked=Proxy.revocable(actor,{});revoked.revoke();
  const malformed=[null,[],{...actor,id:''},accessor,proxy,revoked.proxy,Object.create(actor),{...actor,grants:[{get kind(){reads++;return 'move'}}]}];
  for(const subject of malformed)assert.deepEqual(s.execute(subject,req()),{ok:false,reason:'invalid'});
  assert.equal(calls,0);assert.equal(reads,0);assert.equal(s.snapshot().revision,0);assert.deepEqual(s.pending(),[]);
  assert.equal(s.execute(actor,req()).ok,true);
  for(const subject of malformed)assert.deepEqual(s.execute(subject,req()),{ok:false,reason:'invalid'});
  assert.equal(calls,1);assert.equal(reads,0);
  assert.equal(s.execute(actor,req()).replayed,true);
  assert.equal(s.snapshot().revision,1);assert.equal(s.pending().length,1);
 });
 test('authorization precedes replay and tenant isolation',t=>{
  const s=use(t,fixture(t));assert.equal(s.execute(actor,req()).ok,true);assert.equal(s.execute({...actor,allowed:false},req()).reason,'authorization');assert.equal(s.execute({...actor,tenant:'t2'},req()).reason,'authorization');
 });
 test('command getters are read once and replay matches the applied payload',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{
   let reads=0,ids=0;
   const r={...req(),get id(){return ++ids===1?'move':'changed'},get args(){return {...req().args,target:++reads===1?'n2':'n3'}}};
   assert.equal(s.execute(actor,r).ok,true);
   assert.equal(reads,1);assert.equal(ids,1);
   assert.equal(s.snapshot().state.workspaces.w.owner,'n2');
   assert.equal(s.pending()[0].id,'move');
   assert.equal(s.execute(actor,req()).replayed,true);
   assert.equal(s.execute(actor,{...req(),args:{...req().args,target:'n3'}}).reason,'id_conflict');
  }finally{s.close()}
 });
 test('policy cannot change the command used for the transition and journal',t=>{
  const path=fixture(t),original=req();
  const s=new ControlStore(path,{...handlers,authorize:(subject,request,state)=>{
   const allowed=handlers.authorize(subject,request,state);
   original.id='changed';original.kind='fault';original.expectedRevision=99;original.args.target='n3';
   request.id='also-changed';request.args.target='n4';
   return allowed;
  }});
  try{
   assert.equal(s.execute(actor,original).ok,true);
   assert.equal(s.snapshot().state.workspaces.w.owner,'n2');
   assert.deepEqual(s.pending().map(x=>[x.id,x.kind]),[['move','move']]);
  }finally{s.close()}
  const reopened=new ControlStore(path,handlers);
  try{assert.equal(reopened.execute(actor,req()).replayed,true);assert.equal(reopened.snapshot().revision,1)}finally{reopened.close()}
 });
 test('throwing payload and request getters leave the journal unchanged',t=>{
  const s=new ControlStore(fixture(t),handlers);
  try{
   assert.equal(s.execute(actor,{...req(),get args(){throw Error('bad args')}}).reason,'invalid_payload');
   assert.equal(s.execute(actor,{...req(),get id(){throw Error('bad id')}}).reason,'invalid');
   assert.equal(s.snapshot().revision,0);assert.deepEqual(s.pending(),[]);
  }finally{s.close()}
 });
 test('ID collision and stale revision',t=>{
  const s=use(t,fixture(t));s.execute(actor,req());assert.equal(s.execute(actor,{...req(),args:{...req().args,target:'n3'}}).reason,'id_conflict');assert.equal(s.execute(actor,req('new')).reason,'revision_conflict');
 });
 for(const [label,override,reason] of [
  ['rejected async policy',{authorize:async()=>{await Promise.resolve();throw Error('async policy')}},'authorization'],
  ['resolved async policy',{authorize:async()=>true},'authorization'],
  ['rejected async transition',{transition:async state=>{state.workspaces.w.owner='corrupt';await Promise.resolve();throw Error('async transition')}},'transition_rejected'],
  ['resolved async transition',{transition:state=>{state.workspaces.w.owner='corrupt';return Object.assign(Promise.resolve({ok:true}),{ok:true})}},'transition_rejected']
 ])test(label+' is refused without committing or leaking a rejection',async t=>{
  const path=fixture(t);
  const s=new ControlStore(path,{...handlers,...override});
  try{
   assert.deepEqual(s.execute(actor,req()),{ok:false,reason});
   // Give rejected native promises a full turn to surface if unhandled.
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual(s.snapshot(),{revision:0,state:handlers.initial});
   assert.deepEqual(s.pending(),[]);
  }finally{s.close()}
  const reopened=use(t,path),db=inspect(t,path);
  assert.deepEqual(reopened.snapshot(),{revision:0,state:handlers.initial});
  assert.deepEqual(['operations','outbox'].map(name=>db.prepare('SELECT count(*) n FROM '+name).get().n),[0,0]);
  assert.equal(reopened.execute(actor,req()).revision,1);
  assert.equal(reopened.execute(actor,req()).replayed,true);
  assert.deepEqual(['operations','outbox'].map(name=>db.prepare('SELECT count(*) n FROM '+name).get().n),[1,1]);
 });
 test('two connections serialize optimistic changes',t=>{
  const path=fixture(t),a=use(t,path),b=use(t,path);assert.equal(a.execute(actor,req()).ok,true);assert.equal(b.execute(actor,{...req('freeze'),kind:'freeze'}).reason,'revision_conflict');assert.equal(b.snapshot().revision,1);
 });
 test('exception rolls back all records',t=>{
  const s=use(t,fixture(t));assert.throws(()=>s.execute(actor,{...req(),kind:'fault'}),/injected/);assert.equal(s.snapshot().state.workspaces.w.owner,'n1');assert.equal(s.snapshot().revision,0);assert.equal(s.pending().length,0);
 });
 // Inject a statement failure after earlier writes, not merely a transition exception.
 for(const [table,journalBefore] of [['operations',0],['outbox',1]])test('command rolls back when '+table+' insert fails',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);
  try{
   const db=new DatabaseSync(path);
   try{
    db.exec(`CREATE TRIGGER command_sql_fault BEFORE INSERT ON ${table} BEGIN
     SELECT CASE WHEN (SELECT revision FROM control_state WHERE id=1)<>1
      OR (SELECT count(*) FROM operations)<>${journalBefore}
      THEN RAISE(ABORT,'unexpected command SQL boundary') END;
     SELECT RAISE(ABORT,'injected command SQL failure');
    END;`);
    assert.throws(()=>s.execute(actor,req()),/injected command SQL failure/);
    assert.deepEqual(s.snapshot(),{revision:0,state:handlers.initial});
    assert.deepEqual(s.pending(),[]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);
    // Remove the fixture-only trigger before reopening the exact-schema store.
    db.exec('DROP TRIGGER command_sql_fault');
   }finally{db.close()}
  }finally{s.close()}
  const reopened=use(t,path),db=inspect(t,path);
  assert.deepEqual(reopened.snapshot(),{revision:0,state:handlers.initial});
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);
  assert.equal(reopened.execute(actor,req()).revision,1);
  assert.equal(reopened.execute(actor,req()).replayed,true);
  assert.equal(reopened.snapshot().state.workspaces.w.owner,'n2');
  assert.equal(reopened.snapshot().revision,1);
  assert.deepEqual(reopened.pending().map(x=>({...x})),[event]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n,1);
 });
 test('unfenced move does not commit',t=>{
  const s=use(t,fixture(t));assert.equal(s.execute(actor,{...req(),args:{...req().args,fenced:false}}).reason,'transition_rejected');assert.equal(s.snapshot().revision,0);
 });
 test('reservation and verified receipt persist; retry does not dispatch twice',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);s.execute(actor,req());
  assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'reserved'});s.close();
  const before=new ControlStore(path,handlers);
  try{
   assert.deepEqual(before.reserveDelivery(event,'worker'),{ok:true,state:'reconcile'});
   assert.deepEqual(before.reserveDelivery(event,'parallel'),{ok:true,state:'reconcile'});
   assert.deepEqual(before.finishDelivery(event,'worker',receipt),{ok:true,replayed:false});
  }finally{before.close()}
  const r=use(t,path);
  assert.deepEqual(r.reserveDelivery(event,'worker'),{ok:true,state:'delivered'});
  assert.deepEqual(r.finishDelivery(event,'worker',receipt),{ok:true,replayed:true});
  assert.deepEqual(r.finishDelivery(event,'worker','b'.repeat(64)),{ok:false,reason:'receipt_conflict'});
  assert.deepEqual(r.pending(),[]);
 });
 test('wrong scope, unverified, no claim and wrong worker cannot mark delivered',t=>{
  const s=use(t,fixture(t));s.execute(actor,req());
  assert.equal(s.finishDelivery(event,'worker',receipt).ok,false);
  for(const change of [{tenant:'other'},{kind:'freeze'},{revision:2}]){
   assert.equal(s.reserveDelivery({...event,...change},'worker').ok,false);
  }
  assert.equal(s.reserveDelivery(event,'worker').state,'reserved');
  assert.equal(s.finishDelivery(event,'stranger',receipt).ok,false);
  assert.equal(s.finishDelivery({...event,revision:2},'worker',receipt).ok,false);
  assert.equal(s.finishDelivery(event,'worker','c'.repeat(64)).reason,'unverified');
  assert.equal(s.pending().length,1);
 });
 test('store without verified receipt configuration cannot reserve or acknowledge',t=>{
  const path=fixture(t),s=new ControlStore(path,{...handlers,verifyReceipt:undefined});cleanup.get(t).push(s);s.execute(actor,req());
  assert.equal(s.reserveDelivery(event,'worker').ok,false);
  assert.equal(s.finishDelivery(event,'worker',receipt).ok,false);
  assert.equal(s.pending().length,1);
 });
 test('an asynchronous or throwing verifier never records delivery',async t=>{
  const path=fixture(t);
  const a=new ControlStore(path,{...handlers,verifyReceipt:async()=>{throw Error('unavailable')}});
  a.execute(actor,req());
  assert.equal(a.reserveDelivery(event,'worker').state,'reserved');
  assert.equal(a.finishDelivery(event,'worker',receipt).reason,'unverified');
  await new Promise(resolve=>setImmediate(resolve));a.close();
  const b=new ControlStore(path,{...handlers,verifyReceipt:()=>{throw Error('verification failed')}});
  cleanup.get(t).push(b);
  assert.throws(()=>b.finishDelivery(event,'worker',receipt),/verification failed/);
  assert.equal(b.pending().length,1);
  assert.equal(b.reserveDelivery(event,'worker').state,'reconcile');
 });
 for(const [label,make] of [
  ['cross-realm rejected promise',()=>runInNewContext("Promise.reject(new Error('verification unavailable'))")],
  ['rejected promise with shadowed catch',()=>Object.assign(Promise.reject(Error('verification unavailable')),{catch:null})],
  ['resolved cross-realm promise',()=>runInNewContext('Promise.resolve(true)')]
 ])test(label+' cannot acknowledge delivery or leak a rejection',async t=>{
  const path=fixture(t);
  const s=new ControlStore(path,{...handlers,verifyReceipt:make});
  try{
   assert.equal(s.execute(actor,req()).ok,true);
   assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'reserved'});
   assert.deepEqual(s.finishDelivery(event,'worker',receipt),{ok:false,reason:'unverified'});
   await new Promise(resolve=>setImmediate(resolve));
   assert.equal(s.pending().length,1);
  }finally{s.close()}
  const reopened=use(t,path),db=inspect(t,path);
  assert.equal(db.prepare('SELECT delivered FROM outbox WHERE id=?').get(event.id).delivered,0);
  assert.deepEqual({...db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts WHERE id=?').get(event.id)},{consumer:'worker',receipt_digest:null});
  assert.deepEqual(reopened.reserveDelivery(event,'worker'),{ok:true,state:'reconcile'});
  assert.deepEqual(reopened.finishDelivery(event,'worker',receipt),{ok:true,replayed:false});
  assert.deepEqual(reopened.finishDelivery(event,'worker',receipt),{ok:true,replayed:true});
  assert.deepEqual(reopened.pending(),[]);
 });
 test('SIGKILL after reservation leaves ambiguous outcome for reconciliation',t=>{
  const path=fixture(t),s=new ControlStore(path,handlers);s.execute(actor,req());s.close();
  const c=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'reserve-child',path],{timeout:10000});
  assert.ifError(c.error);
  assert.equal(String(c.stdout).trim(),'crash-phase:after_reservation',String(c.stderr));
  if(process.platform==='win32'){
   assert.equal(c.signal,null);
   assert.equal(c.status,1,String(c.stderr));
  }else{
   assert.equal(c.signal,'SIGKILL',String(c.stderr));
   assert.equal(c.status,null);
  }
  const r=use(t,path);
  assert.deepEqual(r.reserveDelivery(event,'worker'),{ok:true,state:'reconcile'});
  assert.equal(r.pending().length,1);
  assert.deepEqual(r.finishDelivery(event,'worker',receipt),{ok:true,replayed:false});
 });
 test('v1 mixed delivery history survives upgrade and pending receipt completion',t=>{
  const path=fixture(t);
  const first=req(),second={...req('move-again',1),args:{...req().args,epoch:2,target:'n3'}};
  const secondEvent={...event,id:second.id,revision:2};
  const state={workspaces:{w:{tenant:'t1',owner:'n3',epoch:3,active:true}}};
  const historicalRows=db=>[
   db.prepare('SELECT * FROM control_state ORDER BY id').all(),
   db.prepare('SELECT * FROM operations ORDER BY revision').all(),
   db.prepare('SELECT * FROM outbox ORDER BY revision').all()
  ];
  let before;
  const old=new DatabaseSync(path);
  try{
   legacy(old);
   old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
   old.prepare('INSERT INTO control_state VALUES(1,2,?)').run(JSON.stringify(state));
   for(const [request,revision,delivered] of [[first,1,1],[second,2,0]]){
    const args=Object.fromEntries(Object.entries(request.args).sort(([a],[b])=>a<b?-1:a>b?1:0));
    const fingerprint=createHash('sha256').update(JSON.stringify({actor:actor.id,args,kind:request.kind,tenant:actor.tenant})).digest('hex');
    old.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(request.id,actor.tenant,actor.id,request.kind,fingerprint,JSON.stringify({epoch:revision+1,ok:true}),revision);
    old.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run(request.id,actor.tenant,request.kind,revision,delivered);
   }
   before=historicalRows(old);
  }finally{old.close()}
  const upgraded=new ControlStore(path,handlers);
  try{
   const db=new DatabaseSync(path,{readOnly:true});
   try{
    assert.deepEqual(meta(db),[0x454d4347,2]);
    assert.deepEqual(historicalRows(db),before);
    assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
   }finally{db.close()}
   assert.deepEqual(upgraded.snapshot(),{revision:2,state});
   assert.deepEqual(upgraded.pending().map(x=>({...x})),[secondEvent]);
   for(const [request,revision] of [[first,1],[second,2]])
    assert.deepEqual(upgraded.execute(actor,request),{ok:true,replayed:true,result:{epoch:revision+1,ok:true},revision});
   assert.deepEqual(upgraded.reserveDelivery(event,'worker'),{ok:true,state:'delivered'});
   assert.equal(upgraded.finishDelivery(event,'worker',receipt).ok,false);
   assert.deepEqual(upgraded.reserveDelivery(secondEvent,'worker'),{ok:true,state:'reserved'});
   assert.deepEqual(upgraded.finishDelivery(secondEvent,'worker',receipt),{ok:true,replayed:false});
  }finally{upgraded.close()}
  const reopened=use(t,path),db=inspect(t,path);
  assert.deepEqual(reopened.snapshot(),{revision:2,state});
  assert.deepEqual(reopened.pending(),[]);
  assert.deepEqual(reopened.finishDelivery(secondEvent,'worker',receipt),{ok:true,replayed:true});
  assert.deepEqual(reopened.reserveDelivery(event,'worker'),{ok:true,state:'delivered'});
  const after=historicalRows(db);
  assert.deepEqual(after.slice(0,2),before.slice(0,2));
  assert.deepEqual(after[2].map(x=>({...x})),before[2].map(x=>({...x,delivered:1})));
  assert.deepEqual(db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts').all().map(x=>({...x})),
   [{id:second.id,consumer:'worker',receipt_digest:receipt}]);
 });
 test('v1 delivered rows remain closed without inventing a receipt',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  legacy(old);old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
  old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
  old.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('move','t1','admin','move',createHash('sha256').update(JSON.stringify({actor:'admin',args:{epoch:1,fenced:true,target:'n2',workspace:'w'},kind:'move',tenant:'t1'})).digest('hex'),'{"ok":true}',1);
  old.exec("INSERT INTO outbox VALUES('move','t1','move',1,1)");old.close();
  const s=use(t,path);
  assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'delivered'});
  assert.equal(s.finishDelivery(event,'worker',receipt).ok,false);
  assert.deepEqual(s.pending(),[]);
 });
 test('policy cannot persist unrelated workspace changes or alter transition input',t=>{
  const path=fixture(t);
  const initial={workspaces:{...handlers.initial.workspaces,other:{tenant:'t2',owner:'n9',epoch:1,active:true}}};
  const s=new ControlStore(path,{...handlers,initial,authorize:(subject,request,state)=>{
   const allowed=handlers.authorize(subject,request,state);
   state.workspaces.other.owner='unexpected';
   state.workspaces.w.epoch=99;
   return allowed;
  }});
  try{
   assert.equal(s.execute(actor,req()).ok,true);
   assert.deepEqual(s.snapshot().state.workspaces.other,initial.workspaces.other);
   assert.equal(s.snapshot().state.workspaces.w.epoch,2);
   assert.equal(s.snapshot().state.workspaces.w.owner,'n2');
   assert.equal(s.pending().length,1);
   assert.equal(s.execute(actor,req()).replayed,true);
   assert.equal(s.snapshot().revision,1);
  }finally{s.close()}
  const reopened=new ControlStore(path,handlers);
  try{
   assert.deepEqual(reopened.snapshot().state.workspaces.other,initial.workspaces.other);
   assert.equal(reopened.snapshot().state.workspaces.w.epoch,2);
   assert.equal(reopened.pending().length,1);
  }finally{reopened.close()}
 });
 test('policy mutations cannot turn a rejected transition into a commit',t=>{
  const s=new ControlStore(fixture(t),{...handlers,authorize:(_subject,_request,state)=>{
   state.workspaces.w.epoch=99;
   return true;
  }});
  try{
   const r=req();
   assert.equal(s.execute(actor,{...r,args:{...r.args,epoch:99}}).reason,'transition_rejected');
   assert.equal(s.snapshot().revision,0);
   assert.equal(s.snapshot().state.workspaces.w.epoch,1);
   assert.deepEqual(s.pending(),[]);
  }finally{s.close()}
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

 // Each child opens its own SQLite connection before the parent releases both.
 // This proves cross-process outcomes, not a deterministic overlap of locks.
 async function race(path,mode,identities){
  const children=[],ready=new Set();
  const jobs=identities.map((identity,index)=>new Promise((resolve,reject)=>{
   const c=spawn(process.execPath,[fileURLToPath(import.meta.url),'race-child',path,mode,identity],
    {stdio:['ignore','pipe','pipe','ipc'],timeout:15000});
   children.push(c);
   let stdout='',stderr='',failure;
   c.stdout.on('data',d=>{stdout+=d});
   c.stderr.on('data',d=>{stderr+=d});
   c.on('error',e=>{failure=e});
   c.on('message',m=>{
    if(m!=='ready'||ready.has(index)){failure=Error('invalid race readiness');c.kill();return}
    ready.add(index);
    if(ready.size===identities.length)for(const peer of children){
     if(peer.connected)peer.send('go',err=>{if(err){failure=err;peer.kill()}});
    }
   });
   c.once('close',(code,signal)=>{
    if(failure||code!==0||signal||!ready.has(index)){
     reject(failure||Error('race child failed: '+code+'/'+signal+' '+stderr));return
    }
    try{resolve(JSON.parse(stdout))}catch(e){reject(e)}
   });
  }));
  // Wait for every process to exit before the fixture removes SQLite files.
  const settled=await Promise.allSettled(jobs);
  const failed=settled.find(x=>x.status==='rejected');
  if(failed)throw failed.reason;
  return settled.map(x=>x.value);
 }
 test('independent processes cannot commit two distinct commands at one revision',async t=>{
  const path=fixture(t);new ControlStore(path,handlers).close();
  const ids=['move-a','move-b'];
  const results=await race(path,'execute',ids);
  const winner=results.findIndex(r=>r.ok);
  assert.notEqual(winner,-1);
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.equal(results[winner].revision,1);
  assert.deepEqual(results[1-winner],{ok:false,reason:'revision_conflict'});
  const s=use(t,path),db=inspect(t,path);
  assert.equal(s.snapshot().revision,1);
  assert.equal(s.snapshot().state.workspaces.w.epoch,2);
  assert.equal(s.pending().length,1);
  assert.equal(s.pending()[0].id,ids[winner]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,1);
 });
 test('independent processes replay one identical command without duplicate writes',async t=>{
  const path=fixture(t);new ControlStore(path,handlers).close();
  const results=await race(path,'execute',['move','move']);
  assert.ok(results.every(r=>r.ok&&r.revision===1&&r.result.epoch===2));
  assert.equal(results.filter(r=>r.replayed===true).length,1);
  const s=use(t,path),db=inspect(t,path);
  assert.equal(s.snapshot().revision,1);
  assert.equal(s.pending().length,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,1);
 });
 const otherEvent={...event,id:'move-second',revision:2};
 function reserveOtherDelivery(store){
  const next=req(otherEvent.id,1);
  next.args.epoch=2;
  next.args.target='n3';
  assert.equal(store.execute(actor,next).ok,true);
  assert.deepEqual(store.reserveDelivery(otherEvent,'other-worker'),{ok:true,state:'reserved'});
 }
 const receiptRows=db=>['control_state','operations','outbox','delivery_receipts']
  .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const completedRows=(before,digest)=>[before[0],before[1],
  before[2].map(r=>r.id===event.id?Object.assign(Object.create(null),r,{delivered:1}):r),
  before[3].map(r=>r.id===event.id?Object.assign(Object.create(null),r,{receipt_digest:digest}):r)];
 for(const secondDigest of [receipt,'b'.repeat(64)]){
  const identical=secondDigest===receipt;
  test('independent receipt completions '+(identical?'replay the same digest':'reject a conflicting digest'),async t=>{
   const path=fixture(t),s=use(t,path);
   assert.equal(s.execute(actor,req()).ok,true);
   assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'reserved'});
   reserveOtherDelivery(s);
   const db=inspect(t,path);
   const before=receiptRows(db);
   const digests=[receipt,secondDigest];
   const results=await race(path,'finish',digests);
   const winner=results.findIndex(r=>r.ok&&r.replayed===false);
   assert.notEqual(winner,-1);
   assert.deepEqual(results[1-winner],identical?{ok:true,replayed:true}:{ok:false,reason:'receipt_conflict'});
   const expected=completedRows(before,digests[winner]);
   assert.deepEqual(receiptRows(db),expected);
   const restored=use(t,path);
   assert.deepEqual(restored.pending().map(r=>r.id),[otherEvent.id]);
   assert.deepEqual(restored.finishDelivery(event,'worker',digests[winner]),{ok:true,replayed:true});
   assert.deepEqual(receiptRows(db),expected);
  });
 }
 for(const digests of [[receipt,'c'.repeat(64)],['c'.repeat(64),receipt],['c'.repeat(64),'c'.repeat(64)]]){
  test('independent receipt completions refuse unverified digests '+digests.map(d=>d[0]).join(''),async t=>{
   const path=fixture(t),s=new ControlStore(path,handlers);
   try{
    assert.equal(s.execute(actor,req()).ok,true);
    assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'reserved'});
    reserveOtherDelivery(s);
   }finally{s.close()}
   const db=inspect(t,path),before=receiptRows(db);
   const results=await race(path,'finish',digests);
   assert.deepEqual(results,digests.map(d=>d===receipt?{ok:true,replayed:false}:{ok:false,reason:'unverified'}));
   const committed=digests.includes(receipt);
   const completed=completedRows(before,receipt);
   assert.deepEqual(receiptRows(db),committed?completed:before);
   const restored=use(t,path);
   assert.deepEqual(restored.pending().map(r=>r.id),committed?[otherEvent.id]:[event.id,otherEvent.id]);
   assert.deepEqual(restored.finishDelivery(event,'worker',receipt),{ok:true,replayed:committed});
   assert.deepEqual(restored.pending().map(r=>r.id),[otherEvent.id]);
   assert.deepEqual(receiptRows(db),completed);
  });
 }
 test('independent processes acquire only one durable delivery claim',async t=>{
  const path=fixture(t),s=use(t,path);
  assert.equal(s.execute(actor,req()).ok,true);
  const ids=['worker-a','worker-b'];
  const results=await race(path,'claim',ids);
  assert.deepEqual(results.map(r=>r.state).sort(),['reconcile','reserved']);
  assert.ok(results.every(r=>r.ok));
  const winner=results.findIndex(r=>r.state==='reserved'),db=inspect(t,path);
  const claims=db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts').all();
  assert.equal(claims.length,1);
  assert.equal(claims[0].consumer,ids[winner]);
  assert.equal(claims[0].receipt_digest,null);
  assert.equal(s.finishDelivery(event,ids[1-winner],receipt).ok,false);
  assert.deepEqual(s.finishDelivery(event,ids[winner],receipt),{ok:true,replayed:false});
  assert.deepEqual(s.pending(),[]);
 });
}
