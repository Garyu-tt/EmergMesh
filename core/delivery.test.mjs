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

// Receipt verification is a strict synchronous boolean contract, including replay.
for(const completed of [false,true])test('verifier refuses non-boolean evidence on '+(completed?'completed':'reserved')+' receipt',t=>{
 const db=fixture(t);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 if(completed)assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const before=snapshot();let reads=0,calls=0;
 const trap=()=>{reads++;throw Error('unexpected result inspection')};
 const thenable={get then(){return trap()}};
 const proxy=new Proxy({},{get:trap,getPrototypeOf:trap,ownKeys:trap});
 const revoked=Proxy.revocable({},{});revoked.revoke();
 const results=[false,undefined,null,0,1,'true',new Boolean(true),{ok:true},thenable,proxy,revoked.proxy];
 for(const value of results){
  const check=e=>{
   calls++;assert.deepEqual(e,{...event,consumer:'worker',digest});
   assert.equal(Object.isFrozen(e),true);
   return value;
  };
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:false,reason:'unverified'});
  assert.deepEqual(snapshot(),before);
 }
 assert.equal(reads,0);assert.equal(calls,results.length);
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
});

test('delivery rejects mismatched reservation evidence before calling verifier',t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 let calls=0;
 const check=()=>{calls++;return true};
 const refuse=(record,claimant)=>{
  const before=snapshot(),priorCalls=calls;
  assert.deepEqual(finishDelivery(db,check,record,claimant,digest),rejected);
  assert.equal(calls,priorCalls);
  assert.deepEqual(snapshot(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 };
 refuse(event,consumer); // no reservation yet
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 for(const replayed of [false,true]){
  refuse(event,'other-worker');
  refuse({...event,tenant:'t2'},consumer);
  refuse({...event,kind:'other-kind'},consumer);
  refuse({...event,revision:2},consumer);
  refuse({id:'second',tenant:'t2',kind:'move',revision:2},consumer);
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed});
 }
 assert.equal(calls,2);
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
   assert.throws(()=>finishDelivery(db,()=>promise,event,'worker',digest),e=>e===fault);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed});
  assert.deepEqual(db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all().map(r=>[r.id,r.delivered]),[['first',1],['second',0]]);
  assert.deepEqual(db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts').get(),Object.assign(Object.create(null),{consumer:'worker',receipt_digest:digest}));
 });
}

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

