import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

const event={id:'first',tenant:'t1',kind:'move',revision:1};
const digest='a'.repeat(64);
const verify=()=>true;
const rejected={ok:false,reason:'rejected'};

function fixture(t){
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec("CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0);");
 db.exec(deliverySql);
 db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
 return db;
}
function invalidRecords(){
 let reads=0;
 const accessor={...event,get id(){reads++;return 'second'}};
 const proxy=new Proxy(event,{get(){reads++;throw Error('unexpected get')},ownKeys(){reads++;throw Error('unexpected ownKeys')},getPrototypeOf(){reads++;throw Error('unexpected getPrototypeOf')}});
 const hidden=Object.defineProperty({...event},'id',{enumerable:false});
 const symbol={...event,[Symbol('extra')]:true};
 const revoked=Proxy.revocable(event,{});revoked.revoke();
 return {records:[null,[],Object.create(event),{...event,extra:1},{...event,revision:0},{...event,tenant:''},{...event,id:'x'.repeat(129)},accessor,proxy,hidden,symbol,revoked.proxy],reads:()=>reads};
}

test('malformed delivery records are rejected before any SQL or caller getter',()=>{
 const {records,reads}=invalidRecords();
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 for(const input of records){
  assert.deepEqual(reserveDelivery(noSQL,verify,input,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,verify,input,'worker',digest),rejected);
 }
 assert.equal(reads(),0);
});

test('refused records do not reserve or acknowledge another event',t=>{
 const db=fixture(t),{records,reads}=invalidRecords();
 for(const input of records)assert.deepEqual(reserveDelivery(db,verify,input,'worker'),rejected);
 assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 for(const input of records)assert.deepEqual(finishDelivery(db,()=>{throw Error('unexpected verifier')},input,'worker',digest),rejected);
 assert.equal(db.prepare('SELECT receipt_digest FROM delivery_receipts').get().receipt_digest,null);
 assert.equal(db.prepare('SELECT sum(delivered) AS n FROM outbox').get().n,0);
 assert.equal(reads(),0);
});

test('native SQLite rows and frozen records preserve identity and replay',t=>{
 const db=fixture(t);
 const row=db.prepare("SELECT id,tenant,kind,revision FROM outbox WHERE id='first'").get();
 assert.equal(Object.getPrototypeOf(row),null);
 assert.deepEqual(reserveDelivery(db,verify,row,'worker'),{ok:true,state:'reserved'});
 let calls=0;
 const check=e=>{calls++;assert.deepEqual(e,{...event,consumer:'worker',digest});return true};
 assert.deepEqual(finishDelivery(db,check,Object.freeze({...event}),'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,check,row,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,2);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});


test('invalid receipt digest and verifier arguments are refused before SQL or verification',t=>{
 let accesses=0,calls=0,coercions=0;
 const noSQL=new Proxy({}, {get(){accesses++;throw Error('unexpected SQL access')}});
 const check=()=>{calls++;return true};
 const boxed={toString(){coercions++;return digest}};
 const invalidDigests=[null,undefined,0,boxed,new String(digest),'a'.repeat(63),'a'.repeat(65),
  'A'.repeat(64),'g'.repeat(64),'a'.repeat(63)+'\n','a'.repeat(63)+'\0'];
 for(const bad of invalidDigests)assert.deepEqual(finishDelivery(noSQL,check,event,'worker',bad),rejected);
 for(const bad of [null,undefined,true,{},'verify']){
  assert.deepEqual(reserveDelivery(noSQL,bad,event,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,bad,event,'worker',digest),rejected);
 }
 assert.deepEqual([accesses,calls,coercions],[0,0,0]);
 const db=fixture(t);
 assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'reserved'});
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 for(const completed of [false,true]){
  const before=snapshot(),priorCalls=calls;
  for(const bad of invalidDigests)assert.deepEqual(finishDelivery(db,check,event,'worker',bad),rejected);
  assert.deepEqual(snapshot(),before);
  assert.equal(calls,priorCalls);
  assert.equal(coercions,0);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:completed});
  assert.equal(calls,priorCalls+1);
 }
});

