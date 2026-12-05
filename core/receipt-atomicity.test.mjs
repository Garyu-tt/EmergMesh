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

// Synthetic AFTER triggers deliberately alter rows despite successful SQL changes counts.
{
const event={id:'event',tenant:'t1',kind:'freeze',revision:1};
const consumer='worker',digest='a'.repeat(64),verify=()=>true;
const changes=[
 ['consumer',"UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id"],
 ['digest',`UPDATE delivery_receipts SET receipt_digest='${'b'.repeat(64)}' WHERE id=NEW.id`],
 ['tenant',"UPDATE outbox SET tenant='other' WHERE id=NEW.id"],
 ['kind',"UPDATE outbox SET kind='other' WHERE id=NEW.id"],
 ['revision','UPDATE outbox SET revision=2 WHERE id=NEW.id']
];
for(const phase of ['reserve','finish'])for(const [name,sql] of [...changes,
 ['delivered',`UPDATE outbox SET delivered=${phase==='reserve'?1:0} WHERE id=NEW.id`]])
 test(`${phase} rejects altered persisted ${name}`,()=>{
  const db=new DatabaseSync(':memory:');
  try{
   db.exec('PRAGMA foreign_keys=ON; CREATE TABLE outbox(id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER UNIQUE NOT NULL, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
   db.exec(deliverySql);
   db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
   const reserve=()=>reserveDelivery(db,verify,event,consumer);
   const finish=()=>finishDelivery(db,verify,event,consumer,digest);
   if(phase==='finish')assert.deepEqual(reserve(),{ok:true,state:'reserved'});
   const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
   const before=snapshot();
   db.exec(`CREATE TEMP TRIGGER corrupt_row AFTER ${phase==='reserve'?'INSERT ON delivery_receipts':'UPDATE OF delivered ON outbox WHEN NEW.delivered=1'} BEGIN ${sql}; END`);
   assert.throws(phase==='reserve'?reserve:finish,/outbox_receipt_invariant/);
   assert.deepEqual(snapshot(),before);
   db.exec('DROP TRIGGER corrupt_row; BEGIN IMMEDIATE; COMMIT');
   assert.deepEqual(reserve(),{ok:true,state:phase==='reserve'?'reserved':'reconcile'});
   assert.deepEqual(finish(),{ok:true,replayed:false});
   assert.deepEqual(finish(),{ok:true,replayed:true});
   assert.deepEqual({...db.prepare('SELECT * FROM outbox').get()},{...event,delivered:1});
   assert.deepEqual({...db.prepare('SELECT * FROM delivery_receipts').get()},{id:event.id,consumer,receipt_digest:digest});
  }finally{db.close()}
 });
}