test('reservation verifies the actual pending claim and event after INSERT',async t=>{
 for(const [name,mutation] of [
  ['deleted',"DELETE FROM delivery_receipts WHERE id=NEW.id"],
  ['reassigned',"UPDATE delivery_receipts SET consumer='intruder' WHERE id=NEW.id"],
  ['completed',`UPDATE delivery_receipts SET receipt_digest='${digest}' WHERE id=NEW.id`],
  ['delivered',"UPDATE outbox SET delivered=1 WHERE id=NEW.id"],
  ['changed identity',"UPDATE outbox SET tenant='wrong' WHERE id=NEW.id"]
 ])await t.test(name,sub=>{
  const db=fixture(sub),second={id:'second',tenant:'t2',kind:'move',revision:2};
  assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
  const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
  const before=snapshot();
  db.exec(`CREATE TRIGGER corrupt_reservation AFTER INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN ${mutation}; END`);
  assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/);
  assert.deepEqual(snapshot(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  db.exec('DROP TRIGGER corrupt_reservation');
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
  assert.deepEqual(snapshot().outbox,before.outbox.map(row=>row.id==='first'?Object.assign(Object.create(null),row,{delivered:1}):row));
  assert.deepEqual(snapshot().receipts,[Object.assign(Object.create(null),{id:'first',consumer:'worker',receipt_digest:digest}),...before.receipts]);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 });
});

test('completion refuses inconsistent persisted receipt or event after either UPDATE',t=>{
 const db=fixture(t);
 const tables=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 const before=tables();
 const faults=[
  ['delivery_receipts',"UPDATE delivery_receipts SET receipt_digest='"+'b'.repeat(64)+"' WHERE id=NEW.id"],
  ['delivery_receipts',"UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id"],
  ['delivery_receipts',"UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id=NEW.id"],
  ['delivery_receipts',"DELETE FROM delivery_receipts WHERE id=NEW.id"],
  ['outbox',"UPDATE outbox SET delivered=0 WHERE id=NEW.id"],
  ['outbox',"UPDATE outbox SET tenant='other' WHERE id=NEW.id"],
  ['outbox',"UPDATE delivery_receipts SET receipt_digest=NULL WHERE id=NEW.id"],
 ];
 for(const [table,statement] of faults){
  db.exec('CREATE TRIGGER inconsistent AFTER UPDATE ON '+table+" WHEN NEW.id='first' BEGIN "+statement+'; END');
  assert.throws(()=>finishDelivery(db,verify,event,'worker',digest),/outbox_receipt_invariant/,statement);
  assert.deepEqual(tables(),before,statement);
  db.exec('DROP TRIGGER inconsistent');
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('reservation rejects a NUL-suffixed persisted consumer',t=>{
 const db=fixture(t),second={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT hex(id),hex(consumer),hex(receipt_digest) FROM delivery_receipts ORDER BY id').all()];
 const before=snapshot();
 db.exec("CREATE TRIGGER corrupt_claim AFTER INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id=NEW.id; END");
 assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/);
 assert.deepEqual(snapshot(),before);
 db.exec('DROP TRIGGER corrupt_claim; BEGIN IMMEDIATE; ROLLBACK');
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot()[1].filter(r=>r['hex(id)']==='7365636F6E64'),before[1]);
});

test('completion refuses NUL-suffixed persisted consumer and digest identities',t=>{
 const db=fixture(t);
 const snapshot=()=>db.prepare("SELECT hex(consumer) AS consumer,hex(receipt_digest) AS digest FROM delivery_receipts WHERE id='first'").get();
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 db.exec("UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id='first'");
 let before=snapshot(),calls=0;
 const check=()=>{calls++;return true};
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected);
 assert.equal(calls,0);
 assert.deepEqual(snapshot(),before);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='first'").get().delivered,0);
 db.exec("UPDATE delivery_receipts SET consumer='worker' WHERE id='first'");
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
 db.exec("UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id='first'");
 before=snapshot();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected);
 assert.equal(calls,1);
 assert.deepEqual(snapshot(),before);
 db.exec("UPDATE delivery_receipts SET consumer='worker',receipt_digest=receipt_digest||char(0)||'suffix' WHERE id='first'");
 before=snapshot();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:false,reason:'receipt_conflict'});
 assert.deepEqual(snapshot(),before);
 db.prepare("UPDATE delivery_receipts SET receipt_digest=? WHERE id='first'").run(digest);
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,3);
});