// readOnly:true is not PRAGMA query_only. A read-only connection may enter
// BEGIN IMMEDIATE; prove both durable tables remain unchanged and distinguish
// inspection/replay from an attempted new durable write.
for(const mode of ['delete','wal'])test('read-only delivery does not commit new claims or receipts ('+mode+')',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-readonly-delivery-'));
 const path=join(dir,'fixture.sqlite');
 const event={id:'first',tenant:'t1',kind:'move',revision:1};
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 const digest='a'.repeat(64),consumer='worker';
 let writer,reader,calls=0;
 const verify=()=>{calls++;return true};
 const state=db=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const readonly=err=>err.code==='ERR_SQLITE_ERROR'&&(err.errcode&255)===8;
 const check=fn=>{
  const before=state(writer);
  try{fn()}finally{
   assert.equal(reader.isTransaction,false);
   assert.deepEqual(state(reader),before);
   assert.deepEqual(state(writer),before);
  }
 };
 try{
  writer=new DatabaseSync(path);
  assert.equal(writer.prepare('PRAGMA journal_mode='+mode).get().journal_mode,mode);
  writer.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  writer.exec(deliverySql);
  writer.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  reader=new DatabaseSync(path,{readOnly:true});
  check(()=>assert.throws(()=>reserveDelivery(reader,verify,event,consumer),readonly));
  assert.equal(calls,0);
  assert.deepEqual(reserveDelivery(writer,verify,event,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(writer,verify,second,consumer),{ok:true,state:'reserved'});
  check(()=>assert.throws(()=>finishDelivery(reader,verify,event,consumer,digest),readonly));
  assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:false});
  check(()=>assert.throws(()=>finishDelivery(reader,verify,second,consumer,digest),readonly));
  // Native read-only opening still allows transactions with no durable writes.
  const beforeReplayCalls=calls;
  check(()=>assert.deepEqual(reserveDelivery(reader,verify,event,consumer),{ok:true,state:'delivered'}));
  check(()=>assert.deepEqual(reserveDelivery(reader,verify,second,consumer),{ok:true,state:'reconcile'}));
  assert.equal(calls,beforeReplayCalls);
  check(()=>assert.deepEqual(finishDelivery(reader,verify,event,consumer,digest),{ok:true,replayed:true}));
  assert.equal(calls,beforeReplayCalls+1);
  check(()=>assert.deepEqual(finishDelivery(reader,verify,event,consumer,'b'.repeat(64)),{ok:false,reason:'receipt_conflict'}));
  assert.equal(calls,beforeReplayCalls+2);
  // Refusals must retain the same no-write and transaction-release guarantees.
  const beforeRefusals=calls;
  for(const candidate of [event,second]){
   check(()=>assert.deepEqual(finishDelivery(reader,verify,candidate,'wrong-worker',digest),{ok:false,reason:'rejected'}));
   check(()=>assert.deepEqual(finishDelivery(reader,verify,{...candidate,tenant:'wrong-tenant'},consumer,digest),{ok:false,reason:'rejected'}));
  }
  assert.equal(calls,beforeRefusals);
  const deny=()=>{calls++;return false};
  for(const candidate of [event,second])check(()=>assert.deepEqual(finishDelivery(reader,deny,candidate,consumer,digest),{ok:false,reason:'unverified'}));
  assert.equal(calls,beforeRefusals+2);
  // Exceptions must propagate unchanged, including non-Error thrown values.
  const beforeThrows=calls;
  for(const candidate of [event,second])for(const failure of [new Error('verifier failure'),undefined,null,false,0,'']){
   let caught=false;
   check(()=>{
    try{
     finishDelivery(reader,evidence=>{
      calls++;
      assert.deepEqual(evidence,{...candidate,consumer,digest});
      assert.equal(Object.isFrozen(evidence),true);
      throw failure;
     },candidate,consumer,digest);
    }catch(error){caught=true;assert.equal(error,failure)}
    assert.equal(caught,true);
   });
  }
  assert.equal(calls,beforeThrows+12);
  // Only primitive true is authoritative; do not assimilate arbitrary thenables.
  let resultReads=0;
  const thenable={get then(){resultReads++;throw Error('unexpected then access')}};
  const nonBoolean=[1,'true',{},new Boolean(true),thenable,Promise.resolve(true)];
  const beforeNonBoolean=calls;
  for(const candidate of [event,second])for(const value of nonBoolean){
   check(()=>assert.deepEqual(finishDelivery(reader,evidence=>{
    calls++;
    assert.deepEqual(evidence,{...candidate,consumer,digest});
    return value;
   },candidate,consumer,digest),{ok:false,reason:'unverified'}));
  }
  assert.equal(calls,beforeNonBoolean+2*nonBoolean.length);
  assert.equal(resultReads,0);
  // Explicit query-only policy is stricter than the read-only open flag.
  reader.exec('PRAGMA query_only=ON');
  const beforeCalls=calls;
  check(()=>assert.throws(()=>finishDelivery(reader,verify,event,consumer,digest),readonly));
  assert.equal(calls,beforeCalls);
  reader.close();reader=undefined;
  assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(finishDelivery(writer,verify,second,consumer,digest),{ok:true,replayed:false});
  const final=state(writer);
  writer.close();writer=undefined;
  reader=new DatabaseSync(path,{readOnly:true});
  assert.deepEqual(state(reader),final);
 }finally{
  try{reader?.close()}finally{try{writer?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});

test('delivery requires synchronous true for completion and replay',async t=>{
 const db=fixture(t),consumer='worker';
 let thenReads=0;
 const thenable={get then(){thenReads++;throw Error('unexpected then access')}};
 const callbacks=[()=>false,()=>1,()=>thenable,()=>Promise.resolve(true),()=>Promise.reject(Error('synthetic verifier rejection'))];
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const callback of callbacks){
   let calls=0;
   assert.deepEqual(finishDelivery(db,()=>{calls++;return callback()},event,consumer,digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  // Allow rejected promises to reach the unhandled-rejection checkpoint.
  // node:test fails the test if a rejection escapes the synchronous verifier.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(thenReads,0);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
});

test('delivery refuses native promises without reading their shadowed then',async t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 let thenReads=0;
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const reject of [false,true]){
   let calls=0;
   assert.deepEqual(finishDelivery(db,()=>{
    calls++;
    const promise=reject?Promise.reject(Error('synthetic verifier rejection')):Promise.resolve(true);
    Object.defineProperty(promise,'then',{get(){thenReads++;throw Error('unexpected then access')}});
    return promise;
   },event,consumer,digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(thenReads,0);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
});

test('delivery refuses cross-realm promises without reading their own then property',async t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 let reads=0;
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const expression of ['Promise.resolve(true)','Promise.reject(new Error("foreign rejection"))']){
   for(const shadow of [false,true]){
    const result=runInNewContext(expression);
    assert.equal(result instanceof Promise,false);
    if(shadow)Object.defineProperty(result,'then',{get(){reads++;throw Error('unexpected own then access')}});
    let calls=0;
    assert.deepEqual(finishDelivery(db,()=>{calls++;return result},event,consumer,digest),{ok:false,reason:'unverified'});
    assert.equal(calls,1);
    assert.deepEqual(snapshot(),before);
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
   }
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,0);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
});

for(const mode of ['delete','wal'])test('read-only delivery keeps its outer transaction on nested refusal ('+mode+')',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-readonly-nested-'));
 const path=join(dir,'fixture.sqlite');
 const first={id:'first',tenant:'t1',kind:'move',revision:1};
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 const consumer='worker',digest='a'.repeat(64),allow=()=>true;
 let writer,reader,nestedCalls=0;
 const state=db=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const nestedError=error=>error.code==='ERR_SQLITE_ERROR'&&/within a transaction/i.test(error.message);
 const readonly=error=>error.code==='ERR_SQLITE_ERROR'&&(error.errcode&255)===8;
 try{
  writer=new DatabaseSync(path);
  assert.equal(writer.prepare('PRAGMA journal_mode='+mode).get().journal_mode,mode);
  writer.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  writer.exec(deliverySql);
  writer.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  for(const candidate of [first,second])assert.deepEqual(reserveDelivery(writer,allow,candidate,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(finishDelivery(writer,allow,first,consumer,digest),{ok:true,replayed:false});
  reader=new DatabaseSync(path,{readOnly:true});
  const before=state(writer);
  for(const [candidate,other] of [[first,second],[second,first]]){
   for(const operation of ['reserve','finish']){
    const nested=()=>operation==='reserve'?reserveDelivery(reader,allow,other,consumer):finishDelivery(reader,()=>{nestedCalls++;return true},other,consumer,digest);
    assert.throws(()=>finishDelivery(reader,nested,candidate,consumer,digest),nestedError);
    assert.equal(reader.isTransaction,false);
    assert.deepEqual(state(reader),before);
    assert.deepEqual(state(writer),before);
    const outer=()=>finishDelivery(reader,()=>{
     assert.equal(reader.isTransaction,true);
     assert.throws(nested,nestedError);
     assert.equal(reader.isTransaction,true);
     assert.deepEqual(state(reader),before);
     return true;
    },candidate,consumer,digest);
    if(candidate===first)assert.deepEqual(outer(),{ok:true,replayed:true});
    else assert.throws(outer,readonly);
    assert.equal(reader.isTransaction,false);
    assert.deepEqual(state(reader),before);
    assert.deepEqual(state(writer),before);
   }
  }
  assert.equal(nestedCalls,0);
  reader.close();reader=undefined;
  assert.deepEqual(finishDelivery(writer,allow,second,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(writer,allow,first,consumer,digest),{ok:true,replayed:true});
 }finally{
  try{reader?.close()}finally{try{writer?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});
