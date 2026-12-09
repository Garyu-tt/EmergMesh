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

test('reservation refuses a silently suppressed receipt insert and permits retry',t=>{
 const db=fixture(t),second={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 const before=snapshot();
 db.exec("CREATE TRIGGER ignore_reservation BEFORE INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN UPDATE outbox SET delivered=1 WHERE id='first'; SELECT RAISE(IGNORE); END");
 assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/);
 assert.deepEqual(snapshot(),before);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
 db.exec('DROP TRIGGER ignore_reservation');
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot().outbox,before.outbox.map(row=>row.id==='first'?Object.assign(Object.create(null),row,{delivered:1}):row));
 assert.deepEqual(snapshot().receipts,[Object.assign(Object.create(null),{id:'first',consumer:'worker',receipt_digest:digest}),...before.receipts]);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
});

// RAISE(IGNORE) suppresses a write without throwing: changes must be checked.
for(const [table,column] of [['delivery_receipts','receipt_digest'],['outbox','delivered']]){
 test(`delivery rolls back when ${table} silently updates zero rows`,t=>{
  const db=fixture(t),consumer='worker';
  const second={id:'second',tenant:'t2',kind:'move',revision:2};
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
  const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
  const pending=snapshot();
  db.exec(`CREATE TRIGGER ignore_delivery BEFORE UPDATE OF ${column} ON ${table} WHEN OLD.id='first' BEGIN SELECT RAISE(IGNORE); END`);
  let calls=0;
  const check=e=>{calls++;assert.deepEqual(e,{...event,consumer,digest});return true};
  assert.throws(()=>finishDelivery(db,check,event,consumer,digest),/outbox_receipt_invariant/);
  assert.equal(calls,1);
  assert.deepEqual(snapshot(),pending);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  db.exec('DROP TRIGGER ignore_delivery');
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:false});
  const completed=snapshot();
  assert.deepEqual(completed.outbox,pending.outbox.map(row=>row.id==='first'?Object.assign(Object.create(null),row,{delivered:1}):row));
  assert.deepEqual(completed.receipts,pending.receipts.map(row=>row.id==='first'?Object.assign(Object.create(null),row,{receipt_digest:digest}):row));
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:true});
  assert.equal(calls,3);
  assert.deepEqual(snapshot(),completed);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 });
}

test('receipt replay verifies attempted digest before revealing match or conflict',t=>{
 const db=fixture(t),consumer='worker',other='b'.repeat(64);
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 const before=snapshot();
 for(const attempted of [digest,other])for(const verified of [false,true]){
  let calls=0;
  const result=finishDelivery(db,e=>{
   calls++;
   assert.deepEqual(e,{...event,consumer,digest:attempted});
   assert.equal(Object.isFrozen(e),true);
   return verified;
  },event,consumer,attempted);
  assert.deepEqual(result,!verified?{ok:false,reason:'unverified'}:attempted===digest?{ok:true,replayed:true}:{ok:false,reason:'receipt_conflict'});
  assert.equal(calls,1);
  assert.deepEqual(snapshot(),before);
  assert.equal(db.isTransaction,false);
 }
});

// Intrinsic Promise.prototype.then can still consult the constructor/species.
// Fail closed and preserve the pending or completed receipt even if that throws.
for(const completed of [false,true]){
 test(`promise constructor failure preserves ${completed?'completed':'pending'} delivery`,t=>{
  const db=fixture(t);
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();
  for(const kind of ['constructor','species']){
   const fault=Error(kind);
   const promise=Promise.resolve(true);
   if(kind==='constructor')Object.defineProperty(promise,'constructor',{get(){throw fault}});
   else Object.defineProperty(promise,'constructor',{value:{get [Symbol.species](){throw fault}}});
   // Fulfilled promises isolate the synchronous failure from unhandled rejection policy.
   assert.throws(()=>finishDelivery(db,()=>{db.exec("UPDATE outbox SET delivered=1 WHERE id='second'");return promise},event,'worker',digest),e=>e===fault);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed});
  assert.deepEqual(db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all().map(r=>[r.id,r.delivered]),[['first',1],['second',0]]);
  assert.deepEqual(db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts').get(),Object.assign(Object.create(null),{consumer:'worker',receipt_digest:digest}));
 });
}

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
