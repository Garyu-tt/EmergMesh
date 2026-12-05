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

test('delivery verifier evidence is immutable and bound to the captured event',t=>{
 const db=fixture(t),consumer='worker';
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,other,consumer),{ok:true,state:'reserved'});
 const otherSnapshot=()=>[db.prepare("SELECT * FROM outbox WHERE id='second'").get(),db.prepare("SELECT * FROM delivery_receipts WHERE id='second'").get()];
 const before=otherSnapshot();
 const expected={...event,consumer,digest};
 for(const replayed of [false,true]){
  const input={...event};let calls=0;
  const result=finishDelivery(db,evidence=>{
   calls++;
   assert.deepEqual(evidence,expected);
   assert.equal(Object.isFrozen(evidence),true);
   for(const key of Object.keys(expected))assert.equal(Reflect.set(evidence,key,'changed'),false);
   Object.assign(input,other);
   assert.deepEqual(evidence,expected);
   return true;
  },input,consumer,digest);
  assert.deepEqual(result,{ok:true,replayed});
  assert.equal(calls,1);
  assert.deepEqual(otherSnapshot(),before);
  assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='first'").get().delivered,1);
  assert.equal(db.prepare("SELECT receipt_digest FROM delivery_receipts WHERE id='first'").get().receipt_digest,digest);
 }
});

// Only primitive true is evidence; do not inspect or assimilate proxy results.
test('delivery rejects opaque nonboolean verifier results without invoking traps',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY,tenant TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL UNIQUE,delivered INTEGER NOT NULL DEFAULT 0)');
 db.exec(deliverySql);
 db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
 const event={id:'first',tenant:'t1',kind:'move',revision:1},consumer='worker',digest='a'.repeat(64);
 const verify=()=>true;
 let traps=0;
 const trap=()=>{traps++;throw Error('verifier result must remain opaque')};
 const handler={get:trap,getPrototypeOf:trap,ownKeys:trap,getOwnPropertyDescriptor:trap};
 const revoked=Proxy.revocable({},handler);revoked.revoke();
 const results=[new Boolean(true),Object.create(null),Symbol('true'),new Proxy({},handler),new Proxy(Promise.resolve(true),handler),revoked.proxy];
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const value of results){
   let calls=0;
   assert.deepEqual(finishDelivery(db,()=>{calls++;return value},event,consumer,digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.equal(traps,0);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(traps,0);
});

test('deferred verifier settlement cannot acknowledge or alter a later valid receipt',async t=>{
 for(const rejectLater of [false,true]){
  const db=fixture(t),consumer='worker';
  const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  for(const replayed of [false,true]){
   let settle;
   const pending=new Promise((resolve,reject)=>{settle=rejectLater?()=>reject(Error('late verifier rejection')):()=>resolve(true)});
   const before=snapshot();
   assert.deepEqual(finishDelivery(db,()=>pending,event,consumer,digest),{ok:false,reason:'unverified'});
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
   assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
   const accepted=snapshot();
   settle();
   await new Promise(resolve=>setImmediate(resolve));
   assert.deepEqual(snapshot(),accepted);
   assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
  }
 }
});

test('delivery binds replay to the original digest and refuses mismatched claims before verification',t=>{
 const db=fixture(t),consumer='worker',otherDigest='b'.repeat(64);
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const [candidate,owner] of [[event,'other'],[{...event,tenant:'t2'},consumer],[{...event,kind:'other'},consumer],[{...event,revision:2},consumer],[{id:'second',tenant:'t2',kind:'move',revision:2},consumer]]){
   let calls=0;
   assert.deepEqual(finishDelivery(db,()=>{calls++;return true},candidate,owner,digest),rejected);
   assert.equal(calls,0);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  if(replayed){
   let calls=0;
   assert.deepEqual(finishDelivery(db,e=>{calls++;assert.deepEqual(e,{...event,consumer,digest:otherDigest});return true},event,consumer,otherDigest),{ok:false,reason:'receipt_conflict'});
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
 assert.equal(db.prepare('SELECT receipt_digest FROM delivery_receipts WHERE id=?').get(event.id).receipt_digest,digest);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});
