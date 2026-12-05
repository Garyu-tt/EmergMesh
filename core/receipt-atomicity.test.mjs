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

test('AFTER UPDATE RAISE(FAIL) rolls back both completed delivery writes',t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec('PRAGMA foreign_keys=ON; CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
 db.exec(deliverySql);
 const event={id:'synthetic',tenant:'t1',kind:'freeze',revision:1};
 const consumer='worker',digest='a'.repeat(64),verify=()=>true;
 db.exec("INSERT INTO outbox VALUES ('synthetic','t1','freeze',1,0)");
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 const state=()=>[db.prepare('SELECT * FROM outbox').all(),db.prepare('SELECT * FROM delivery_receipts').all()];
 const before=state();
 db.exec(`CREATE TEMP TRIGGER fail_after_delivery AFTER UPDATE OF delivered ON outbox BEGIN
   SELECT CASE WHEN NEW.delivered<>1 OR (SELECT receipt_digest FROM delivery_receipts WHERE id=NEW.id) IS NOT '${digest}' THEN RAISE(ABORT,'writes_missing') END;
   SELECT RAISE(FAIL,'injected_after_delivery');
 END`);
 // FAIL (unlike ABORT) preserves the statement's changes until rollback.
 assert.throws(()=>finishDelivery(db,verify,event,consumer,digest),/injected_after_delivery/);
 assert.deepEqual(state(),before);
 db.exec('BEGIN IMMEDIATE; COMMIT; DROP TRIGGER fail_after_delivery');
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 assert.equal(state()[0][0].delivered,1);
 assert.equal(state()[1][0].receipt_digest,digest);
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
});