test('reservation and completion refuse lossy persisted outbox identities at every phase',t=>{
 const db=fixture(t);
 const rows=()=>[
  db.prepare('SELECT hex(id),typeof(id),hex(tenant),typeof(tenant),hex(kind),typeof(kind),revision,delivered FROM outbox ORDER BY revision').all(),
  db.prepare('SELECT hex(id),hex(consumer),hex(receipt_digest),typeof(receipt_digest) FROM delivery_receipts ORDER BY id').all()
 ];
 let calls=0;
 const check=()=>{calls++;return true};
 for(const phase of ['fresh','reserved','delivered']){
  const valid=rows(),priorCalls=calls;
  // Do not modify a referenced primary key after reservation.
  for(const field of phase==='fresh'?['id','tenant','kind']:['tenant','kind']){
   for(const expr of [`${field}||char(0)||'suffix'`,`CAST(${field} AS BLOB)`]){
    db.exec(`UPDATE outbox SET ${field}=${expr} WHERE revision=1`);
    const before=rows();
    assert.deepEqual(reserveDelivery(db,check,event,'worker'),rejected,phase+': '+expr);
    assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected,phase+': '+expr);
    assert.equal(calls,priorCalls);
    assert.deepEqual(rows(),before);
    db.prepare(`UPDATE outbox SET ${field}=? WHERE revision=1`).run(event[field]);
    assert.deepEqual(rows(),valid);
   }
  }
  if(phase==='fresh')assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'reserved'});
  else if(phase==='reserved')assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
  else {
   assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'delivered'});
   assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
  }
 }
 assert.equal(calls,2);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('completion refuses byte-equivalent BLOB receipt identities and recovers after repair',t=>{
 const db=fixture(t),second={id:'second',tenant:'t2',kind:'move',revision:2};
 const snapshot=()=>[
  db.prepare('SELECT * FROM outbox ORDER BY id').all(),
  db.prepare('SELECT id,hex(consumer),typeof(consumer),hex(receipt_digest),typeof(receipt_digest) FROM delivery_receipts ORDER BY id').all()
 ];
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 let calls=0;
 const check=()=>{calls++;return true};
 for(const phase of ['reserved','delivered']){
  const valid=snapshot(),priorCalls=calls;
  db.exec("UPDATE delivery_receipts SET consumer=CAST(consumer AS BLOB) WHERE id='first'");
  const corrupt=snapshot();
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected,phase);
  assert.equal(calls,priorCalls);
  assert.deepEqual(snapshot(),corrupt);
  db.exec("UPDATE delivery_receipts SET consumer='worker' WHERE id='first'");
  assert.deepEqual(snapshot(),valid);
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:phase==='delivered'});
 }
 const valid=snapshot();
 db.exec("UPDATE delivery_receipts SET receipt_digest=CAST(receipt_digest AS BLOB) WHERE id='first'");
 const corrupt=snapshot();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:false,reason:'receipt_conflict'});
 assert.deepEqual(snapshot(),corrupt);
 db.prepare("UPDATE delivery_receipts SET receipt_digest=? WHERE id='first'").run(digest);
 assert.deepEqual(snapshot(),valid);
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,4);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

