import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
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

test('reservation never invokes the receipt verifier in any durable state',t=>{
 const db=fixture(t);
 let calls=0;
 const forbidden=()=>{calls++;throw Error('verification belongs to completion')};
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const reserve=(consumer,state)=>{
  assert.deepEqual(reserveDelivery(db,forbidden,event,consumer),{ok:true,state});
  assert.equal(calls,0);
  assert.equal(db.isTransaction,false);
 };
 reserve('worker','reserved');
 const pending=snapshot();
 reserve('worker','reconcile');
 reserve('other','reconcile');
 assert.deepEqual(snapshot(),pending);
 assert.deepEqual(finishDelivery(db,()=>true,event,'worker',digest),{ok:true,replayed:false});
 const completed=snapshot();
 reserve('worker','delivered');
 reserve('other','delivered');
 assert.deepEqual(snapshot(),completed);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('reservation and completion refuse absent claims and invalid verifier before side effects',t=>{
 const db=fixture(t);
 let calls=0;
 const forbidden=()=>{calls++;throw Error('unexpected verification')};
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const missing={...event,id:'absent'};
 for(const phase of ['initial','reserved','delivered']){
  const before=snapshot();
  assert.deepEqual(reserveDelivery(db,forbidden,missing,'worker'),rejected);
  assert.deepEqual(finishDelivery(db,forbidden,missing,'worker',digest),rejected);
  assert.deepEqual(finishDelivery(db,forbidden,event,'other',digest),rejected);
  if(phase==='initial')assert.deepEqual(finishDelivery(db,forbidden,event,'worker',digest),rejected);
  for(const invalid of [null,false,{},'verify']){
   assert.deepEqual(reserveDelivery(db,invalid,event,'worker'),rejected);
   assert.deepEqual(finishDelivery(db,invalid,event,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
  assert.equal(calls,0);
  assert.equal(db.isTransaction,false);
  if(phase==='initial')assert.deepEqual(reserveDelivery(db,forbidden,event,'worker'),{ok:true,state:'reserved'});
  if(phase==='reserved')assert.deepEqual(finishDelivery(db,()=>true,event,'worker',digest),{ok:true,replayed:false});
 }
});

// Invalid verifier values must fail before even accessing the database,
// not just leave the database unchanged after a transaction.
test('non-callable delivery verifiers are refused before SQL access',()=>{
 let accesses=0;
 const noSQL=new Proxy({}, {get(){accesses++;throw Error('unexpected SQL access')}});
 const invalid=[undefined,null,false,true,0,1,NaN,'verify',Symbol('verify'),{},[],{call:()=>true}];
 for(const value of invalid){
  assert.deepEqual(reserveDelivery(noSQL,value,event,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,value,event,'worker',digest),rejected);
 }
 assert.equal(accesses,0);
});
