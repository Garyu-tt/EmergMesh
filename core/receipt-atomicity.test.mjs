import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

// Isolated SQL fault injection, not a ControlStore schema or a live receiver.
// The trigger is deliberately test-only and checks the first write happened.
const event={id:'synthetic-event',tenant:'t1',kind:'freeze',revision:1};
const consumer='synthetic-worker', digest='a'.repeat(64);
const verify=e=>e.id===event.id&&e.tenant===event.tenant&&e.kind===event.kind&&
 e.revision===event.revision&&e.consumer===consumer&&e.digest===digest;
const open=path=>{
 const db=new DatabaseSync(path);
 try {db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');return db}
 catch(e){db.close();throw e}
};
function rows(db){
 const receipt=db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts WHERE id=?').get(event.id);
 const outbox=db.prepare('SELECT delivered FROM outbox WHERE id=?').get(event.id);
 assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,1);
 assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n,1);
 return [receipt.consumer,receipt.receipt_digest,outbox.delivered];
}
for(const [name,fault,expected] of [
 ['aborted update',"RAISE(ABORT,'injected_second_write_failure')",/injected_second_write_failure/],
 ['ignored update','RAISE(IGNORE)',/outbox_receipt_invariant/]
])test('receipt and delivery flag remain atomic after '+name,()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-receipt-atomicity-'));
 const path=join(dir,'fixture.sqlite');
 let db;
 try{
  db=open(path);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  db.exec(deliverySql);
  db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  db.exec(`CREATE TEMP TRIGGER fail_delivery BEFORE UPDATE OF delivered ON outbox
    BEGIN
      SELECT CASE WHEN (SELECT receipt_digest FROM delivery_receipts WHERE id=NEW.id) IS NOT '${digest}'
        THEN RAISE(ABORT,'first_write_missing') END;
      SELECT ${fault};
    END`);
  assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),expected);
  // Check before closing too: connection close must not mask a missing rollback.
  assert.deepEqual(rows(db),[consumer,null,0]);
  db.close();db=undefined;
  db=open(path); // TEMP trigger disappears; the durable claim must survive.
  assert.deepEqual(rows(db),[consumer,null,0]);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(rows(db),[consumer,digest,1]);
  db.close();db=undefined;
  db=open(path);
  assert.deepEqual(rows(db),[consumer,digest,1]);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 }finally{
  try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}
 }
});

// Unlike a statement failure, a deferred foreign key violation is detected
// at COMMIT, after both receipt and delivery flag writes have succeeded.
test('receipt transaction rolls back on deferred constraint failure at commit',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-receipt-commit-'));
 const path=join(dir,'fixture.sqlite');
 const event={id:'event',tenant:'t1',kind:'freeze',revision:1};
 const consumer='worker',digest='a'.repeat(64),verify=()=>true;
 let db;
 const open=()=>{db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');};
 const state=()=>[
  db.prepare('SELECT receipt_digest FROM delivery_receipts WHERE id=?').get(event.id).receipt_digest,
  db.prepare('SELECT delivered FROM outbox WHERE id=?').get(event.id).delivered,
  db.prepare('SELECT count(*) AS n FROM commit_guard').get().n
 ];
 try{
  open();
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  db.exec(deliverySql);
  db.exec('CREATE TABLE guard_parent (id INTEGER PRIMARY KEY); CREATE TABLE commit_guard (id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)');
  db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  db.exec(`CREATE TEMP TRIGGER fail_commit AFTER UPDATE OF delivered ON outbox
    BEGIN
      SELECT CASE WHEN NEW.delivered<>1 OR (SELECT receipt_digest FROM delivery_receipts WHERE id=NEW.id) IS NOT '${digest}'
        THEN RAISE(ABORT,'delivery_writes_missing') END;
      INSERT INTO commit_guard VALUES(1);
    END`);
  assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),/FOREIGN KEY constraint failed/);
  assert.deepEqual(state(),[null,0,0]);
  // Prove rollback ended the failed transaction, not merely that close undid it.
  db.exec('BEGIN IMMEDIATE; COMMIT');
  db.close();db=undefined;open();
  assert.deepEqual(state(),[null,0,0]);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(state(),[digest,1,0]);
  db.close();db=undefined;open();
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(state(),[digest,1,0]);
 }finally{
  try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}
 }
});

