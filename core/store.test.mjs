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
   const result=mode==='claim'?s.reserveDelivery(event,identity):s.execute(actor,req(identity));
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
 test('WAL retry reports the most recent BUSY at every deadline exit',t=>{
  for(const exit of ['query','sleep','setup','success']){
   let now=0,attempts=0;const timeouts=[],pauses=[];
   const first=Object.assign(Error('first busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const second=Object.assign(Error('second busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const db={exec(sql){timeouts.push(sql);if(exit==='setup'&&timeouts.length===3)now=5000},prepare(sql){
    assert.equal(sql,'PRAGMA journal_mode=WAL');
    return {get(){
     if(++attempts===1){now=4960;throw first}
     if(attempts===2){now=exit==='query'?5000:4995;throw second}
     return {journal_mode:'wal'};
    }};
   }};
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    pauses.push(ms);now+=exit==='setup'||exit==='success'?ms-(pauses.length===2?1:0):ms;
    return 'timed-out';
   });
   try{
    if(exit==='success')requireWal(db);
    else assert.throws(()=>requireWal(db),e=>e===second);
    assert.equal(attempts,exit==='success'?3:2);
    assert.deepEqual(pauses,exit==='query'?[20]:[20,5]);
    assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=20',
     ...(['setup','success'].includes(exit)?['PRAGMA busy_timeout=1']:[]),'PRAGMA busy_timeout=5000']);
   }finally{wait.mock.restore();clock.mock.restore()}
  }
 });
 test('WAL retry does not mask a subsequent non-BUSY refusal',t=>{
  for(const kind of ['locked','foreign-code','non-wal']){
   let now=0,attempts=0;const timeouts=[],pauses=[];
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const terminal=Object.assign(Error(kind),kind==='locked'?
    {code:'ERR_SQLITE_ERROR',errcode:6}:{code:'OTHER',errcode:5});
   const db={exec(sql){timeouts.push(sql)},prepare(sql){
    assert.equal(sql,'PRAGMA journal_mode=WAL');
    return {get(){
     if(++attempts===1)throw busy;
     if(attempts===2){if(kind==='non-wal')return {journal_mode:'delete'};throw terminal}
     return {journal_mode:'wal'};
    }};
   }};
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{pauses.push(ms);now+=ms;return 'timed-out'});
   try{
    assert.throws(()=>requireWal(db),e=>kind==='non-wal'?e.message==='wal_required':e===terminal);
    assert.equal(attempts,2);
    assert.deepEqual(pauses,[20]);
    assert.deepEqual(timeouts,['PRAGMA busy_timeout=20','PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
    requireWal(db);
    assert.equal(attempts,3);
    assert.deepEqual(pauses,[20]);
    assert.deepEqual(timeouts.slice(-2),['PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
   }finally{wait.mock.restore();clock.mock.restore()}
  }
 });
 test('WAL timeout setup failures are not retried as handshake BUSY',t=>{
  for(const phase of ['initial','retry'])for(const errcode of [5,6]){
   const real=new DatabaseSync(':memory:');
   let now=0,attempts=0,setups=0;const timeouts=[],pauses=[];
   const busy=Object.assign(Error('handshake busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const setup=Object.assign(Error('setup refused'),{code:'ERR_SQLITE_ERROR',errcode});
   const db={exec(sql){timeouts.push(sql);
    if(sql!=='PRAGMA busy_timeout=5000'&&++setups===(phase==='initial'?1:2))throw setup;
    real.exec(sql);
   },prepare(sql){assert.equal(sql,'PRAGMA journal_mode=WAL');return {get(){
    if(phase==='retry'&&++attempts===1)throw busy;
    if(phase==='initial')attempts++;
    return {journal_mode:'wal'};
   }}}};
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{pauses.push(ms);now+=ms;return 'timed-out'});
   try{
    assert.throws(()=>requireWal(db),e=>e===setup);
    assert.equal(attempts,phase==='initial'?0:1);
    assert.deepEqual(pauses,phase==='initial'?[]:[20]);
    assert.deepEqual(timeouts,[...Array(phase==='initial'?1:2).fill('PRAGMA busy_timeout=20'),'PRAGMA busy_timeout=5000']);
    assert.equal(real.prepare('PRAGMA busy_timeout').get().timeout,5000);
    requireWal(db);
    assert.equal(attempts,phase==='initial'?1:2);
    assert.deepEqual(pauses,phase==='initial'?[]:[20]);
    assert.deepEqual(timeouts.slice(-2),['PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
    assert.equal(real.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();real.close()}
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
 test('WAL preserves falsy timeout restoration errors after successful negotiation',()=>{
  const dir=mkdtempSync(join(tmpdir(),'wal-restore-'));
  try{
   for(const [i,restore] of [undefined,null,false,0,-0,NaN,''].entries()){
    const db=new DatabaseSync(join(dir,`${i}.sqlite`));
    let restored=0,attempts=0,caught=false;
    try{
     const wrapped={exec(sql){
      if(sql==='PRAGMA busy_timeout=5000'){restored++;throw restore}
      db.exec(sql);
     },prepare(sql){attempts++;return db.prepare(sql)}};
     try{requireWal(wrapped)}catch(error){caught=true;assert.ok(Object.is(error,restore))}
     assert.ok(caught);
     assert.equal(restored,1);
     assert.equal(attempts,1);
     assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
     requireWal(db);
     assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    }finally{db.close()}
   }
  }finally{rmSync(dir,{recursive:true,force:true})}
 });
 test('WAL preserves both falsy failures across negotiation phases',()=>{
  const values=[undefined,null,false,0,-0,NaN,''];
  for(const phase of ['setup','prepare','get'])for(const primary of values)for(const restore of values){
   const db=new DatabaseSync(':memory:');
   let restored=0,attempts=0,caught=false;
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){restored++;throw restore}
     if(phase==='setup')throw primary;
     db.exec(sql);
    },prepare(){attempts++;
     if(phase==='prepare')throw primary;
     return {get(){throw primary}};
    }};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     assert.ok(error instanceof AggregateError);
     assert.ok(Object.hasOwn(error,'cause'));
     assert.ok(Object.is(error.cause,primary));
     assert.equal(error.errors.length,2);
     assert.ok(Object.is(error.errors[0],primary));
     assert.ok(Object.is(error.errors[1],restore));
    }
    assert.ok(caught);
    assert.equal(restored,1);
    assert.equal(attempts,phase==='setup'?0:1);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{db.close()}
  }
 });
 test('WAL preserves terminal falsy failure after BUSY and restoration failure',()=>{
  const values=[undefined,null,false,0,-0,NaN,''];
  for(const phase of ['setup','prepare','get'])for(const primary of values){
   const db=new DatabaseSync(':memory:');
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const restore=Error('restore');
   let setups=0,attempts=0,restored=0,caught=false;
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){restored++;throw restore}
     setups++;
     if(setups===2&&phase==='setup')throw primary;
     db.exec(sql);
    },prepare(){
     attempts++;
     if(attempts===1)return {get(){throw busy}};
     if(phase==='prepare')throw primary;
     return {get(){throw primary}};
    }};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     assert.ok(error instanceof AggregateError);
     assert.ok(Object.hasOwn(error,'cause'));
     assert.ok(Object.is(error.cause,primary));
     assert.equal(error.errors.length,2);
     assert.ok(Object.is(error.errors[0],primary));
     assert.equal(error.errors[1],restore);
    }
    assert.ok(caught);
    assert.equal(setups,2);
    assert.equal(restored,1);
    assert.equal(attempts,phase==='setup'?1:2);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{db.close()}
  }
 });
 test('WAL retains deadline BUSY and restoration failure together',t=>{
  for(const phase of ['query','wake','setup'])for(const restore of [undefined,null,false,0,-0,NaN,'',Error('restore')]){
   const db=new DatabaseSync(':memory:');
   const first=Object.assign(Error('first busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const last=Object.assign(Error('last busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   let now=0,attempts=0,setups=0,restored=0;
   const waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
    waits.push(ms);now=phase==='wake'?5000:now+ms;return 'timed-out';
   });
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){restored++;throw restore}
     db.exec(sql);
     if(++setups===2&&phase==='setup')now=5000;
    },prepare(){return {get(){
     if(++attempts===1)throw first;
     now=5000;throw last;
    }}}};
    const expected=phase==='query'?last:first;
    assert.throws(()=>requireWal(wrapped),error=>{
     assert.ok(error instanceof AggregateError);
     assert.ok(Object.hasOwn(error,'cause'));
     assert.equal(error.cause,expected);
     assert.equal(error.errors.length,2);
     assert.equal(error.errors[0],expected);
     assert.ok(Object.is(error.errors[1],restore));
     return true;
    });
    assert.equal(attempts,phase==='query'?2:1);
    assert.equal(setups,phase==='wake'?1:2);
    assert.equal(restored,1);
    assert.deepEqual(waits,[20]);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL reports only restoration failure after a successful BUSY retry',t=>{
  const dir=mkdtempSync(join(tmpdir(),'wal-retry-restore-'));
  try{
   for(const failures of [1,2,3])for(const [i,restore] of [undefined,null,false,0,-0,NaN,'',Error('restore')].entries()){
    const db=new DatabaseSync(join(dir,`${failures}-${i}.sqlite`));
    let now=0,attempts=0,restored=0,caught=false;
    const waits=[];
    const clock=t.mock.method(performance,'now',()=>now);
    const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now+=ms;return 'timed-out'});
    try{
     db.exec('CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
     const wrapped={exec(sql){
      if(sql==='PRAGMA busy_timeout=5000'){restored++;throw restore}
      db.exec(sql);
     },prepare(sql){
      if(++attempts<=failures)throw Object.assign(Error(`busy ${attempts}`),{code:'ERR_SQLITE_ERROR',errcode:5});
      return db.prepare(sql);
     }};
     try{requireWal(wrapped)}catch(error){caught=true;assert.ok(Object.is(error,restore))}
     assert.ok(caught);
     assert.equal(attempts,failures+1);
     assert.equal(restored,1);
     assert.deepEqual(waits,Array(failures).fill(20));
     assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,20);
     assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
     requireWal(db);
     assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
     assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
     assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    }finally{wait.mock.restore();clock.mock.restore();db.close()}
   }
  }finally{rmSync(dir,{recursive:true,force:true})}
 });
 test('WAL preserves an interrupted retry wait and restores timeout',t=>{
  const restorations=[undefined,null,false,0,-0,NaN,'',Error('restore')];
  for(const phase of [1,2,3])for(const primary of [undefined,null,false,0,-0,NaN,'',Error('wait')])for(const [i,restore] of [null,...restorations].entries()){
   const dual=i!==0;
   const db=new DatabaseSync(':memory:');
   let now=0,attempts=0,restored=0,caught=false;
   const waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);if(waits.length===phase)throw primary;now+=ms;return 'timed-out'});
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){restored++;if(dual)throw restore}
     db.exec(sql);
    },prepare(){attempts++;return {get(){throw Object.assign(Error(`busy ${attempts}`),{code:'ERR_SQLITE_ERROR',errcode:5})}}}};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(dual){
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.ok(Object.is(error.errors[1],restore));
     }else assert.ok(Object.is(error,primary));
    }
    assert.ok(caught);
    assert.equal(attempts,phase);
    assert.equal(restored,1);
    assert.deepEqual(waits,Array(phase).fill(20));
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,dual?20:5000);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL preserves an interrupted fractional retry wait',t=>{
  const restorations=[undefined,null,false,0,-0,NaN,'',Error('restore')];
  for(const phase of [1,2,3])for(const budget of [0.25,1.5,19.75])for(const primary of [undefined,null,false,0,-0,NaN,'',Error('wait')])for(const [i,restore] of [null,...restorations].entries()){
   const dual=i!==0;
   const db=new DatabaseSync(':memory:');
   let now=0,attempts=0,restored=0,caught=false;
   const waits=[],timeouts=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);if(waits.length===phase)throw primary;now+=ms;return 'timed-out'});
   try{
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(sql==='PRAGMA busy_timeout=5000'){restored++;if(dual)throw restore}
     db.exec(sql);
    },prepare(){attempts++;return {get(){if(attempts===phase)now=5000-budget;throw Object.assign(Error(`busy ${attempts}`),{code:'ERR_SQLITE_ERROR',errcode:5})}}}};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(dual){
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.ok(Object.is(error.errors[1],restore));
     }else assert.ok(Object.is(error,primary));
    }
    assert.ok(caught);
    assert.equal(attempts,phase);
    assert.equal(restored,1);
    assert.deepEqual(waits,[...Array(phase-1).fill(20),budget]);
    assert.deepEqual(timeouts,[...Array(phase).fill('PRAGMA busy_timeout=20'),'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,dual?20:5000);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL floors fractional setup budgets and rechecks the deadline',t=>{
  for(const [budget,expected] of [[0.25,0],[0.75,0],[1,1],[1.5,1],[19.75,19],[20,20],[20.25,20]])for(const expires of [false,true]){
   const db=new DatabaseSync(':memory:');
   const primary=Error('handshake');
   let reads=0,now=5000-budget,attempts=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>++reads===1?0:now);
   const wait=t.mock.method(Atomics,'wait',(...args)=>{waits.push(args);throw Error('unexpected wait')});
   try{
    db.exec('PRAGMA busy_timeout=73');
    const wrapped={exec(sql){
     timeouts.push(sql);db.exec(sql);
     if(timeouts.length===1){
      assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,expected);
      if(expires)now=5000;
     }
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');attempts++;
     return {get(){throw primary}};
    }};
    assert.throws(()=>requireWal(wrapped),error=>expires?error.message==='wal_timeout':error===primary);
    assert.equal(attempts,expires?0:1);
    assert.deepEqual(waits,[]);
    assert.deepEqual(timeouts,[`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL retains the last BUSY when fractional retry setup exhausts the deadline',t=>{
  for(const [budget,expected] of [[0.25,0],[0.75,0],[1,1],[1.5,1],[19.75,19],[20,20],[20.25,20]])for(const expires of [false,true]){
   const db=new DatabaseSync(':memory:');
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const terminal=Error('terminal');
   let now=0,attempts=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=5000-budget;return 'timed-out'});
   try{
    const wrapped={exec(sql){
     timeouts.push(sql);db.exec(sql);
     if(timeouts.length===2){
      assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,expected);
      if(expires)now=5000;
     }
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');attempts++;
     return {get(){throw attempts===1?busy:terminal}};
    }};
    assert.throws(()=>requireWal(wrapped),error=>error===(expires?busy:terminal));
    assert.equal(attempts,expires?1:2);
    assert.deepEqual(waits,[20]);
    assert.deepEqual(timeouts,['PRAGMA busy_timeout=20',`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL preserves fractional retry setup failures when restoring timeout also fails',t=>{
  for(const retries of [1,2,3])for(const [budget,expected] of [[0.25,0],[0.75,0],[1,1],[1.5,1],[19.75,19],[20,20],[20.25,20]])for(const expires of [false,true])for(const restore of [undefined,null,false,0,-0,NaN,'',Error('restore')]){
   const db=new DatabaseSync(':memory:');
   const busy=Array.from({length:retries},(_,j)=>Object.assign(Error(`busy ${j}`),{code:'ERR_SQLITE_ERROR',errcode:5}));
   const terminal=Error('terminal');
   let now=0,attempts=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=waits.length===retries?5000-budget:now+ms;return 'timed-out'});
   try{
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(timeouts.length===retries+2)throw restore;
     db.exec(sql);
     if(timeouts.length===retries+1&&expires)now=5000;
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');attempts++;
     return {get(){throw attempts<=retries?busy[attempts-1]:terminal}};
    }};
    const primary=expires?busy[retries-1]:terminal;
    assert.throws(()=>requireWal(wrapped),error=>{
     assert.ok(error instanceof AggregateError);
     assert.equal(error.errors.length,2);
     assert.equal(error.cause,primary);
     assert.equal(error.errors[0],primary);
     assert.ok(Object.is(error.errors[1],restore));
     return true;
    });
    assert.equal(attempts,expires?retries:retries+1);
    assert.deepEqual(waits,Array(retries).fill(20));
    assert.deepEqual(timeouts,[...Array(retries).fill('PRAGMA busy_timeout=20'),`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,expected);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL preserves initial and retry timeout setter exceptions before and after applying the fractional budget',t=>{
  const failures=[undefined,null,false,0,-0,NaN,'',Object.assign(Error('setup BUSY'),{code:'ERR_SQLITE_ERROR',errcode:5})];
  for(const retries of [0,1,3])for(const [budget,expected] of [[0.25,0],[1.5,1],[19.75,19]])for(const applied of [false,true])for(const primary of failures)for(const [i,restore] of [null,undefined,Error('restore'),-0,NaN].entries())for(const restoreApplied of (i===0?[false]:[false,true])){
   const db=new DatabaseSync(':memory:');
   const busy=Array.from({length:retries},(_,j)=>Object.assign(Error(`busy ${j}`),{code:'ERR_SQLITE_ERROR',errcode:5}));
   let now=retries===0?5000-budget:0,attempts=0,caught=false,reads=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>++reads===1?0:now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=waits.length===retries?5000-budget:now+ms;return 'timed-out'});
   try{
    db.exec('PRAGMA busy_timeout=73; CREATE TABLE witness(value); INSERT INTO witness VALUES(7)');
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(timeouts.length===retries+1){if(applied)db.exec(sql);throw primary}
     if(timeouts.length===retries+2&&i!==0){if(restoreApplied)db.exec(sql);throw restore}
     db.exec(sql);
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     assert.ok(attempts<retries);
     return {get(){throw busy[attempts++]}};
    }};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(i===0)assert.ok(Object.is(error,primary));
     else{
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.ok(Object.is(error.errors[1],restore));
     }
    }
    assert.ok(caught);
    assert.equal(attempts,retries);
    assert.deepEqual(waits,Array(retries).fill(20));
    assert.deepEqual(timeouts,[...Array(retries).fill('PRAGMA busy_timeout=20'),`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,i===0||restoreApplied?5000:applied?expected:retries===0?73:20);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('SELECT value FROM witness').get().value,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL recovers a file-backed database after fractional timeout setup refusal',t=>{
  for(const retries of [0,1])for(const applied of [false,true])for(const restoration of ['ok','before','after']){
   const dir=mkdtempSync(join(tmpdir(),'emergmesh-wal-recover-'));
   const path=join(dir,'db.sqlite');
   const db=new DatabaseSync(path);
   const primary=Object.assign(Error('setup BUSY'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const busy=Object.assign(Error('handshake BUSY'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const restore=Error('restore refused');
   let now=retries===0?4998.5:0,reads=0,attempts=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>++reads===1?0:now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=4998.5;return 'timed-out'});
   try{
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=73; CREATE TABLE witness(value); INSERT INTO witness VALUES(7)');
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(timeouts.length===retries+1){if(applied)db.exec(sql);throw primary}
     if(timeouts.length===retries+2&&restoration!=='ok'){
      if(restoration==='after')db.exec(sql);
      throw restore;
     }
     db.exec(sql);
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     assert.ok(attempts<retries);
     return {get(){attempts++;throw busy}};
    }};
    assert.throws(()=>requireWal(wrapped),error=>{
     if(restoration==='ok')return error===primary;
     assert.ok(error instanceof AggregateError);
     assert.equal(error.cause,primary);
     assert.deepEqual(error.errors,[primary,restore]);
     return true;
    });
    assert.equal(attempts,retries);
    assert.deepEqual(waits,Array(retries).fill(20));
    assert.deepEqual(timeouts,[...Array(retries).fill('PRAGMA busy_timeout=20'),'PRAGMA busy_timeout=1','PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,restoration==='before'?(applied?1:retries?20:73):5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
    assert.equal(db.prepare('SELECT value FROM witness').get().value,7);
    // A separate opener can still write before the original connection retries.
    // This detects a leaked transaction or lock as well as loss of committed data.
    const peer=new DatabaseSync(path);
    try{
     peer.exec('PRAGMA busy_timeout=0');
     assert.equal(peer.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
     peer.exec('BEGIN IMMEDIATE; INSERT INTO witness VALUES(5); ROLLBACK');
     assert.equal(peer.isTransaction,false);
     assert.deepEqual(peer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[7]);
     peer.exec('BEGIN IMMEDIATE; INSERT INTO witness VALUES(6); COMMIT');
     assert.equal(peer.isTransaction,false);
    }finally{peer.close()}
    assert.deepEqual(db.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7]);
    // Retry the real handshake without manually repairing the timeout or journal mode.
    requireWal(db);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    db.exec('INSERT INTO witness VALUES(8)');
    const walPeer=new DatabaseSync(path);
    try{
     walPeer.exec('PRAGMA busy_timeout=0');
     // A real competing writer must fail without starting a transaction.
     // Releasing the original writer must allow the same peer to retry.
     db.exec('BEGIN IMMEDIATE; INSERT INTO witness VALUES(10)');
     try{
      assert.throws(()=>walPeer.exec('BEGIN IMMEDIATE'),error=>error.code==='ERR_SQLITE_ERROR'&&(error.errcode&255)===5);
      assert.equal(walPeer.isTransaction,false);
      assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8]);
      // Checkpoint must not report success while a separate writer is active.
      assert.equal(walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,1);
      assert.equal(db.isTransaction,true);
      assert.equal(walPeer.isTransaction,false);
     }finally{db.exec('ROLLBACK')}
     assert.equal(db.isTransaction,false);
     const afterWriter=walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
     assert.deepEqual([afterWriter.busy,afterWriter.log,afterWriter.checkpointed],[0,0,0]);
     // A reader's established snapshot must survive a peer commit. A
     // truncating checkpoint cannot finish until that snapshot is released.
     db.exec('BEGIN');
     try{
      assert.deepEqual(db.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8]);
      walPeer.exec('BEGIN IMMEDIATE; INSERT INTO witness VALUES(9); COMMIT');
      assert.equal(walPeer.isTransaction,false);
      assert.deepEqual(db.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8]);
      assert.equal(walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,1);
     }finally{db.exec('ROLLBACK')}
     assert.deepEqual(db.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9]);
     const checkpoint=walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
     assert.equal(checkpoint.busy,0);
     assert.equal(checkpoint.log,0);
     assert.equal(checkpoint.checkpointed,0);
     // A stale read snapshot cannot be upgraded after a concurrent commit.
     walPeer.exec('BEGIN');
     try{
      assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9]);
      db.exec('INSERT INTO witness VALUES(11)');
      assert.throws(()=>walPeer.exec('INSERT INTO witness VALUES(12)'),error=>error.code==='ERR_SQLITE_ERROR'&&error.errcode===517);
      assert.equal(walPeer.isTransaction,true);
      assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9]);
     }finally{walPeer.exec('ROLLBACK')}
     assert.equal(walPeer.isTransaction,false);
     walPeer.exec('BEGIN IMMEDIATE; INSERT INTO witness VALUES(12); COMMIT');
     assert.equal(walPeer.isTransaction,false);
     // Both committed generations must survive an explicit checkpoint and a
     // third connection before either of the recovered writers is closed.
     const finalCheckpoint=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
     assert.deepEqual([finalCheckpoint.busy,finalCheckpoint.log,finalCheckpoint.checkpointed],[0,0,0]);
     const observer=new DatabaseSync(path,{readOnly:true});
     try{
      observer.exec('PRAGMA busy_timeout=37');
      const assertConnectionTimeouts=()=>{
       assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
       assert.equal(walPeer.prepare('PRAGMA busy_timeout').get().timeout,0);
       assert.equal(observer.prepare('PRAGMA busy_timeout').get().timeout,37);
      };
      assertConnectionTimeouts();
      assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12]);
      assert.equal(observer.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      // A read-only observer must not mutate the recovered database.
      assert.throws(()=>observer.exec('INSERT INTO witness VALUES(99)'),error=>error.code==='ERR_SQLITE_ERROR'&&(error.errcode&255)===8);
      assert.equal(observer.isTransaction,false);
      assertConnectionTimeouts();
      assert.deepEqual(db.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12]);
      // The same read-only connection can establish a fresh snapshot after
      // the refused write, and release it to observe a concurrent commit.
      observer.exec('BEGIN');
      try{
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12]);
       // A refused write within an active read-only transaction must not
       // abort its snapshot or affect the writable peer.
       assert.throws(()=>observer.exec('INSERT INTO witness VALUES(99)'),error=>error.code==='ERR_SQLITE_ERROR'&&(error.errcode&255)===8);
       assert.equal(observer.isTransaction,true);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12]);
       walPeer.exec('INSERT INTO witness VALUES(13)');
       assert.equal(walPeer.isTransaction,false);
       assert.deepEqual(db.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12]);
       // The refused write must not release the read lock protecting the old snapshot.
       const blockedCheckpoint=walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
       assert.equal(blockedCheckpoint.busy,1);
       assert.ok(blockedCheckpoint.log>0);
       assert.ok(blockedCheckpoint.checkpointed>=0&&blockedCheckpoint.checkpointed<blockedCheckpoint.log);
       assert.equal(observer.isTransaction,true);
       assert.equal(walPeer.isTransaction,false);
       assertConnectionTimeouts();
       // PASSIVE does not report BUSY for a pinned reader, but must not
       // claim all frames were checkpointed while the old snapshot exists.
       const passive=walPeer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
       assert.equal(passive.busy,0);
       assert.equal(passive.log,blockedCheckpoint.log);
       assert.equal(passive.checkpointed,blockedCheckpoint.checkpointed);
       assert.equal(observer.isTransaction,true);
       assert.equal(walPeer.isTransaction,false);
       assertConnectionTimeouts();
      }finally{observer.exec('ROLLBACK')}
      assert.equal(observer.isTransaction,false);
      const drained=walPeer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      assert.equal(drained.busy,0);
      assert.ok(drained.log>0);
      assert.equal(drained.checkpointed,drained.log);
      assertConnectionTimeouts();
      const afterObserver=walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.deepEqual([afterObserver.busy,afterObserver.log,afterObserver.checkpointed],[0,0,0]);
      assertConnectionTimeouts();
      assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13]);
      // A new snapshot must pin the next generation, not reuse the drained one.
      observer.exec('BEGIN');
      try{
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13]);
       walPeer.exec('INSERT INTO witness VALUES(14)');
       const nextFull=walPeer.prepare('PRAGMA wal_checkpoint(FULL)').get();
       assert.equal(nextFull.busy,1);
       assert.ok(nextFull.log>0&&nextFull.checkpointed>=0&&nextFull.checkpointed<nextFull.log);
       assert.equal(observer.isTransaction,true);
       assert.equal(walPeer.isTransaction,false);
       assertConnectionTimeouts();
       // RESTART must also refuse while the second snapshot pins frames.
       const nextRestart=walPeer.prepare('PRAGMA wal_checkpoint(RESTART)').get();
       assert.equal(nextRestart.busy,1);
       assert.equal(nextRestart.log,nextFull.log);
       assert.equal(nextRestart.checkpointed,nextFull.checkpointed);
       assert.equal(observer.isTransaction,true);
       assert.equal(walPeer.isTransaction,false);
       assertConnectionTimeouts();
       const next=walPeer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
       assert.equal(next.busy,0);
       assert.equal(next.log,nextFull.log);
       assert.equal(next.checkpointed,nextFull.checkpointed);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13]);
       assert.equal(observer.isTransaction,true);
       assert.equal(walPeer.isTransaction,false);
       assertConnectionTimeouts();
      }finally{observer.exec('ROLLBACK')}
      const nextFullDrained=walPeer.prepare('PRAGMA wal_checkpoint(FULL)').get();
      assert.equal(nextFullDrained.busy,0);
      assert.ok(nextFullDrained.log>0);
      assert.equal(nextFullDrained.checkpointed,nextFullDrained.log);
      assertConnectionTimeouts();
      const nextRestartDrained=walPeer.prepare('PRAGMA wal_checkpoint(RESTART)').get();
      assert.equal(nextRestartDrained.busy,0);
      assert.equal(nextRestartDrained.log,nextFullDrained.log);
      assert.equal(nextRestartDrained.checkpointed,nextRestartDrained.log);
      assert.equal(observer.isTransaction,false);
      assert.equal(walPeer.isTransaction,false);
      assertConnectionTimeouts();
      const nextDrained=walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.deepEqual([nextDrained.busy,nextDrained.log,nextDrained.checkpointed],[0,0,0]);
      assert.equal(observer.isTransaction,false);
      assertConnectionTimeouts();
      assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13,14]);
      // A reader of the newest WAL frames permits FULL to copy every frame,
      // but still prevents RESTART/TRUNCATE from recycling the WAL.
      walPeer.exec('INSERT INTO witness VALUES(15)');
      observer.exec('BEGIN');
      try{
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13,14,15]);
       const copied=walPeer.prepare('PRAGMA wal_checkpoint(FULL)').get();
       assert.equal(copied.busy,0);
       assert.ok(copied.log>0);
       assert.equal(copied.checkpointed,copied.log);
       for(const mode of ['RESTART','TRUNCATE']){
        const pinned=walPeer.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
        assert.deepEqual([pinned.busy,pinned.log,pinned.checkpointed],[1,copied.log,copied.log]);
        assert.equal(observer.isTransaction,true);
        assert.equal(walPeer.isTransaction,false);
        assertConnectionTimeouts();
       }
       // A subsequent commit must append frames rather than recycle the pinned WAL.
       walPeer.exec('INSERT INTO witness VALUES(16)');
       const appended=walPeer.prepare('PRAGMA wal_checkpoint(FULL)').get();
       assert.equal(appended.busy,1);
       assert.ok(appended.log>copied.log);
       assert.equal(appended.checkpointed,copied.log);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13,14,15]);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13,14,15,16]);
       assert.equal(observer.isTransaction,true);
       assert.equal(walPeer.isTransaction,false);
       assertConnectionTimeouts();
      }finally{observer.exec('ROLLBACK')}
      const recycled=walPeer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.deepEqual([recycled.busy,recycled.log,recycled.checkpointed],[0,0,0]);
      assert.equal(observer.isTransaction,false);
      assert.equal(walPeer.isTransaction,false);
      assertConnectionTimeouts();
      // After recycling, an uncommitted write must remain invisible and
      // rolling it back must leave the recovered connections usable.
      const committed=[6,7,8,9,11,12,13,14,15,16];
      walPeer.exec('BEGIN IMMEDIATE');
      try{
       walPeer.exec('INSERT INTO witness VALUES(17)');
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,17]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),committed);
       assert.equal(walPeer.isTransaction,true);
       assertConnectionTimeouts();
      }finally{walPeer.exec('ROLLBACK')}
      assert.equal(walPeer.isTransaction,false);
      assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),committed);
      db.exec('INSERT INTO witness VALUES(18)');
      assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18]);
      // Roll back only a nested savepoint; retain the outer transaction and commit it.
      walPeer.exec('BEGIN IMMEDIATE');
      try{
       walPeer.exec('INSERT INTO witness VALUES(19); SAVEPOINT nested; INSERT INTO witness VALUES(20)');
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,20]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18]);
       walPeer.exec('ROLLBACK TO nested; RELEASE nested');
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18]);
       assertConnectionTimeouts();
       // RELEASE removes the named savepoint, not the outer transaction.
       assert.throws(()=>walPeer.exec('ROLLBACK TO nested'),/no such savepoint/);
       assert.equal(walPeer.isTransaction,true);
       // Same-name savepoints shadow earlier ones; rollback targets the innermost.
       walPeer.exec('SAVEPOINT nested; INSERT INTO witness VALUES(21); SAVEPOINT nested; INSERT INTO witness VALUES(22)');
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21,22]);
       walPeer.exec('ROLLBACK TO nested; RELEASE nested');
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       // The outer name is visible again and still owns row 21.
       walPeer.exec('ROLLBACK TO nested');
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19]);
       walPeer.exec('INSERT INTO witness VALUES(21); RELEASE nested');
       assert.throws(()=>walPeer.exec('ROLLBACK TO nested'),/no such savepoint/);
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18]);
       // Releasing a non-innermost named savepoint also removes its descendants.
       // The enclosing marker still permits rollback of all released changes.
       walPeer.exec('SAVEPOINT guard; SAVEPOINT middle; INSERT INTO witness VALUES(22); SAVEPOINT leaf; INSERT INTO witness VALUES(23); RELEASE middle');
       assert.throws(()=>walPeer.exec('ROLLBACK TO leaf'),/no such savepoint/);
       assert.throws(()=>walPeer.exec('ROLLBACK TO middle'),/no such savepoint/);
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21,22,23]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18]);
       walPeer.exec('ROLLBACK TO guard; RELEASE guard');
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       assert.equal(walPeer.isTransaction,true);
       // ROLLBACK TO a non-innermost marker discards descendants but retains
       // the target itself, allowing a second rollback without ending BEGIN.
       walPeer.exec('SAVEPOINT guard; INSERT INTO witness VALUES(22); SAVEPOINT middle; INSERT INTO witness VALUES(23); SAVEPOINT leaf; INSERT INTO witness VALUES(24); ROLLBACK TO middle');
       assert.throws(()=>walPeer.exec('ROLLBACK TO leaf'),/no such savepoint/);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21,22]);
       walPeer.exec('INSERT INTO witness VALUES(25); ROLLBACK TO middle; RELEASE middle');
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21,22]);
       assert.throws(()=>walPeer.exec('ROLLBACK TO middle'),/no such savepoint/);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18]);
       walPeer.exec('ROLLBACK TO guard; RELEASE guard');
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       assertConnectionTimeouts();
       walPeer.exec('COMMIT');
      }finally{if(walPeer.isTransaction)walPeer.exec('ROLLBACK')}
      assert.equal(walPeer.isTransaction,false);
      assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
      // A top-level SAVEPOINT starts a transaction without an explicit BEGIN.
      // ROLLBACK TO keeps it open; RELEASE of that outer marker ends it.
      walPeer.exec('SAVEPOINT standalone');
      try{
       assert.equal(walPeer.isTransaction,true);
       walPeer.exec('INSERT INTO witness VALUES(26); SAVEPOINT child; INSERT INTO witness VALUES(27)');
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21,26,27]);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       walPeer.exec('ROLLBACK TO standalone');
       assert.equal(walPeer.isTransaction,true);
       assert.throws(()=>walPeer.exec('RELEASE child'),/no such savepoint/);
       assert.deepEqual(walPeer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       walPeer.exec('RELEASE standalone');
       assert.equal(walPeer.isTransaction,false);
      }finally{if(walPeer.isTransaction)walPeer.exec('ROLLBACK')}
      assertConnectionTimeouts();
      assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
      // Reuse the top-level name; releasing it commits new work without COMMIT.
      walPeer.exec('SAVEPOINT standalone');
      try{
       walPeer.exec('INSERT INTO witness VALUES(28)');
       assert.equal(walPeer.isTransaction,true);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21]);
       walPeer.exec('RELEASE standalone');
       assert.equal(walPeer.isTransaction,false);
       assert.throws(()=>walPeer.exec('ROLLBACK TO standalone'),/no such savepoint/);
       assert.deepEqual(observer.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[...committed,18,19,21,28]);
      }finally{if(walPeer.isTransaction)walPeer.exec('ROLLBACK')}
      const afterRollback=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.deepEqual([afterRollback.busy,afterRollback.log,afterRollback.checkpointed],[0,0,0]);
      assertConnectionTimeouts();
     }finally{observer.close()}
    }finally{walPeer.close()}
    const reopened=new DatabaseSync(path);
    try{
     assert.equal(reopened.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
     assert.deepEqual(reopened.prepare('SELECT value FROM witness ORDER BY value').all().map(row=>row.value),[6,7,8,9,11,12,13,14,15,16,18,19,21,28]);
     assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    }finally{reopened.close()}
   }finally{wait.mock.restore();clock.mock.restore();db.close();rmSync(dir,{recursive:true,force:true})}
  }
 });
 test('WAL retains a failed deferred-constraint savepoint until repaired',()=>{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-deferred-wal-'));
  const path=join(dir,'witness.sqlite');
  try{
   const writer=new DatabaseSync(path);
   try{
    requireWal(writer);
    writer.exec('PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)');
    const reader=new DatabaseSync(path,{readOnly:true});
    try{
     // Full rollback after a failed outer release must end the transaction,
     // invalidate the marker and leave no durable orphan before a fresh retry.
     writer.exec('SAVEPOINT outer_work; INSERT INTO child VALUES(99,99)');
     assert.throws(()=>writer.exec('RELEASE outer_work'),/FOREIGN KEY constraint failed/);
     assert.equal(writer.isTransaction,true);
     // The same independent zero-wait connection must be blocked while
     // the failed outer RELEASE retains the lock, then succeed after rollback.
     const peer=new DatabaseSync(path);
     try{
      peer.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON');
      assert.throws(()=>peer.exec('BEGIN IMMEDIATE'),error=>error.code==='ERR_SQLITE_ERROR'&&(error.errcode&255)===5);
      assert.equal(peer.isTransaction,false);
      assert.equal(writer.isTransaction,true);
      assert.equal(writer.prepare('SELECT count(*) AS n FROM child').get().n,1);
      assert.deepEqual(reader.prepare('SELECT * FROM child').all(),[]);
      writer.exec('ROLLBACK');
      assert.equal(writer.isTransaction,false);
      assert.throws(()=>writer.exec('ROLLBACK TO outer_work'),/no such savepoint/);
      assert.deepEqual(writer.prepare('SELECT * FROM child').all(),[]);
      assert.deepEqual(reader.prepare('SELECT * FROM child').all(),[]);
      assert.deepEqual(writer.prepare('PRAGMA foreign_key_check').all(),[]);
      peer.exec('BEGIN IMMEDIATE; INSERT INTO parent VALUES(88)');
      assert.equal(peer.isTransaction,true);
      assert.deepEqual(reader.prepare('SELECT id FROM parent').all(),[]);
      peer.exec('ROLLBACK');
      assert.equal(peer.isTransaction,false);
      // The released lock must permit an independently durable write, not
      // merely a transaction which can be opened and rolled back.
      // Pin a read snapshot before the peer commits; it must remain stable
      // until the reader ends its transaction, without blocking the WAL writer.
      reader.exec('BEGIN');
      try{
       assert.deepEqual(reader.prepare('SELECT id FROM parent').all(),[]);
       peer.exec('BEGIN IMMEDIATE; INSERT INTO parent VALUES(89); COMMIT');
       assert.equal(peer.isTransaction,false);
       assert.equal(reader.isTransaction,true);
       assert.deepEqual(reader.prepare('SELECT id FROM parent').all(),[]);
       // A zero-wait checkpoint must not truncate a WAL with a pinned reader.
       assert.equal(peer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,1);
       assert.equal(peer.isTransaction,false);
       assert.equal(reader.isTransaction,true);
       assert.deepEqual(reader.prepare('SELECT id FROM parent').all(),[]);
      }finally{if(reader.isTransaction)reader.exec('ROLLBACK')}
      assert.equal(reader.isTransaction,false);
      const drained=peer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.equal(drained.busy,0);
      assert.equal(drained.log,0);
      assert.equal(drained.checkpointed,0);
      assert.deepEqual(reader.prepare('SELECT id FROM parent ORDER BY id').all().map(row=>row.id),[89]);
      assert.equal(peer.prepare('PRAGMA busy_timeout').get().timeout,0);
      assert.equal(writer.prepare('PRAGMA busy_timeout').get().timeout,5000);
     }finally{if(peer.isTransaction)peer.exec('ROLLBACK');peer.close()}
     assert.deepEqual(writer.prepare('SELECT id FROM parent ORDER BY id').all().map(row=>row.id),[89]);
     writer.exec('SAVEPOINT outer_work; INSERT INTO child VALUES(1,42)');
     assert.throws(()=>writer.exec('RELEASE outer_work'),/FOREIGN KEY constraint failed/);
     assert.equal(writer.isTransaction,true);
     assert.equal(writer.prepare('SELECT count(*) AS n FROM child').get().n,1);
     assert.equal(reader.prepare('SELECT count(*) AS n FROM child').get().n,0);
     // A failed outer RELEASE must also permit rollback to the still-live marker.
     writer.exec('ROLLBACK TO outer_work');
     assert.equal(writer.isTransaction,true);
     assert.equal(writer.prepare('SELECT count(*) AS n FROM child').get().n,0);
     assert.equal(reader.prepare('SELECT count(*) AS n FROM child').get().n,0);
     writer.exec('INSERT INTO child VALUES(1,42)');
     assert.throws(()=>writer.exec('RELEASE outer_work'),/FOREIGN KEY constraint failed/);
     assert.equal(writer.isTransaction,true);
     // Both sides of the deferred foreign key must become visible together.
     // A reader pinned before repair must retain the old consistent snapshot.
     reader.exec('BEGIN');
     try{
      assert.deepEqual(reader.prepare('SELECT id FROM parent ORDER BY id').all().map(row=>row.id),[89]);
      assert.deepEqual(reader.prepare('SELECT * FROM child').all(),[]);
      writer.exec('INSERT INTO parent VALUES(42); RELEASE outer_work');
      assert.equal(writer.isTransaction,false);
      assert.equal(reader.isTransaction,true);
      assert.deepEqual(reader.prepare('SELECT id FROM parent ORDER BY id').all().map(row=>row.id),[89]);
      assert.deepEqual(reader.prepare('SELECT * FROM child').all(),[]);
      assert.deepEqual(reader.prepare('PRAGMA foreign_key_check').all(),[]);
     }finally{if(reader.isTransaction)reader.exec('ROLLBACK')}
     assert.equal(reader.isTransaction,false);
     assert.throws(()=>writer.exec('ROLLBACK TO outer_work'),/no such savepoint/);
     assert.deepEqual(reader.prepare('SELECT id FROM parent ORDER BY id').all().map(row=>row.id),[42,89]);
     assert.deepEqual(reader.prepare('SELECT id,parent_id FROM child').all().map(row=>[row.id,row.parent_id]),[[1,42]]);
     assert.deepEqual(reader.prepare('PRAGMA foreign_key_check').all(),[]);
     assert.equal(writer.prepare('PRAGMA busy_timeout').get().timeout,5000);
     assert.deepEqual(writer.prepare('PRAGMA foreign_key_check').all(),[]);
    }finally{reader.close()}
   }finally{if(writer.isTransaction)writer.exec('ROLLBACK');writer.close()}
   const reopened=new DatabaseSync(path);
   try{
    assert.deepEqual(reopened.prepare('SELECT id, parent_id FROM child ORDER BY id').all().map(row=>[row.id,row.parent_id]),[[1,42]]);
    assert.deepEqual(reopened.prepare('SELECT id FROM parent ORDER BY id').all().map(row=>row.id),[42,89]);
    assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{reopened.close()}
  }finally{rmSync(dir,{recursive:true,force:true})}
 });
 test('WAL preserves terminal non-BUSY errors after fractional retry budgets',t=>{
  const failures=[undefined,Error('terminal'),Object.assign(Error('locked'),{code:'ERR_SQLITE_ERROR',errcode:6})];
  for(const retries of [1,3])for(const [budget,expected] of [[0.25,0],[1.5,1],[19.75,19]])for(const phase of ['prepare','get'])for(const primary of failures)for(const dual of [false,true]){
   const db=new DatabaseSync(':memory:');
   const restore=Error('restore');
   const busy=Array.from({length:retries},(_,j)=>Object.assign(Error(`busy ${j}`),{code:'ERR_SQLITE_ERROR',errcode:5}));
   let now=0,attempts=0,caught=false;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=waits.length===retries?5000-budget:now+ms;return 'timed-out'});
   try{
    db.exec('CREATE TABLE witness(value); INSERT INTO witness VALUES(7)');
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(sql==='PRAGMA busy_timeout=5000'&&dual)throw restore;
     db.exec(sql);
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     const n=attempts++;
     assert.ok(n<=retries);
     if(n<retries)return {get(){throw busy[n]}};
     if(phase==='prepare')throw primary;
     return {get(){throw primary}};
    }};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(dual){
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.equal(error.errors[1],restore);
     }else assert.ok(Object.is(error,primary));
    }
    assert.ok(caught);
    assert.equal(attempts,retries+1);
    assert.deepEqual(waits,Array(retries).fill(20));
    assert.deepEqual(timeouts,[...Array(retries).fill('PRAGMA busy_timeout=20'),`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,dual?expected:5000);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('SELECT value FROM witness').get().value,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL refuses real non-WAL mode after fractional BUSY retries',t=>{
  for(const retries of [1,3])for(const [budget,expected] of [[0.25,0],[1.5,1],[19.75,19]])for(const [i,restore] of [null,undefined,null,false,0,-0,NaN,'',Error('restore')].entries())for(const afterApply of [false,true]){
   const db=new DatabaseSync(':memory:');
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const dual=i!==0;
   let now=0,attempts=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=waits.length===retries?5000-budget:now+ms;return 'timed-out'});
   try{
    db.exec('CREATE TABLE witness(value); INSERT INTO witness VALUES(7)');
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(sql==='PRAGMA busy_timeout=5000'&&dual&&!afterApply)throw restore;
     db.exec(sql);
     if(sql==='PRAGMA busy_timeout=5000'&&dual&&afterApply)throw restore;
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');
     if(attempts++<retries)return {get(){throw busy}};
     return db.prepare(sql);
    }};
    assert.throws(()=>requireWal(wrapped),error=>{
     if(!dual)return error.message==='wal_required';
     assert.ok(error instanceof AggregateError);
     assert.equal(error.cause.message,'wal_required');
     assert.equal(error.errors.length,2);
     assert.equal(error.errors[0],error.cause);
     assert.ok(Object.is(error.errors[1],restore));
     return true;
    });
    assert.equal(attempts,retries+1);
    assert.deepEqual(waits,Array(retries).fill(20));
    assert.deepEqual(timeouts,[...Array(retries).fill('PRAGMA busy_timeout=20'),`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,dual&&!afterApply?expected:5000);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
    assert.equal(db.prepare('SELECT value FROM witness').get().value,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL preserves restoration outcome after successful fractional retry',t=>{
  const restorations=[undefined,null,false,0,-0,NaN,'',Error('restore')];
  for(const retries of [1,2,3])for(const [budget,expected] of [[0.25,0],[0.75,0],[1,1],[1.5,1],[19.75,19],[20,20],[20.25,20]])for(const [i,restore] of [null,...restorations].entries()){
   const dir=mkdtempSync(join(tmpdir(),'wal-fractional-success-'));
   const db=new DatabaseSync(join(dir,'db.sqlite'));
   const busy=Array.from({length:retries},(_,j)=>Object.assign(Error(`busy ${j}`),{code:'ERR_SQLITE_ERROR',errcode:5}));
   let now=0,attempts=0;
   const timeouts=[],waits=[];
   const clock=t.mock.method(performance,'now',()=>now);
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);now=waits.length===retries?5000-budget:now+ms;return 'timed-out'});
   try{
    db.exec('CREATE TABLE witness(value INTEGER); INSERT INTO witness VALUES (7)');
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(timeouts.length===retries+2&&i!==0)throw restore;
     db.exec(sql);
    },prepare(sql){
     assert.equal(sql,'PRAGMA journal_mode=WAL');attempts++;
     return attempts<=retries?{get(){throw busy[attempts-1]}}:db.prepare(sql);
    }};
    if(i===0)requireWal(wrapped);
    else assert.throws(()=>requireWal(wrapped),error=>Object.is(error,restore));
    assert.equal(attempts,retries+1);
    assert.deepEqual(waits,Array(retries).fill(20));
    assert.deepEqual(timeouts,[...Array(retries).fill('PRAGMA busy_timeout=20'),`PRAGMA busy_timeout=${expected}`,'PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,i===0?5000:expected);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('SELECT value FROM witness').get().value,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{wait.mock.restore();clock.mock.restore();db.close();rmSync(dir,{recursive:true,force:true})}
  }
 });
 test('WAL preserves clock read errors inside retry loop',t=>{
  const restorations=[undefined,null,false,0,-0,NaN,'',Error('restore')];
  for(const phase of [2,3,4,5,6,7,8,9,10,11])for(const primary of [undefined,null,false,0,-0,NaN,'',Error('clock')])for(const [i,restore] of [null,...restorations].entries()){
   const dual=i!==0;
   const db=new DatabaseSync(':memory:');
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   let reads=0,attempts=0,restored=0,caught=false;
   const waits=[],setups=[];
   db.exec('PRAGMA busy_timeout=73');
   const clock=t.mock.method(performance,'now',()=>{if(++reads===phase)throw primary;return 0});
   const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{waits.push(ms);return 'timed-out'});
   try{
    const wrapped={exec(sql){
     if(sql==='PRAGMA busy_timeout=5000'){restored++;if(dual)throw restore}
     else setups.push(sql);
     db.exec(sql);
    },prepare(){attempts++;return {get(){throw busy}}}};
    try{requireWal(wrapped)}catch(error){
     caught=true;
     if(dual){
      assert.ok(error instanceof AggregateError);
      assert.ok(Object.hasOwn(error,'cause'));
      assert.ok(Object.is(error.cause,primary));
      assert.equal(error.errors.length,2);
      assert.ok(Object.is(error.errors[0],primary));
      assert.ok(Object.is(error.errors[1],restore));
     }else assert.ok(Object.is(error,primary));
    }
    assert.ok(caught);
    assert.equal(reads,phase);
    assert.equal(attempts,phase<=3?0:phase<=7?1:2);
    assert.deepEqual(setups,Array(phase===2?0:phase<=6?1:phase<=10?2:3).fill('PRAGMA busy_timeout=20'));
    assert.equal(restored,1);
    assert.deepEqual(waits,Array(phase<=4?0:phase<=8?1:2).fill(20));
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,dual?(phase===2?73:20):5000);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   }finally{wait.mock.restore();clock.mock.restore();db.close()}
  }
 });
 test('WAL leaves the caller untouched if the initial clock read fails',t=>{
  for(const primary of [undefined,null,false,0,-0,NaN,'',Error('clock')]){
   const db=new DatabaseSync(':memory:');
   let reads=0,caught=false;const calls=[];
   db.exec('PRAGMA busy_timeout=73; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
   const clock=t.mock.method(performance,'now',()=>{reads++;throw primary});
   try{
    const wrapped={exec(sql){calls.push(sql);db.exec(sql)},prepare(sql){calls.push(sql);return db.prepare(sql)}};
    try{requireWal(wrapped)}catch(error){caught=true;assert.ok(Object.is(error,primary))}
    assert.ok(caught);
    assert.equal(reads,1);
    assert.deepEqual(calls,[]);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,73);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
    assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
   }finally{clock.mock.restore();db.close()}
  }
 });
 test('WAL retains a pre-handshake deadline failure when restoration also fails',t=>{
  for(const phase of ['before-setup','after-setup'])for(const [i,restore] of [null,undefined,null,false,0,-0,NaN,'',Error('restore')].entries())for(const afterApply of [false,true]){
   const dual=i!==0;
   const db=new DatabaseSync(':memory:');
   let now=0,reads=0,attempts=0,restored=0;const timeouts=[];
   db.exec('PRAGMA busy_timeout=73; CREATE TABLE witness(value); INSERT INTO witness VALUES(7)');
   const clock=t.mock.method(performance,'now',()=>{
    if(++reads===2&&phase==='before-setup')now=5000;
    return now;
   });
   try{
    const wrapped={exec(sql){
     timeouts.push(sql);
     if(sql==='PRAGMA busy_timeout=5000'){
      restored++;
      if(dual&&!afterApply)throw restore;
      db.exec(sql);
      if(dual)throw restore;
      return;
     }
     db.exec(sql);now=5000;
    },prepare(){attempts++;return {get(){return {journal_mode:'wal'}}}}};
    assert.throws(()=>requireWal(wrapped),error=>{
     if(!dual)return error.message==='wal_timeout';
     assert.ok(error instanceof AggregateError);
     assert.ok(Object.hasOwn(error,'cause'));
     assert.equal(error.cause.message,'wal_timeout');
     assert.equal(error.errors.length,2);
     assert.equal(error.errors[0],error.cause);
     assert.ok(Object.is(error.errors[1],restore));
     return true;
    });
    assert.equal(attempts,0);
    assert.equal(restored,1);
    assert.deepEqual(timeouts,phase==='before-setup'?['PRAGMA busy_timeout=5000']:
     ['PRAGMA busy_timeout=20','PRAGMA busy_timeout=5000']);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,dual&&!afterApply?(phase==='before-setup'?73:20):5000);
    db.exec('PRAGMA busy_timeout=5000');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'memory');
    assert.equal(db.prepare('SELECT value FROM witness').get().value,7);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{clock.mock.restore();db.close()}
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
