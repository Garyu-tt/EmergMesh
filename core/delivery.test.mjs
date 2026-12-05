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

test('nested delivery attempts cannot end the outer verification transaction',t=>{
 const db=fixture(t),second={id:'second',tenant:'t2',kind:'move',revision:2};
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 let nestedCalls=0;
 const nestedVerify=()=>{nestedCalls++;return true};
 const attempts=[()=>reserveDelivery(db,nestedVerify,second,'other'),()=>finishDelivery(db,nestedVerify,second,'other',digest)];
 for(const completed of [false,true]){
  const before=snapshot();
  for(const attempt of attempts){
   assert.throws(()=>finishDelivery(db,attempt,event,'worker',digest),/within a transaction/);
   assert.deepEqual(snapshot(),before);
   assert.equal(db.isTransaction,false);
  }
  let calls=0;
  const check=()=>{
   calls++;
   for(const attempt of attempts){
    assert.throws(attempt,/within a transaction/);
    assert.equal(db.isTransaction,true);
    assert.deepEqual(snapshot(),before);
   }
   return true;
  };
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:completed});
  assert.equal(calls,1);
  assert.equal(nestedCalls,0);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(snapshot().map(rows=>rows.filter(row=>row.id==='second')),before.map(rows=>rows.filter(row=>row.id==='second')));
 }
 assert.deepEqual(finishDelivery(db,verify,second,'other',digest),{ok:true,replayed:false});
});

test('direct delivery refusal preserves externally owned transactions',t=>{
 const db=fixture(t),second={id:'second',tenant:'t2',kind:'move',revision:2};
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 let calls=0;
 const check=()=>{calls++;return true};
 for(const end of ['ROLLBACK','COMMIT']){
  const before=snapshot();
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO delivery_receipts(id,consumer) VALUES (?,?)').run(second.id,'external');
  const pending=snapshot();
  assert.notDeepEqual(pending,before);
  try{
   const cases=[
    [()=>reserveDelivery(db,check,second,'other'),true],
    [()=>finishDelivery(db,check,event,'worker',digest),true],
    [()=>reserveDelivery(db,check,{...second,revision:0},'other'),false],
    [()=>finishDelivery(db,check,event,'worker','bad'),false],
   ];
   for(const [attempt,valid] of cases){
    if(valid)assert.throws(attempt,/within a transaction/);
    else assert.deepEqual(attempt(),rejected);
    assert.equal(db.isTransaction,true);
    assert.deepEqual(snapshot(),pending);
    assert.equal(calls,0);
   }
   db.exec(end);
  }finally{if(db.isTransaction)db.exec('ROLLBACK')}
  assert.equal(db.isTransaction,false);
  assert.deepEqual(snapshot(),end==='COMMIT'?pending:before);
 }
 assert.deepEqual(reserveDelivery(db,verify,second,'external'),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,2);
});
