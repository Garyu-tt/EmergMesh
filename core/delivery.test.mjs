import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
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

test('throwing verifier rolls back delivery and permits a verified retry',t=>{
 const db=fixture(t),consumer='worker';
 const failure=new Error('synthetic verifier failure');
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
 const snapshot=()=>({receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all()});
 const before=snapshot();
 let calls=0;
 assert.throws(()=>finishDelivery(db,e=>{
  calls++;
  assert.deepEqual(e,{...event,consumer,digest});
  assert.equal(Object.isFrozen(e),true);
  throw failure;
 },event,consumer,digest),e=>e===failure);
 assert.equal(calls,1);
 assert.deepEqual(snapshot(),before);
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 const completed=snapshot();
 const expected=structuredClone(before);
 expected.receipts.find(row=>row.id===event.id).receipt_digest=digest;
 expected.outbox.find(row=>row.id===event.id).delivered=1;
 assert.deepEqual(structuredClone(completed),expected);
 assert.throws(()=>finishDelivery(db,()=>{throw failure},event,consumer,digest),e=>e===failure);
 assert.deepEqual(snapshot(),completed);
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot(),completed);
});

 // Reconciliation is not a transfer of ownership, including after cold reopen.
for(const journal of ['DELETE','WAL'])test(`delivery ownership survives reconciliation and cold reopen (${journal})`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'delivery-owner-'));
 const path=join(dir,'delivery.db');
 let a,b;
 const event={id:'first',tenant:'t1',kind:'move',revision:1};
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 const digest='a'.repeat(64), otherDigest='b'.repeat(64);
 const noVerify=()=>{throw Error('unexpected verifier')};
 const snapshot=db=>({receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all()});
 try{
  a=new DatabaseSync(path);
  a.exec(`PRAGMA journal_mode=${journal}; CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0);`);
  a.exec(deliverySql);
  a.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  b=new DatabaseSync(path);
  assert.deepEqual(reserveDelivery(a,noVerify,event,'owner'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(b,noVerify,other,'rival'),{ok:true,state:'reserved'});
  const pending=snapshot(a);
  assert.deepEqual(reserveDelivery(b,noVerify,event,'rival'),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(b,noVerify,event,'rival',digest),{ok:false,reason:'rejected'});
  assert.deepEqual(snapshot(b),pending);
  a.close();a=undefined;b.close();b=undefined;
  a=new DatabaseSync(path);b=new DatabaseSync(path);
  assert.deepEqual(snapshot(b),pending);
  assert.deepEqual(reserveDelivery(b,noVerify,event,'rival'),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(b,noVerify,event,'rival',digest),{ok:false,reason:'rejected'});
  assert.deepEqual(snapshot(a),pending);
  assert.deepEqual(finishDelivery(a,e=>{assert.deepEqual(e,{...event,consumer:'owner',digest});return true},event,'owner',digest),{ok:true,replayed:false});
  const completed=snapshot(b);
  const expected=structuredClone(pending);
  expected.receipts[0].receipt_digest=digest;expected.outbox[0].delivered=1;
  assert.deepEqual(structuredClone(completed),expected);
  assert.deepEqual(reserveDelivery(b,noVerify,event,'rival'),{ok:true,state:'delivered'});
  assert.deepEqual(finishDelivery(b,noVerify,event,'rival',digest),{ok:false,reason:'rejected'});
  assert.deepEqual(snapshot(a),completed);
  assert.deepEqual(finishDelivery(a,()=>true,event,'owner',digest),{ok:true,replayed:true});
  assert.deepEqual(snapshot(b),completed);
  assert.deepEqual(finishDelivery(b,()=>true,other,'rival',otherDigest),{ok:true,replayed:false});
  expected.receipts[1].receipt_digest=otherDigest;expected.outbox[1].delivered=1;
  assert.deepEqual(structuredClone(snapshot(a)),expected);
 }finally{try{a?.close()}finally{try{b?.close()}finally{rmSync(dir,{recursive:true,force:true})}}}
});
