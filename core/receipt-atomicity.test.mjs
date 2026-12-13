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

test('overlapping WAL snapshots preserve reverse-order receipt commits',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-receipt-snapshots-'));
 const path=join(dir,'fixture.sqlite');
 const connections=[];
 const connect=(options={})=>{
  const db=new DatabaseSync(path,options);connections.push(db);return db;
 };
 const cases=[
  {event:{id:'one',tenant:'tenant-a',kind:'freeze',revision:1},consumer:'worker-a',digest:'a'.repeat(64)},
  {event:{id:'two',tenant:'tenant-b',kind:'move',revision:2},consumer:'worker-b',digest:'b'.repeat(64)}
 ];
 const verify=e=>cases.some(c=>Object.keys(c.event).every(k=>e[k]===c.event[k])&&e.consumer===c.consumer&&e.digest===c.digest);
 const view=db=>db.prepare('SELECT ob.id,ob.tenant,ob.kind,ob.revision,dr.consumer,dr.receipt_digest,ob.delivered FROM outbox ob JOIN delivery_receipts dr ON dr.id=ob.id ORDER BY ob.revision').all().map(r=>({...r}));
 const expected=(first,second)=>cases.map((c,i)=>({...c.event,consumer:c.consumer,receipt_digest:[first,second][i]?c.digest:null,delivered:[first,second][i]?1:0}));
 try{
  const writer=connect();
  assert.equal(writer.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  writer.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))');
  writer.exec(deliverySql);
  for(const c of cases){
   writer.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(c.event.id,c.event.tenant,c.event.kind,c.event.revision);
   assert.deepEqual(reserveDelivery(writer,verify,c.event,c.consumer),{ok:true,state:'reserved'});
  }
  const old=connect({readOnly:true}),middle=connect({readOnly:true}),fresh=connect({readOnly:true});
  old.exec('BEGIN');assert.deepEqual(view(old),expected(false,false));
  const finish=(c)=>finishDelivery(writer,verify,c.event,c.consumer,c.digest);
  assert.deepEqual(finish(cases[1]),{ok:true,replayed:false});
  middle.exec('BEGIN');assert.deepEqual(view(middle),expected(false,true));
  assert.deepEqual(view(old),expected(false,false));
  assert.deepEqual(view(fresh),expected(false,true));
  assert.deepEqual(finish(cases[0]),{ok:true,replayed:false});
  assert.deepEqual(view(old),expected(false,false));
  assert.deepEqual(view(middle),expected(false,true));
  assert.deepEqual(view(fresh),expected(true,true));
  middle.exec('COMMIT');assert.deepEqual(view(middle),expected(true,true));
  assert.deepEqual(view(old),expected(false,false));
  old.exec('COMMIT');assert.deepEqual(view(old),expected(true,true));
  const reopened=connect({readOnly:true});
  assert.deepEqual(view(reopened),expected(true,true));
  for(const c of cases)assert.deepEqual(finish(c),{ok:true,replayed:true});
  assert.deepEqual(view(reopened),expected(true,true));
  assert.deepEqual(writer.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{
  try{for(const db of connections.reverse())db.close()}
  finally{rmSync(dir,{recursive:true,force:true})}
 }
});
