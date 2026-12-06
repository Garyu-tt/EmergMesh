import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

const event={id:'first',tenant:'t1',kind:'move',revision:1};
const digest='a'.repeat(64);
const verify=()=>true;
const rejected={ok:false,reason:'rejected'};

function fixture(t){
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec("CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0);");
 db.exec(deliverySql);
 db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
 return db;
}
function invalidRecords(){
 let reads=0;
 const accessor={...event,get id(){reads++;return 'second'}};
 const proxy=new Proxy(event,{get(){reads++;throw Error('unexpected get')},ownKeys(){reads++;throw Error('unexpected ownKeys')},getPrototypeOf(){reads++;throw Error('unexpected getPrototypeOf')}});
 const hidden=Object.defineProperty({...event},'id',{enumerable:false});
 const symbol={...event,[Symbol('extra')]:true};
 const revoked=Proxy.revocable(event,{});revoked.revoke();
 return {records:[null,[],Object.create(event),{...event,extra:1},{...event,revision:0},{...event,tenant:''},{...event,id:'x'.repeat(129)},accessor,proxy,hidden,symbol,revoked.proxy],reads:()=>reads};
}

test('malformed delivery records are rejected before any SQL or caller getter',()=>{
 const {records,reads}=invalidRecords();
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 for(const input of records){
  assert.deepEqual(reserveDelivery(noSQL,verify,input,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,verify,input,'worker',digest),rejected);
 }
 assert.equal(reads(),0);
});

test('refused records do not reserve or acknowledge another event',t=>{
 const db=fixture(t),{records,reads}=invalidRecords();
 for(const input of records)assert.deepEqual(reserveDelivery(db,verify,input,'worker'),rejected);
 assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n,0);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 for(const input of records)assert.deepEqual(finishDelivery(db,()=>{throw Error('unexpected verifier')},input,'worker',digest),rejected);
 assert.equal(db.prepare('SELECT receipt_digest FROM delivery_receipts').get().receipt_digest,null);
 assert.equal(db.prepare('SELECT sum(delivered) AS n FROM outbox').get().n,0);
 assert.equal(reads(),0);
});

test('native SQLite rows and frozen records preserve identity and replay',t=>{
 const db=fixture(t);
 const row=db.prepare("SELECT id,tenant,kind,revision FROM outbox WHERE id='first'").get();
 assert.equal(Object.getPrototypeOf(row),null);
 assert.deepEqual(reserveDelivery(db,verify,row,'worker'),{ok:true,state:'reserved'});
 let calls=0;
 const check=e=>{calls++;assert.deepEqual(e,{...event,consumer:'worker',digest});return true};
 assert.deepEqual(finishDelivery(db,check,Object.freeze({...event}),'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,check,row,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,2);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('reservation verifies exact persisted pending claim before commit',async t=>{
 const faults=[
  ['ignored','BEFORE','SELECT RAISE(IGNORE)'],
  ['deleted','AFTER','DELETE FROM delivery_receipts WHERE id=NEW.id'],
  ['reassigned','AFTER',"UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id"],
  ['NUL suffix','AFTER','UPDATE delivery_receipts SET consumer=NEW.consumer||char(0) WHERE id=NEW.id'],
  ['BLOB storage','AFTER','UPDATE delivery_receipts SET consumer=CAST(NEW.consumer AS BLOB) WHERE id=NEW.id'],
  ['completed','AFTER',"UPDATE delivery_receipts SET receipt_digest='"+digest+"' WHERE id=NEW.id"],
  ['delivered','AFTER','UPDATE outbox SET delivered=1 WHERE id=NEW.id'],
  ['changed identity','AFTER',"UPDATE outbox SET tenant='other' WHERE id=NEW.id"]
 ];
 for(const [name,timing,mutation] of faults)await t.test(name,sub=>{
  const db=fixture(sub);
  assert.deepEqual(reserveDelivery(db,verify,{id:'second',tenant:'t2',kind:'move',revision:2},'other'),{ok:true,state:'reserved'});
  const rows=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=rows();
  db.exec("CREATE TRIGGER fault "+timing+" INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN "+mutation+"; END");
  assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/);
  assert.deepEqual(rows(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK; DROP TRIGGER fault');
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reconcile'});
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
  assert.deepEqual(rows()[1].find(row=>row.id==='second'),before[1][0]);
 });
});
