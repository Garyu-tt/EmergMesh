import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ControlStore} from './store.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';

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
if(process.argv[2]==='open-child'){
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
 for(const mode of ['getter','setter'])test('nested array '+mode+' is refused without invoking accessors',t=>{
  const path=fixture(t);let accesses=0,authorizations=0,transitions=0;
  const values=()=>{
   const inner=[];
   Object.defineProperty(inner,'0',mode==='getter'?{get(){accesses++;return 7}}:{set(v){accesses++;}});
   return [inner];
  };
  const opts={authorize:()=>{authorizations++;return true},transition:()=>{transitions++;return {ok:true}}};
  assert.throws(()=>new ControlStore(path,{...opts,initial:{values:values()}}),/invalid_json/);
  const db=new DatabaseSync(path);try{
   assert.deepEqual(meta(db),[0,0]);
   assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().n,0);
  }finally{db.close()}
  const s=new ControlStore(path,{...opts,initial:{values:[]}});cleanup.get(t).push(s);
  const command={id:'array',kind:'array',expectedRevision:0,args:{values:values()}};
  assert.deepEqual(s.execute(actor,command),{ok:false,reason:'invalid_payload'});
  assert.equal(accesses,0);assert.equal(authorizations,0);assert.equal(transitions,0);
  assert.deepEqual(s.snapshot(),{revision:0,state:{values:[]}});assert.deepEqual(s.pending(),[]);
  const dense={...command,args:{values:[[7]]}};
  assert.equal(s.execute(actor,dense).ok,true);
  const reopened=new ControlStore(path,opts);cleanup.get(t).push(reopened);
  assert.equal(reopened.execute(actor,dense).replayed,true);
  assert.equal(transitions,1);assert.equal(reopened.pending().length,1);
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
 test('v1 delivered rows remain closed without inventing a receipt',t=>{
  const path=fixture(t),old=new DatabaseSync(path);
  legacy(old);old.exec('PRAGMA application_id=0x454d4347; PRAGMA user_version=1');
  old.prepare('INSERT INTO control_state VALUES(1,1,?)').run(JSON.stringify(handlers.initial));
  old.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('move','t1','admin','move','f','{"ok":true}',1);
  old.exec("INSERT INTO outbox VALUES('move','t1','move',1,1)");old.close();
  const s=use(t,path);
  assert.deepEqual(s.reserveDelivery(event,'worker'),{ok:true,state:'delivered'});
  assert.equal(s.finishDelivery(event,'worker',receipt).ok,false);
  assert.deepEqual(s.pending(),[]);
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
