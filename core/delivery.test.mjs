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

test('reservation refuses inconsistent persisted claim or event after INSERT',t=>{
 const db=fixture(t);
 const tables=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
 const before=tables();
 const faults=[
  ['BEFORE','SELECT RAISE(IGNORE)'],
  ['AFTER',"DELETE FROM delivery_receipts WHERE id=NEW.id"],
  ['AFTER',"UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id"],
  ['AFTER',"UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id=NEW.id"],
  ['AFTER',"UPDATE delivery_receipts SET receipt_digest='"+digest+"' WHERE id=NEW.id"],
  ['AFTER',"UPDATE outbox SET delivered=1 WHERE id=NEW.id"],
  ['AFTER',"UPDATE outbox SET tenant='other' WHERE id=NEW.id"],
 ];
 for(const [timing,statement] of faults){
  db.exec('CREATE TRIGGER inconsistent '+timing+" INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN "+statement+'; END');
  assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/,statement);
  assert.deepEqual(tables(),before,statement);
  db.exec('DROP TRIGGER inconsistent');
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,event,'other'),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'delivered'});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM delivery_receipts WHERE id='second'").get().n,0);
});

for(const mode of ['ABORT','IGNORE'])test('delivery rolls back receipt when outbox update uses RAISE('+mode+')',t=>{
 const db=fixture(t),consumer='worker';
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const before=snapshot();
 const raise=mode==='ABORT'?"RAISE(ABORT,'injected outbox failure')":"RAISE(IGNORE)";
 db.exec('CREATE TEMP TRIGGER fail_outbox BEFORE UPDATE OF delivered ON outbox WHEN NEW.id=\'first\' BEGIN SELECT '+raise+'; END');
 assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),mode==='ABORT'?/injected outbox failure/:/outbox_receipt_invariant/);
 assert.deepEqual(snapshot(),before);
 db.exec('DROP TRIGGER fail_outbox');
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
 assert.equal(db.prepare("SELECT receipt_digest FROM delivery_receipts WHERE id='first'").get().receipt_digest,digest);
});

// FAIL preserves prior statement effects; the transaction must undo them too.
for(const [table,column] of [['delivery_receipts','receipt_digest'],['outbox','delivered']]){
 test(`delivery rolls back trigger side effects on ${table} FAIL`,t=>{
  const db=fixture(t),consumer='worker';
  const second={id:'second',tenant:'t2',kind:'move',revision:2};
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
  const snapshot=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
  const before=snapshot();
  db.exec(`CREATE TEMP TRIGGER fail_delivery BEFORE UPDATE OF ${column} ON ${table} WHEN OLD.id='first' BEGIN
   UPDATE delivery_receipts SET consumer='unexpected' WHERE id='second';
   SELECT RAISE(FAIL,'injected delivery failure'); END`);
  assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),/injected delivery failure/);
  assert.deepEqual(snapshot(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  db.exec('DROP TRIGGER fail_delivery');
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  const completed=snapshot();
  assert.deepEqual(completed[0][1],before[0][1]);
  assert.deepEqual(completed[1][1],before[1][1]);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(snapshot(),completed);
 });
}

// Reservation failure must also roll back trigger changes to another pending claim.
for(const timing of ['BEFORE','AFTER'])test(`reservation rolls back ${timing} INSERT FAIL`,t=>{
 const db=fixture(t),second={id:'second',tenant:'t2',kind:'move',revision:2};
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 const snapshot=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
 const before=snapshot();
 db.exec(`CREATE TEMP TRIGGER fail_reserve ${timing} INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN
  UPDATE delivery_receipts SET consumer='unexpected' WHERE id='second';
  SELECT RAISE(FAIL,'injected reservation failure'); END`);
 assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/injected reservation failure/);
 assert.deepEqual(snapshot(),before);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
 db.exec('DROP TRIGGER fail_reserve');
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 const after=snapshot();
 assert.deepEqual(after[0][1],before[0][1]);
 assert.deepEqual(after[1][1],before[1][0]);
});
