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

test('receipt verifier receives immutable evidence bound to the reserved event',t=>{
 const db=fixture(t);
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 const caller={...event};
 const otherDigest='b'.repeat(64);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,other,'worker'),{ok:true,state:'reserved'});
 const rows=()=>db.prepare('SELECT o.id,o.delivered,r.receipt_digest FROM outbox o JOIN delivery_receipts r ON r.id=o.id ORDER BY o.id').all().map(x=>({...x}));
 const pending=[{id:'first',delivered:0,receipt_digest:null},{id:'second',delivered:0,receipt_digest:null}];
 assert.throws(()=>finishDelivery(db,e=>{e.digest=otherDigest;return true},caller,'worker',digest),TypeError);
 assert.deepEqual(rows(),pending);
 assert.deepEqual(finishDelivery(db,e=>{
  assert.equal(Object.isFrozen(e),true);
  assert.deepEqual(e,{...event,consumer:'worker',digest});
  assert.equal(Reflect.set(e,'id',other.id),false);
  assert.equal(Reflect.set(e,'digest',otherDigest),false);
  Object.assign(caller,other);
  return true;
 },caller,'worker',digest),{ok:true,replayed:false});
 const completed=[{...pending[0],delivered:1,receipt_digest:digest},pending[1]];
 assert.deepEqual(rows(),completed);
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',otherDigest),{ok:false,reason:'receipt_conflict'});
 assert.deepEqual(rows(),completed);
});

test('delivery revision is an exact positive safe integer before SQL',t=>{
 const db=fixture(t);
 const boundary={...event,id:'boundary',revision:Number.MAX_SAFE_INTEGER};
 db.prepare('INSERT INTO outbox (id,tenant,kind,revision) VALUES (?,?,?,?)').run(boundary.id,boundary.tenant,boundary.kind,boundary.revision);
 const rows=()=>db.prepare('SELECT o.*,r.consumer,r.receipt_digest FROM outbox o LEFT JOIN delivery_receipts r ON r.id=o.id ORDER BY o.id').all().map(x=>({...x}));
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const never=()=>{throw Error('unexpected verifier')};
 const invalid=[0,-1,0.5,NaN,Infinity,-Infinity,Number.MAX_SAFE_INTEGER+1,'1',1n,true,null,undefined,{valueOf(){throw Error('unexpected coercion')}}];
 const initial=rows();
 for(const revision of invalid){
  const bad={...event,revision};
  assert.deepEqual(reserveDelivery(noSQL,never,bad,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,never,bad,'worker',digest),rejected);
  assert.deepEqual(reserveDelivery(db,never,bad,'worker'),rejected);
 }
 assert.deepEqual(rows(),initial);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,boundary,'worker'),{ok:true,state:'reserved'});
 const pending=rows();
 for(const revision of invalid)assert.deepEqual(finishDelivery(db,never,{...event,revision},'worker',digest),rejected);
 assert.deepEqual(finishDelivery(db,never,{...boundary,revision:boundary.revision-1},'worker',digest),rejected);
 assert.deepEqual(rows(),pending);
 const seen=[];
 const check=e=>{seen.push(e);return true};
 assert.deepEqual(finishDelivery(db,check,boundary,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,check,boundary,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(seen,Array(2).fill({...boundary,consumer:'worker',digest}));
 assert.deepEqual(rows(),pending.map(r=>r.id===boundary.id?{...r,delivered:1,receipt_digest:digest}:r));
});
