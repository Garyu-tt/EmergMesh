import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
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

test('foreign-realm event records obey the explicit prototype boundary in every phase',t=>{
 const db=fixture(t);
 const foreign=runInNewContext('({id:"first",tenant:"t1",kind:"move",revision:1})');
 const neutral=runInNewContext('Object.freeze(Object.assign(Object.create(null),{id:"first",tenant:"t1",kind:"move",revision:1}))');
 assert.notEqual(Object.getPrototypeOf(foreign),Object.prototype);
 assert.equal(Object.getPrototypeOf(neutral),null);
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const noVerify=()=>{throw Error('unexpected verifier')};
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const refuse=()=>{
  const before=snapshot();
  for(const target of [noSQL,db]){
   assert.deepEqual(reserveDelivery(target,noVerify,foreign,'worker'),rejected);
   assert.deepEqual(finishDelivery(target,noVerify,foreign,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
 };
 assert.deepEqual(reserveDelivery(db,verify,{id:'second',tenant:'t2',kind:'move',revision:2},'other'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(reserveDelivery(db,verify,neutral,'worker'),{ok:true,state:'reserved'});
 refuse();
 const check=e=>{assert.deepEqual(e,{...event,consumer:'worker',digest});return true};
 assert.deepEqual(finishDelivery(db,check,neutral,'worker',digest),{ok:true,replayed:false});
 refuse();
 const completed=snapshot();
 assert.deepEqual(finishDelivery(db,check,neutral,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot(),completed);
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

test('pending verifier promises cannot complete or replay delivery after settling',async t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const reject of [false,true]){
   let settle,calls=0;
   const pending=new Promise((resolve,refuse)=>{settle=reject?()=>refuse(Error('late verifier rejection')):()=>resolve(true)});
   assert.deepEqual(finishDelivery(db,()=>{calls++;return pending},event,consumer,digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
   settle();
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual(snapshot(),before);
   assert.equal(calls,1);
  }
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
});
