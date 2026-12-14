import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

// Direct delivery transaction test: a rollback-journal reader permits the
// writer's two updates but blocks COMMIT. Both updates must roll back, and
// the same connection must be usable after the reader releases its lock.
for(const phase of ['reserve','finish'])test(`delivery ${phase}: reader blocks commit, then retry succeeds`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'delivery-commit-busy-'));
 let db,reader;
 try{
  const path=join(dir,'test.sqlite');
  db=new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0; PRAGMA cache_spill=OFF; PRAGMA foreign_keys=ON; CREATE TABLE outbox (id TEXT PRIMARY KEY,tenant TEXT,kind TEXT,revision INTEGER,delivered INTEGER)');
  db.exec(deliverySql);
  const event={id:'event',tenant:'synthetic',kind:'test',revision:1};
  const digest='a'.repeat(64),worker='worker';
  db.prepare('INSERT INTO outbox VALUES (?,?,?,?,0)').run(event.id,event.tenant,event.kind,event.revision);
  let verified=0;
  const verify=()=>{verified++;return true};
  const snapshot=conn=>[
   conn.prepare('SELECT * FROM outbox ORDER BY id').all(),
   conn.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()
  ];
  if(phase==='finish')assert.deepEqual(reserveDelivery(db,verify,event,worker),{ok:true,state:'reserved'});
  reader=new DatabaseSync(path);
  reader.exec('BEGIN');
  const before=snapshot(reader);
  const action=()=>phase==='reserve'?reserveDelivery(db,verify,event,worker):finishDelivery(db,verify,event,worker,digest);
  assert.throws(action,e=>e.errcode===5);
  assert.equal(verified,phase==='finish'?1:0);
  assert.deepEqual(snapshot(reader),before);
  assert.deepEqual(snapshot(db),before);
  reader.exec('COMMIT');
  assert.deepEqual(action(),phase==='reserve'?{ok:true,state:'reserved'}:{ok:true,replayed:false});
  if(phase==='reserve')assert.deepEqual(finishDelivery(db,verify,event,worker,digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,verify,event,worker,digest),{ok:true,replayed:true});
  assert.equal(snapshot(reader)[0][0].delivered,1);
  assert.equal(snapshot(reader)[1][0].receipt_digest,digest);
  assert.deepEqual(snapshot(reader),snapshot(db));
 }finally{reader?.close();db?.close();rmSync(dir,{recursive:true,force:true});}
});
