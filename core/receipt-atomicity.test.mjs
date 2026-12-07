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

// Test-only SQLite fault injection. A reported reservation must have an exact,
// uncompleted claimant row, or the transaction must roll back before retry.
for(const [name,trigger] of [
 ['ignored insert','BEFORE INSERT ON delivery_receipts BEGIN SELECT RAISE(IGNORE); END'],
 ['deleted claim','AFTER INSERT ON delivery_receipts BEGIN DELETE FROM delivery_receipts WHERE id=NEW.id; END'],
 ['different claimant',"AFTER INSERT ON delivery_receipts BEGIN UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id; END"],
 ['NUL suffix','AFTER INSERT ON delivery_receipts BEGIN UPDATE delivery_receipts SET consumer=NEW.consumer||char(0) WHERE id=NEW.id; END'],
 ['BLOB claimant','AFTER INSERT ON delivery_receipts BEGIN UPDATE delivery_receipts SET consumer=CAST(NEW.consumer AS BLOB) WHERE id=NEW.id; END'],
 ['premature digest',"AFTER INSERT ON delivery_receipts BEGIN UPDATE delivery_receipts SET receipt_digest='" + 'a'.repeat(64) + "' WHERE id=NEW.id; END"]
])test('reservation rollback and cold retry: '+name,()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-reservation-'));
 const path=join(dir,'fixture.sqlite');
 const event={id:'synthetic-event',tenant:'t1',kind:'freeze',revision:1};
 const other={id:'other-event',tenant:'t2',kind:'freeze',revision:2};
 const consumer='worker-🧪',digest='a'.repeat(64),verify=()=>true;
 let db;
 const state=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 try{
  db=new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE outbox (id TEXT NOT NULL PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  db.exec(deliverySql);
  const insert=db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)');
  for(const e of [event,other])insert.run(e.id,e.tenant,e.kind,e.revision);
  assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
  assert.deepEqual(finishDelivery(db,verify,other,'other-worker',digest),{ok:true,replayed:false});
  const before=state();
  db.exec('CREATE TEMP TRIGGER bad_claim '+trigger);
  assert.throws(()=>reserveDelivery(db,verify,event,consumer),/outbox_receipt_invariant/);
  assert.deepEqual(state(),before);
  db.close();db=undefined;
  db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON');
  assert.deepEqual(state(),before);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,verify,other,'other-worker',digest),{ok:true,replayed:true});
 }finally{try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
});
