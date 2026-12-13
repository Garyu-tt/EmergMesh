import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

// RAISE(FAIL) preserves statement changes, unlike ABORT. Both require the
// transaction owner to end the transaction before a different worker retries.
for(const action of ['FAIL','ABORT'])test('reservation rollback after AFTER INSERT '+action,t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec('PRAGMA foreign_keys=ON; CREATE TABLE outbox (id TEXT PRIMARY KEY,tenant TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL UNIQUE,delivered INTEGER NOT NULL DEFAULT 0)');
 db.exec(deliverySql);
 db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
 const first={id:'first',tenant:'t1',kind:'move',revision:1};
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 const verify=()=>true,digest='a'.repeat(64);
 assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const before=snapshot();
 db.exec(`CREATE TEMP TRIGGER fail_claim AFTER INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN SELECT RAISE(${action},'claim_fault'); END`);
 assert.throws(()=>reserveDelivery(db,verify,first,'old'),/claim_fault/);
 assert.equal(db.isTransaction,false);
 assert.deepEqual(snapshot(),before);
 db.exec('DROP TRIGGER fail_claim');
 assert.deepEqual(reserveDelivery(db,verify,first,'new'),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,first,'old',digest),{ok:false,reason:'rejected'});
 assert.deepEqual(finishDelivery(db,verify,first,'new',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,first,'new',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot().map(rows=>rows.filter(row=>row.id==='second')),before.map(rows=>rows.filter(row=>row.id==='second')));
});