for(const [flag,receipt] of [[1,'pending'],[0,'complete'],[2,'missing'],[-1,'pending']]){
 test(`reservation refuses contradictory persisted state ${flag}/${receipt}`,t=>{
  const db=fixture(t);
  db.prepare('UPDATE outbox SET delivered=? WHERE id=?').run(flag,event.id);
  if(receipt!=='missing')db.prepare('INSERT INTO delivery_receipts VALUES (?,?,?)').run(event.id,'worker',receipt==='complete'?digest:null);
  const rows=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
  const before=rows();
  assert.throws(()=>reserveDelivery(db,()=>{throw Error('unexpected verifier')},event,'worker'),/outbox_receipt_invariant/);
  assert.deepEqual(rows(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  db.exec("DELETE FROM delivery_receipts WHERE id='first'; UPDATE outbox SET delivered=0 WHERE id='first'");
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,event,'other'),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  assert.deepEqual(reserveDelivery(db,verify,event,'other'),{ok:true,state:'delivered'});
  assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
 });
}

test('historical delivered row without receipt stays closed without fabricated evidence',t=>{
 const db=fixture(t);
 db.prepare('UPDATE outbox SET delivered=1 WHERE id=?').run(event.id);
 const rows=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const before=rows();
 const noVerify=()=>{throw Error('unexpected verifier')};
 for(const consumer of ['worker','other']){
  assert.deepEqual(reserveDelivery(db,noVerify,event,consumer),{ok:true,state:'delivered'});
  assert.equal(finishDelivery(db,noVerify,event,consumer,digest).ok,false);
 }
 assert.deepEqual(rows(),before);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
});


for(const [flag,receipt] of [[1,null],[0,digest],[2,null],[-1,digest]]){
 test(`completion refuses inconsistent persisted state before verifier ${flag}/${receipt===null?'pending':'complete'}`,t=>{
  const db=fixture(t);
  const other={id:'second',tenant:'t2',kind:'move',revision:2};
  assert.deepEqual(reserveDelivery(db,verify,other,'other'),{ok:true,state:'reserved'});
  db.prepare('UPDATE outbox SET delivered=? WHERE id=?').run(flag,event.id);
  db.prepare('INSERT INTO delivery_receipts VALUES (?,?,?)').run(event.id,'worker',receipt);
  const rows=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
  const before=rows();
  let calls=0;
  const check=()=>{calls++;return true};
  assert.throws(()=>finishDelivery(db,check,event,'worker',digest),/outbox_receipt_invariant/);
  assert.equal(calls,0);
  assert.deepEqual(rows(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  db.exec("UPDATE outbox SET delivered=0 WHERE id='first'; UPDATE delivery_receipts SET receipt_digest=NULL WHERE id='first'");
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
  assert.equal(calls,2);
  assert.deepEqual(rows().map(table=>table.filter(row=>row.id==='second')),before.map(table=>table.filter(row=>row.id==='second')));
 });
}

for(const [flag,storage] of [[0.5,'real'],[1.5,'real'],['invalid','text'],[Uint8Array.of(0x30),'blob'],[Uint8Array.of(0x31),'blob']]){
 test(`noninteger delivered flag ${storage}/${String(flag)} fails closed across both phases`,t=>{
  const db=fixture(t),other={id:'second',tenant:'t2',kind:'move',revision:2};
  assert.deepEqual(reserveDelivery(db,verify,other,'other'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  const rows=()=>[db.prepare('SELECT id,typeof(delivered),hex(delivered) FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  let calls=0;
  const check=()=>{calls++;return true};
  for(const expected of [0,1]){
   const valid=rows(),prior=calls;
   db.prepare('UPDATE outbox SET delivered=? WHERE id=?').run(flag,event.id);
   assert.equal(db.prepare('SELECT typeof(delivered) AS storage FROM outbox WHERE id=?').get(event.id).storage,storage);
   const before=rows();
   assert.throws(()=>reserveDelivery(db,check,event,'worker'),/outbox_receipt_invariant/);
   assert.throws(()=>finishDelivery(db,check,event,'worker',digest),/outbox_receipt_invariant/);
   assert.equal(calls,prior);
   assert.deepEqual(rows(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
   db.prepare('UPDATE outbox SET delivered=? WHERE id=?').run(expected,event.id);
   assert.deepEqual(rows(),valid);
   assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:expected?'delivered':'reconcile'});
   assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:expected===1});
  }
  assert.equal(calls,2);
  assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
 });
}

test('mixed valid delivery identities never bind to either durable event',t=>{
 const db=fixture(t);
 db.exec("UPDATE outbox SET kind='freeze' WHERE id='second'");
 const second={id:'second',tenant:'t2',kind:'freeze',revision:2};
 const fields=['id','tenant','kind','revision'];
 const rows=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const forbiddenVerify=()=>{throw Error('unexpected verifier for mixed identity')};
 for(let phase=0;phase<3;phase++){
  const before=rows();
  for(let mask=1;mask<15;mask++){
   const mixed=Object.fromEntries(fields.map((key,i)=>[key,(mask&(1<<i)?second:event)[key]]));
   assert.deepEqual(reserveDelivery(db,verify,mixed,'worker'),rejected);
   assert.deepEqual(finishDelivery(db,forbiddenVerify,mixed,'worker',digest),rejected);
   assert.deepEqual(rows(),before);
  }
  if(phase===0){
   for(const e of [event,second])assert.deepEqual(reserveDelivery(db,verify,e,'worker'),{ok:true,state:'reserved'});
  }else if(phase===1){
   for(const e of [event,second])assert.deepEqual(finishDelivery(db,verify,e,'worker',digest),{ok:true,replayed:false});
  }else{
   for(const e of [event,second]){
    assert.deepEqual(reserveDelivery(db,verify,e,'worker'),{ok:true,state:'delivered'});
    assert.deepEqual(finishDelivery(db,verify,e,'worker',digest),{ok:true,replayed:true});
   }
   assert.deepEqual(rows(),before);
  }
 }
});

test('canonically equivalent Unicode delivery identities remain distinct in all phases',t=>{
 const db=fixture(t),nfc='\u00e9',nfd='e\u0301';
 assert.notEqual(nfc,nfd);assert.equal(nfc,nfd.normalize('NFC'));
 const a={id:nfc,tenant:nfc,kind:nfc,revision:3},b={id:nfd,tenant:nfd,kind:nfd,revision:4};
 for(const e of [a,b])db.prepare('INSERT INTO outbox (id,tenant,kind,revision) VALUES (?,?,?,?)').run(e.id,e.tenant,e.kind,e.revision);
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const never=()=>{throw Error('unexpected verifier')};
 const refuse=()=>{
  const before=snapshot();
  for(const [e,other] of [[a,b],[b,a]]){
   for(const field of ['id','tenant','kind']){
    const bad={...e,[field]:other[field]};
    assert.deepEqual(reserveDelivery(db,never,bad,e.id),rejected);
    assert.deepEqual(finishDelivery(db,never,bad,e.id,digest),rejected);
   }
   assert.deepEqual(finishDelivery(db,never,e,other.id,digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
 };
 let calls=0;
 const check=(e,hash)=>evidence=>{calls++;assert.deepEqual(evidence,{...e,consumer:e.id,digest:hash});return true};
 const otherDigest='b'.repeat(64);
 refuse();
 for(const e of [a,b])assert.deepEqual(reserveDelivery(db,verify,e,e.id),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(finishDelivery(db,check(a,digest),a,a.id,digest),{ok:true,replayed:false});
 assert.equal(db.prepare('SELECT delivered FROM outbox WHERE id=?').get(b.id).delivered,0);
 assert.deepEqual(finishDelivery(db,check(b,otherDigest),b,b.id,otherDigest),{ok:true,replayed:false});
 refuse();
 for(const [e,hash] of [[a,digest],[b,otherDigest]])assert.deepEqual(finishDelivery(db,check(e,hash),e,e.id,hash),{ok:true,replayed:true});
 assert.equal(calls,4);
 assert.deepEqual(db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts ORDER BY id').all().map(row=>({...row})),[
  {id:b.id,consumer:b.id,receipt_digest:otherDigest},{id:a.id,consumer:a.id,receipt_digest:digest}
 ]);
});


test('invalid consumer and digest inputs fail before SQL in every delivery phase',t=>{
 const db=fixture(t),other={id:'second',tenant:'t2',kind:'move',revision:2};
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const never=()=>{throw Error('unexpected verifier')};
 const badConsumers=[null,undefined,0,true,{},new String('worker'),'','x'.repeat(129),'worker\0suffix','\ud800','\udc00'];
 const badDigests=[null,undefined,0,true,{},new String(digest),'','a'.repeat(63),'a'.repeat(65),'A'.repeat(64),'g'.repeat(64),'a'.repeat(63)+'\n','a'.repeat(63)+'\0'];
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 assert.deepEqual(reserveDelivery(db,verify,other,'other'),{ok:true,state:'reserved'});
 for(let phase=0;phase<3;phase++){
  const before=snapshot();
  for(const consumer of badConsumers){
   assert.deepEqual(reserveDelivery(noSQL,never,event,consumer),rejected);
   assert.deepEqual(finishDelivery(noSQL,never,event,consumer,digest),rejected);
   assert.deepEqual(reserveDelivery(db,never,event,consumer),rejected);
   assert.deepEqual(finishDelivery(db,never,event,consumer,digest),rejected);
  }
  for(const bad of badDigests){
   assert.deepEqual(finishDelivery(noSQL,never,event,'worker',bad),rejected);
   assert.deepEqual(finishDelivery(db,never,event,'worker',bad),rejected);
  }
  assert.deepEqual(snapshot(),before);
  if(phase===0)assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  else assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:phase===2});
 }
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});