test('reservation COMMIT failure does not leave an ambiguous claim',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  db.exec(deliverySql);
  db.exec('CREATE TABLE guard_parent(id INTEGER PRIMARY KEY); CREATE TABLE commit_guard(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)');
  db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
  db.exec("CREATE TRIGGER fail_reserve AFTER INSERT ON delivery_receipts BEGIN INSERT INTO commit_guard VALUES(1); END");
  const state=()=>['outbox','delivery_receipts','commit_guard'].map(table=>db.prepare('SELECT * FROM '+table).all());
  const before=state();
  assert.throws(()=>reserveDelivery(db,verify,event,consumer),/FOREIGN KEY constraint failed/);
  assert.deepEqual(state(),before);
  assert.equal(db.isTransaction,false);
  db.exec('BEGIN IMMEDIATE; COMMIT; DROP TRIGGER fail_reserve');
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(rows(db),[consumer,digest,1]);
 }finally{db.close()}
});

// RAISE(FAIL) preserves earlier changes in the failing SQL statement. Only
// transaction rollback can discard the inserted claim or modified receipt.
for(const phase of ['reserve','receipt','outbox'])test('AFTER trigger FAIL rolls back '+phase,()=>{
 const db=new DatabaseSync(':memory:');
 const event={id:'a',tenant:'t1',kind:'move',revision:1};
 const other={id:'b',tenant:'t2',kind:'move',revision:2};
 const verify=()=>true,consumer='worker',digest='a'.repeat(64);
 const snapshot=()=>['outbox','delivery_receipts','witness'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 try{
  db.exec('CREATE TABLE outbox(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL UNIQUE,delivered INTEGER NOT NULL DEFAULT 0)');
  db.exec(deliverySql);
  db.exec("CREATE TABLE witness(id TEXT PRIMARY KEY); INSERT INTO outbox VALUES ('a','t1','move',1,0),('b','t2','move',2,0)");
  assert.deepEqual(reserveDelivery(db,verify,other,'other'),{ok:true,state:'reserved'});
  if(phase!=='reserve')assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  const before=snapshot();
  const clause=phase==='reserve'?'INSERT ON delivery_receipts':phase==='receipt'?'UPDATE OF receipt_digest ON delivery_receipts':'UPDATE OF delivered ON outbox';
  db.exec(`CREATE TRIGGER fail_after AFTER ${clause} WHEN NEW.id='a' BEGIN
    INSERT INTO witness VALUES('a'); SELECT RAISE(FAIL,'injected_after_write'); END`);
  // The same trigger under a caller-owned transaction demonstrates that FAIL
  // leaves both its witness and the changed row visible until rollback.
  db.exec('BEGIN IMMEDIATE');
  const sql=phase==='reserve'?"INSERT INTO delivery_receipts(id,consumer) VALUES('a','worker')":phase==='receipt'?`UPDATE delivery_receipts SET receipt_digest='${digest}' WHERE id='a'`:"UPDATE outbox SET delivered=1 WHERE id='a'";
  assert.throws(()=>db.exec(sql),/injected_after_write/);
  assert.equal(db.prepare('SELECT count(*) n FROM witness').get().n,1);
  assert.notDeepEqual(snapshot()[phase==='outbox'?0:1],before[phase==='outbox'?0:1]);
  db.exec('ROLLBACK');
  assert.deepEqual(snapshot(),before);
  const attempt=()=>phase==='reserve'?reserveDelivery(db,verify,event,consumer):finishDelivery(db,verify,event,consumer,digest);
  assert.throws(attempt,/injected_after_write/);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(snapshot(),before);
  db.exec('DROP TRIGGER fail_after');
  if(phase==='reserve')assert.deepEqual(attempt(),{ok:true,state:'reserved'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  const completed=snapshot();
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(snapshot(),completed);
  assert.deepEqual(completed[0][1],before[0][1]);
  assert.deepEqual(completed[1][1],before[1][before[1].length-1]);
  assert.deepEqual(completed[2],[]);
 }finally{db.close()}
});
