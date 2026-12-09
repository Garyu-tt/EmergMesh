import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

const first={id:'first',tenant:'t1',kind:'move',revision:1};
const second={id:'second',tenant:'t2',kind:'move',revision:2};
const digest='a'.repeat(64), verify=()=>true;
// A refusal must roll back accidental synchronous writes on this connection.
// A trusted verifier is still required; this is not a callback sandbox.
for(const replay of [false,true])for(const outcome of ['false','truthy','promise','conflict']){
 if(outcome==='conflict'&&!replay)continue;
 test(`dirty verifier refusal rolls back (${replay}, ${outcome})`,t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  db.exec(deliverySql);
  db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  assert.deepEqual(reserveDelivery(db,verify,first,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
  if(replay)assert.deepEqual(finishDelivery(db,verify,first,'worker',digest),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();let calls=0;
  const attempted=outcome==='conflict'?'c'.repeat(64):digest;
  assert.deepEqual(finishDelivery(db,e=>{
   calls++;assert.deepEqual(e,{...first,consumer:'worker',digest:attempted});
   db.prepare("UPDATE outbox SET delivered=1 WHERE id='second'").run();
   db.prepare("UPDATE delivery_receipts SET receipt_digest=? WHERE id='second'").run('b'.repeat(64));
   return outcome==='false'?false:outcome==='truthy'?1:outcome==='promise'?Promise.resolve(true):true;
  },first,'worker',attempted),{ok:false,reason:outcome==='conflict'?'receipt_conflict':'unverified'});
  assert.equal(calls,1);assert.deepEqual(snapshot(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  assert.deepEqual(finishDelivery(db,verify,first,'worker',digest),{ok:true,replayed:replay});
  assert.deepEqual(finishDelivery(db,verify,first,'worker',digest),{ok:true,replayed:true});
  assert.deepEqual(finishDelivery(db,verify,second,'other','b'.repeat(64)),{ok:true,replayed:false});
 });
}
