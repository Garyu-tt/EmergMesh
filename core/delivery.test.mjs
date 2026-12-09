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

test('stored receipt identities must match before verification, not after lossy decoding',t=>{
 const db=fixture(t);let calls=0;
 const check=()=>{calls++;return true};
 const snapshot=()=>[db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all(),db.prepare('SELECT hex(consumer),hex(receipt_digest) FROM delivery_receipts').all()];
 for(const [consumer,raw] of [['worker','776f726b65720078'],['\ufffd','ff']]){
  db.exec('DELETE FROM delivery_receipts; UPDATE outbox SET delivered=0');
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  for(const delivered of [0,1]){
   db.prepare('UPDATE outbox SET delivered=? WHERE id=?').run(delivered,event.id);
   db.prepare('UPDATE delivery_receipts SET consumer=CAST(? AS TEXT),receipt_digest=?').run(Buffer.from(raw,'hex'),delivered?digest:null);
   const before=snapshot(),prior=calls;
   assert.deepEqual(finishDelivery(db,check,event,consumer,digest),rejected);
   assert.deepEqual(snapshot(),before);assert.equal(calls,prior);assert.equal(db.isTransaction,false);
  }
  db.prepare('UPDATE delivery_receipts SET consumer=?,receipt_digest=NULL').run(consumer);
  db.exec('UPDATE outbox SET delivered=0');
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:true});
 }
 assert.equal(calls,4);
});
test('stored digest with NUL suffix is not an exact replay',t=>{
 const db=fixture(t);let calls=0;const check=()=>{calls++;return true};
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 db.prepare('UPDATE delivery_receipts SET receipt_digest=CAST(? AS TEXT)').run(Buffer.from(digest+'\0x'));
 const before=db.prepare('SELECT hex(receipt_digest) AS h FROM delivery_receipts').get();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:false,reason:'receipt_conflict'});
 assert.equal(calls,1);assert.deepEqual(db.prepare('SELECT hex(receipt_digest) AS h FROM delivery_receipts').get(),before);
 assert.equal(db.isTransaction,false);
});
