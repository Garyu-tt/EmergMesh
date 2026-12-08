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

// A read-only WAL observer must never see a receipt without its delivery flag.
// The trigger synchronizes at the exact midpoint, not via a timing race.
for(const abort of [false,true])test(`WAL reader sees only committed receipt state (abort=${abort})`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-receipt-visibility-'));
 const path=join(dir,'fixture.sqlite');
 const event={id:'first',tenant:'t1',kind:'freeze',revision:1};
 const consumer='worker',digest='a'.repeat(64),verify=()=>true;
 const pending={receipt_digest:null,delivered:0},completed={receipt_digest:digest,delivered:1};
 let writer,reader,snapshot;
 const read=db=>({...db.prepare('SELECT receipt_digest,delivered FROM delivery_receipts JOIN outbox USING(id) WHERE id=?').get(event.id)});
 try{
  writer=new DatabaseSync(path);
  assert.equal(writer.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  writer.exec('CREATE TABLE outbox(id TEXT PRIMARY KEY,tenant TEXT,kind TEXT,revision INTEGER,delivered INTEGER DEFAULT 0)');
  writer.exec(deliverySql);
  writer.prepare('INSERT INTO outbox VALUES(?,?,?,?,0)').run(event.id,event.tenant,event.kind,event.revision);
  assert.deepEqual(reserveDelivery(writer,verify,event,consumer),{ok:true,state:'reserved'});
  reader=new DatabaseSync(path,{readOnly:true});
  snapshot=new DatabaseSync(path,{readOnly:true});
  snapshot.exec('BEGIN');
  assert.deepEqual(read(snapshot),pending);
  let observations=0;
  writer.function('observe_receipt_midpoint',()=>{
   observations++;
   assert.deepEqual(read(reader),pending);
   assert.deepEqual(read(snapshot),pending);
   return 1;
  });
  writer.exec(`CREATE TEMP TRIGGER observe_delivery BEFORE UPDATE OF delivered ON outbox BEGIN
   SELECT CASE WHEN (SELECT receipt_digest FROM delivery_receipts WHERE id=NEW.id) IS NOT '${digest}'
    THEN RAISE(ABORT,'receipt_write_missing') END;
   SELECT observe_receipt_midpoint();
   ${abort?"SELECT RAISE(ABORT,'injected_delivery_abort');":''}
  END`);
  if(abort){
   assert.throws(()=>finishDelivery(writer,verify,event,consumer,digest),/injected_delivery_abort/);
   assert.deepEqual(read(reader),pending);
   assert.deepEqual(read(writer),pending);
   writer.exec('DROP TRIGGER observe_delivery');
   assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:false});
  }else assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.equal(observations,1);
  assert.deepEqual(read(reader),completed);
  assert.deepEqual(read(snapshot),pending);
  snapshot.exec('COMMIT');
  assert.deepEqual(read(snapshot),completed);
  assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(read(reader),completed);
 }finally{
  try{snapshot?.close()}finally{try{reader?.close()}finally{try{writer?.close()}finally{rmSync(dir,{recursive:true,force:true})}}}
 }
});
