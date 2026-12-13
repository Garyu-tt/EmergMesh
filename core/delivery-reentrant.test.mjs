import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

// A failed nested BEGIN belongs to the inner call, not the outer transaction.
for(const completed of [false,true])for(const catches of [false,true])
for(const nested of ['reserve','finish'])test(`receipt reentry: ${completed}/${catches}/${nested}`,()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE outbox(id TEXT PRIMARY KEY, tenant TEXT, kind TEXT, revision INTEGER, delivered INTEGER);'+deliverySql);
  const first={id:'first',tenant:'one',kind:'move',revision:1};
  const second={id:'second',tenant:'two',kind:'move',revision:2};
  for(const e of [first,second])db.prepare('INSERT INTO outbox VALUES(?,?,?,?,0)').run(e.id,e.tenant,e.kind,e.revision);
  const digest='a'.repeat(64), yes=()=>true;
  for(const e of [first,second])assert.deepEqual(reserveDelivery(db,yes,e,'worker'),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,yes,first,'worker',digest),{ok:true,replayed:false});
  const rows=()=>[db.prepare('SELECT * FROM outbox ORDER BY revision').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=rows();let innerCalls=0;
  const reenter=()=>{
   const attempt=()=>nested==='reserve'?reserveDelivery(db,yes,second,'other'):
    finishDelivery(db,()=>{innerCalls++;return true},second,'worker',digest);
   if(catches)assert.throws(attempt,/within a transaction/i);else attempt();
   return true;
  };
  const finish=()=>finishDelivery(db,reenter,first,'worker',digest);
  if(catches)assert.deepEqual(finish(),{ok:true,replayed:completed});
  else {assert.throws(finish,/within a transaction/i);assert.deepEqual(rows(),before);}
  assert.equal(innerCalls,0);
  assert.deepEqual(rows()[0][1],before[0][1]);assert.deepEqual(rows()[1][1],before[1][1]);
  assert.deepEqual(finishDelivery(db,yes,first,'worker',digest),{ok:true,replayed:completed||catches});
  assert.deepEqual(finishDelivery(db,yes,second,'worker',digest),{ok:true,replayed:false});
 }finally{db.close()}
});
