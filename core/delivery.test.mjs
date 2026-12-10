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

test('falsy thrown verifier values propagate unchanged in both delivery phases',t=>{
 const db=fixture(t),consumer='worker';
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
 const snapshot=()=>({receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all()});
 const pending=snapshot();
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const failure of [undefined,null,false,0,-0,0n,NaN,'']){
   let caught=false,actual,calls=0;
   try{finishDelivery(db,()=>{
    calls++;
    // Synthetic writes make the test sensitive to commit-instead-of-rollback.
    assert.equal(db.prepare('UPDATE delivery_receipts SET receipt_digest=? WHERE id=?').run(digest,other.id).changes,1);
    assert.equal(db.prepare('UPDATE outbox SET delivered=1 WHERE id=?').run(other.id).changes,1);
    assert.notDeepEqual(snapshot(),before);
    throw failure;
   },event,consumer,digest)}
   catch(e){caught=true;actual=e}
   assert.equal(caught,true,'a thrown value must not become a return value');
   assert.ok(Object.is(actual,failure),'the original thrown value must survive rollback');
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   // A new transaction proves the failed one was closed, even for throw undefined.
   db.exec('BEGIN IMMEDIATE');
   db.exec('ROLLBACK');
  }
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
  const expected=structuredClone(pending);
  expected.receipts.find(row=>row.id===event.id).receipt_digest=digest;
  expected.outbox.find(row=>row.id===event.id).delivered=1;
  assert.deepEqual(structuredClone(snapshot()),expected);
 }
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
   let writes=0;
   const writeThenNest=()=>{
    assert.equal(db.isTransaction,true);
    writes+=db.prepare("UPDATE outbox SET kind='temporary' WHERE id='second'").run().changes;
    writes+=db.prepare("UPDATE delivery_receipts SET consumer='temporary' WHERE id='second'").run().changes;
    assert.notDeepEqual(snapshot(),before);
    return attempt();
   };
   assert.throws(()=>finishDelivery(db,writeThenNest,event,'worker',digest),/within a transaction/);
   assert.equal(writes,2);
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

test('second delivery write failure rolls back the receipt and permits retry',async t=>{
 for(const mode of ['ABORT','IGNORE'])await t.test(mode,t=>{
  const db=fixture(t),consumer='worker';
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  const other={id:'second',tenant:'t2',kind:'move',revision:2};
  assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
  const snapshot=()=>({receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all()});
  const before=snapshot();
  // Fire only after the first UPDATE has actually written the receipt digest.
  const raise=mode==='ABORT'?"RAISE(ABORT,'synthetic outbox write failure')":'RAISE(IGNORE)';
  db.exec(`CREATE TRIGGER synthetic_failure BEFORE UPDATE OF delivered ON outbox
   WHEN OLD.id='first' AND NEW.delivered=1 AND
    (SELECT receipt_digest FROM delivery_receipts WHERE id=OLD.id) IS NOT NULL
   BEGIN SELECT ${raise}; END;`);
  let calls=0;
  const check=()=>{calls++;return true};
  assert.throws(()=>finishDelivery(db,check,event,consumer,digest),mode==='ABORT'?/synthetic outbox write failure/:/outbox_receipt_invariant/);
  assert.equal(calls,1);
  assert.deepEqual(snapshot(),before);
  db.exec('BEGIN IMMEDIATE');db.exec('ROLLBACK');
  db.exec('DROP TRIGGER synthetic_failure');
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:false});
  const expected=structuredClone(before);
  expected.receipts.find(row=>row.id===event.id).receipt_digest=digest;
  expected.outbox.find(row=>row.id===event.id).delivered=1;
  assert.deepEqual(structuredClone(snapshot()),expected);
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:true});
  assert.equal(calls,3);
  assert.deepEqual(structuredClone(snapshot()),expected);
 });
});
