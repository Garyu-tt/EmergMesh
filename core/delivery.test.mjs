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

test('ignored claim insert cannot report reserved or authorize delivery',t=>{
 const db=fixture(t);
 db.exec('CREATE TRIGGER ignore_claim BEFORE INSERT ON delivery_receipts BEGIN SELECT RAISE(IGNORE); END');
 assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/);
 assert.equal(db.isTransaction,false);
 assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
 assert.equal(db.prepare('SELECT sum(delivered) AS n FROM outbox').get().n,0);
 assert.deepEqual(finishDelivery(db,()=>{throw Error('unexpected verifier')},event,'worker',digest),rejected);
 db.exec('DROP TRIGGER ignore_claim');
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,event,'other'),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});

test('receipt identity preserves the exact safe revision boundary',t=>{
 const db=fixture(t);
 const limit=Number.MAX_SAFE_INTEGER;
 const a={...event,revision:limit-1},b={id:'second',tenant:'t2',kind:'move',revision:limit};
 db.prepare('UPDATE outbox SET revision=? WHERE id=?').run(a.revision,a.id);
 db.prepare('UPDATE outbox SET revision=? WHERE id=?').run(b.revision,b.id);
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const seen=[];
 const verifier=e=>{seen.push(e);return true};
 assert.deepEqual(reserveDelivery(db,verifier,a,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verifier,b,'worker'),{ok:true,state:'reserved'});
 const before=snapshot();
 for(const [record,revision] of [[a,limit],[b,limit-1],[a,limit+1],[b,limit+1],[a,BigInt(limit-1)],[b,String(limit)]]){
  const changed={...record,revision};
  assert.deepEqual(reserveDelivery(db,verifier,changed,'worker'),rejected);
  assert.deepEqual(finishDelivery(db,verifier,changed,'worker',digest),rejected);
 }
 assert.deepEqual(snapshot(),before);
 assert.deepEqual(seen,[]);
 assert.equal(db.isTransaction,false);
 assert.deepEqual(finishDelivery(db,verifier,b,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verifier,a,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verifier,b,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(seen.map(({id,revision})=>[id,revision]),[[b.id,limit],[a.id,limit-1],[b.id,limit]]);
 assert.deepEqual(db.prepare('SELECT delivered FROM outbox ORDER BY id').all().map(r=>r.delivered),[1,1]);
});

test('malformed consumer identities cannot touch a pending or completed receipt',t=>{
 const db=fixture(t);
 let reads=0,calls=0;
 const noSQL=new Proxy({}, {get(){reads++;throw Error('unexpected SQL access')}});
 const check=()=>{calls++;return true};
 const boxed={toString(){reads++;return 'worker'}};
 const invalid=[null,undefined,0,boxed,new String('worker'),'','worker\0suffix','worker\ud800','worker\udc00','x'.repeat(129),'😀'.repeat(65)];
 for(const consumer of invalid){
  assert.deepEqual(reserveDelivery(noSQL,check,event,consumer),rejected);
  assert.deepEqual(finishDelivery(noSQL,check,event,consumer,digest),rejected);
 }
 assert.deepEqual([reads,calls],[0,0]);
 const owner='😀'.repeat(64);
 assert.deepEqual(reserveDelivery(db,check,event,owner),{ok:true,state:'reserved'});
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 for(const completed of [false,true]){
  const before=snapshot(),priorCalls=calls;
  for(const consumer of invalid){
   assert.deepEqual(reserveDelivery(db,check,event,consumer),rejected);
   assert.deepEqual(finishDelivery(db,check,event,consumer,digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
  assert.equal(calls,priorCalls);
  assert.equal(reads,0);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(finishDelivery(db,check,event,owner,digest),{ok:true,replayed:completed});
 }
 assert.equal(db.prepare('SELECT consumer FROM delivery_receipts').get().consumer,owner);
});

test('receipt verifier accepts only literal true without assimilating thenables',t=>{
 const db=fixture(t);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 let reads=0;
 const thenable={get then(){reads++;throw Error('unexpected thenable assimilation')}};
 const proxy=new Proxy({}, {get(){reads++;throw Error('unexpected proxy access')}});
 const invalid=[false,undefined,null,1,'true',new Boolean(true),thenable,proxy];
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 for(const completed of [false,true]){
  const before=snapshot();
  for(const value of invalid){
   let calls=0;
   assert.deepEqual(finishDelivery(db,e=>{calls++;assert.ok(Object.isFrozen(e));return value},event,'worker',digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.equal(reads,0);
   assert.equal(db.isTransaction,false);
   assert.deepEqual(snapshot(),before);
  }
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed});
 }
});

test('receipt verifier cannot nest delivery or roll back its enclosing transaction',t=>{
 const db=fixture(t);
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 for(const completed of [false,true]){
  const before=snapshot(),fault=Error('verifier fault');
  assert.throws(()=>finishDelivery(db,()=>{
   assert.equal(db.isTransaction,true);
   assert.throws(()=>reserveDelivery(db,verify,second,'other'),/delivery_transaction_active/);
   assert.equal(db.isTransaction,true);
   assert.deepEqual(snapshot(),before);
   throw fault;
  },event,'worker',digest),error=>error===fault);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(finishDelivery(db,()=>{
   assert.throws(()=>finishDelivery(db,verify,event,'worker',digest),/delivery_transaction_active/);
   assert.equal(db.isTransaction,true);
   return true;
  },event,'worker',digest),{ok:true,replayed:completed});
  assert.equal(db.isTransaction,false);
 }
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,second,'other',digest),{ok:true,replayed:false});
 assert.equal(db.prepare('SELECT sum(delivered) AS n FROM outbox').get().n,2);
});
