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

// The first receipt write must succeed before the outbox can be marked delivered.
test('ignored receipt digest update never attempts delivery flag update',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-receipt-first-write-'));
 const path=join(dir,'fixture.sqlite');
 let db,reader;
 try{
  db=open(path);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  db.exec(deliverySql);
  db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  reader=open(path);
  db.exec("CREATE TEMP TRIGGER ignore_receipt BEFORE UPDATE OF receipt_digest ON delivery_receipts BEGIN SELECT RAISE(IGNORE); END");
  db.exec("CREATE TEMP TRIGGER forbid_delivery BEFORE UPDATE OF delivered ON outbox BEGIN SELECT RAISE(ABORT,'unexpected_delivery_update'); END");
  assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),/outbox_receipt_invariant/);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(rows(db),[consumer,null,0]);
  assert.deepEqual(rows(reader),[consumer,null,0]);
  assert.equal(reader.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  db.close();db=undefined;
  db=open(path);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(rows(reader),[consumer,digest,1]);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 }finally{
  try{reader?.close()}finally{try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});

// RAISE(ROLLBACK) ends the transaction inside SQLite, unlike RAISE(ABORT).
// Preserve its original error and the durable reservation on either write.
for(const [table,column] of [['delivery_receipts','receipt_digest'],['outbox','delivered']])
test('engine rollback during '+column+' update preserves durable claim',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-engine-rollback-'));
 const path=join(dir,'fixture.sqlite');
 let db,reader;
 try{
  db=open(path);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  db.exec(deliverySql);
  db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  reader=open(path);
  db.exec(`CREATE TEMP TRIGGER engine_rollback BEFORE UPDATE OF ${column} ON ${table}
    BEGIN SELECT RAISE(ROLLBACK,'injected_engine_rollback'); END`);
  assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),e=>
    !(e instanceof AggregateError)&&e.message==='injected_engine_rollback');
  assert.equal(db.isTransaction,false);
  assert.deepEqual(rows(db),[consumer,null,0]);
  assert.deepEqual(rows(reader),[consumer,null,0]);
  assert.equal(reader.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  db.close();db=undefined;
  db=open(path);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(rows(reader),[consumer,digest,1]);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 }finally{
  try{reader?.close()}finally{try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});

// A competing WAL writer owns the lock; neither a failed reservation nor
// a failed receipt finalization may roll back its work or invoke verification.
test('delivery retries after independent writer contention without losing ownership',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-receipt-busy-'));
 const path=join(dir,'fixture.sqlite');
 let db,writer;
 try{
  db=open(path);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  db.exec('PRAGMA busy_timeout=0');
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  db.exec(deliverySql);
  db.exec('CREATE TABLE unrelated (value INTEGER NOT NULL); INSERT INTO unrelated VALUES(0)');
  db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
  writer=open(path);
  const busy=e=>e.code==='ERR_SQLITE_ERROR'&&e.errcode===5;
  writer.exec('BEGIN IMMEDIATE; UPDATE unrelated SET value=1');
  assert.throws(()=>reserveDelivery(db,verify,event,consumer),busy);
  assert.equal(db.isTransaction,false);
  assert.equal(writer.isTransaction,true);
  assert.equal(writer.prepare('SELECT value FROM unrelated').get().value,1);
  assert.equal(db.prepare('SELECT value FROM unrelated').get().value,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
  writer.exec('COMMIT');
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  writer.exec('BEGIN IMMEDIATE; UPDATE unrelated SET value=2');
  let calls=0;
  const checked=e=>{calls++;return verify(e)};
  assert.throws(()=>finishDelivery(db,checked,event,consumer,digest),busy);
  assert.equal(calls,0);
  assert.equal(db.isTransaction,false);
  assert.equal(writer.isTransaction,true);
  assert.deepEqual(rows(db),[consumer,null,0]);
  assert.deepEqual(rows(writer),[consumer,null,0]);
  assert.equal(writer.prepare('SELECT value FROM unrelated').get().value,2);
  assert.equal(db.prepare('SELECT value FROM unrelated').get().value,1);
  writer.exec('COMMIT');
  db.close();db=undefined;db=open(path);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,checked,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,checked,event,consumer,digest),{ok:true,replayed:true});
  assert.equal(calls,2);
  assert.deepEqual(rows(writer),[consumer,digest,1]);
  assert.equal(writer.prepare('SELECT value FROM unrelated').get().value,2);
  assert.equal(writer.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{
  try{writer?.close()}finally{try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});
