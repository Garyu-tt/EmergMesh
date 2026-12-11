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

test('delivery verifies only exact events and their durable claimant',t=>{
 const db=fixture(t),consumer='worker';
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 const wrongEvents=[{...event,id:'second'},{...event,tenant:'t2'},{...event,kind:'other'},{...event,revision:2}];
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 const calls=[];
 const verifier=e=>{calls.push(e);return true};
 const assertClosed=()=>db.exec('BEGIN IMMEDIATE; ROLLBACK');
 const unchanged=(op,expected)=>{
  const before=snapshot(),count=calls.length;
  assert.deepEqual(op(),expected);
  assert.equal(calls.length,count);
  assert.deepEqual(snapshot(),before);
  assertClosed();
 };
 const refuse=(input,claimant)=>unchanged(()=>finishDelivery(db,verifier,input,claimant,digest),rejected);
 refuse(event,consumer); // no reservation
 assert.deepEqual(reserveDelivery(db,verifier,event,consumer),{ok:true,state:'reserved'});
 assertClosed();
 assert.deepEqual(reserveDelivery(db,verifier,second,'other-worker'),{ok:true,state:'reserved'});
 assertClosed();
 assert.deepEqual(snapshot().receipts.map(row=>({...row})),[
  {id:event.id,consumer,receipt_digest:null},
  {id:second.id,consumer:'other-worker',receipt_digest:null}
 ]);
 assert.deepEqual(calls,[]);
 const secondRows=()=>Object.fromEntries(Object.entries(snapshot()).map(([table,rows])=>[table,rows.filter(row=>row.id===second.id)]));
 const secondBefore=secondRows();
 assert.equal(secondBefore.receipts[0].consumer,'other-worker');
 for(const replayed of [false,true]){
  for(const wrong of wrongEvents){
   unchanged(()=>reserveDelivery(db,verifier,wrong,consumer),rejected);
   refuse(wrong,consumer);
  }
  unchanged(()=>reserveDelivery(db,verifier,event,'other-worker'),{ok:true,state:replayed?'delivered':'reconcile'});
  refuse(event,'other-worker');
  refuse(second,consumer);
  const count=calls.length,before=snapshot();
  assert.deepEqual(finishDelivery(db,verifier,event,consumer,digest),{ok:true,replayed});
  assertClosed();
  if(!replayed){
   before.outbox.find(row=>row.id===event.id).delivered=1;
   before.receipts.find(row=>row.id===event.id).receipt_digest=digest;
  }
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(calls.slice(count),[{...event,consumer,digest}]);
  assert.deepEqual(secondRows(),secondBefore);
  assert.equal(secondBefore.outbox[0].delivered,0);
  assert.equal(secondBefore.receipts[0].receipt_digest,null);
 }
});

test('outbox write failure rolls back an already updated receipt',t=>{
 const db=fixture(t),consumer='worker';
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
 const snapshot=()=>structuredClone({receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all()});
 const before=snapshot();
 db.exec(`CREATE TRIGGER refuse_outbox_update BEFORE UPDATE OF delivered ON outbox
  WHEN NEW.id='first' AND NEW.delivered=1
   AND (SELECT receipt_digest FROM delivery_receipts WHERE id=NEW.id) IS NOT NULL
  BEGIN SELECT RAISE(ABORT,'synthetic outbox write failure'); END`);
 let calls=0;
 assert.throws(()=>finishDelivery(db,e=>{calls++;assert.equal(e.digest,digest);return true},event,consumer,digest),/synthetic outbox write failure/);
 assert.equal(calls,1);
 assert.deepEqual(snapshot(),before);
 db.exec('DROP TRIGGER refuse_outbox_update');
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 const expected=structuredClone(before);
 expected.receipts.find(row=>row.id===event.id).receipt_digest=digest;
 expected.outbox.find(row=>row.id===event.id).delivered=1;
 assert.deepEqual(snapshot(),expected);
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot(),expected);
});

// The first completion write can roll back the whole transaction too.
test('automatic receipt rollback preserves an existing second-tenant claim',t=>{
 const db=fixture(t),consumer='worker';
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 const snapshot=()=>({receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all()});
 const before=snapshot();
 db.exec(`CREATE TEMP TRIGGER refuse_receipt BEFORE UPDATE OF receipt_digest ON delivery_receipts WHEN OLD.id='first' BEGIN
  UPDATE delivery_receipts SET consumer='unexpected' WHERE id='second';
  SELECT RAISE(ROLLBACK,'receipt refused'); END`);
 let calls=0;
 const check=()=>{calls++;return true};
 assert.throws(()=>finishDelivery(db,check,event,consumer,digest),/receipt refused/);
 assert.equal(calls,1);
 assert.deepEqual(snapshot(),before);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
 db.exec('DROP TRIGGER refuse_receipt');
 assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:false});
 const complete=snapshot();
 assert.deepEqual(complete.receipts[1],before.receipts[1]);
 assert.deepEqual(complete.outbox[1],before.outbox[1]);
 assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:true});
 assert.equal(calls,3);
 assert.deepEqual(snapshot(),complete);
 assert.deepEqual(finishDelivery(db,verify,second,'other','b'.repeat(64)),{ok:true,replayed:false});
});
