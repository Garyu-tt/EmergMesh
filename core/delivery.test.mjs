import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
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

test('completion refuses inconsistent persisted receipt or event after either UPDATE',t=>{
 const db=fixture(t);
 const tables=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 const before=tables();
 const faults=[
  ['delivery_receipts',"UPDATE delivery_receipts SET receipt_digest='"+'b'.repeat(64)+"' WHERE id=NEW.id"],
  ['delivery_receipts',"UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id"],
  ['delivery_receipts',"UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id=NEW.id"],
  ['delivery_receipts',"DELETE FROM delivery_receipts WHERE id=NEW.id"],
  ['outbox',"UPDATE outbox SET delivered=0 WHERE id=NEW.id"],
  ['outbox',"UPDATE outbox SET tenant='other' WHERE id=NEW.id"],
  ['outbox',"UPDATE delivery_receipts SET receipt_digest=NULL WHERE id=NEW.id"],
 ];
 for(const [table,statement] of faults){
  db.exec('CREATE TRIGGER inconsistent AFTER UPDATE ON '+table+" WHEN NEW.id='first' BEGIN "+statement+'; END');
  assert.throws(()=>finishDelivery(db,verify,event,'worker',digest),/outbox_receipt_invariant/,statement);
  assert.deepEqual(tables(),before,statement);
  db.exec('DROP TRIGGER inconsistent');
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('reservation refuses inconsistent persisted claim or event after INSERT',t=>{
 const db=fixture(t);
 const tables=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
 const before=tables();
 const faults=[
  ['BEFORE','SELECT RAISE(IGNORE)'],
  ['AFTER',"DELETE FROM delivery_receipts WHERE id=NEW.id"],
  ['AFTER',"UPDATE delivery_receipts SET consumer='other' WHERE id=NEW.id"],
  ['AFTER',"UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id=NEW.id"],
  ['AFTER',"UPDATE delivery_receipts SET receipt_digest='"+digest+"' WHERE id=NEW.id"],
  ['AFTER',"UPDATE outbox SET delivered=1 WHERE id=NEW.id"],
  ['AFTER',"UPDATE outbox SET tenant='other' WHERE id=NEW.id"],
 ];
 for(const [timing,statement] of faults){
  db.exec('CREATE TRIGGER inconsistent '+timing+" INSERT ON delivery_receipts WHEN NEW.id='first' BEGIN "+statement+'; END');
  assert.throws(()=>reserveDelivery(db,verify,event,'worker'),/outbox_receipt_invariant/,statement);
  assert.deepEqual(tables(),before,statement);
  db.exec('DROP TRIGGER inconsistent');
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,event,'other'),{ok:true,state:'reconcile'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'delivered'});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM delivery_receipts WHERE id='second'").get().n,0);
});

test('completion refuses NUL-suffixed persisted consumer and digest identities',t=>{
 const db=fixture(t);
 const snapshot=()=>db.prepare("SELECT hex(consumer) AS consumer,hex(receipt_digest) AS digest FROM delivery_receipts WHERE id='first'").get();
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 db.exec("UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id='first'");
 let before=snapshot(),calls=0;
 const check=()=>{calls++;return true};
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected);
 assert.equal(calls,0);
 assert.deepEqual(snapshot(),before);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='first'").get().delivered,0);
 db.exec("UPDATE delivery_receipts SET consumer='worker' WHERE id='first'");
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
 db.exec("UPDATE delivery_receipts SET consumer=consumer||char(0)||'suffix' WHERE id='first'");
 before=snapshot();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected);
 assert.equal(calls,1);
 assert.deepEqual(snapshot(),before);
 db.exec("UPDATE delivery_receipts SET consumer='worker',receipt_digest=receipt_digest||char(0)||'suffix' WHERE id='first'");
 before=snapshot();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:false,reason:'receipt_conflict'});
 assert.deepEqual(snapshot(),before);
 db.prepare("UPDATE delivery_receipts SET receipt_digest=? WHERE id='first'").run(digest);
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,3);
});

test('reservation and completion refuse lossy persisted outbox identities at every phase',t=>{
 const db=fixture(t);
 const rows=()=>[
  db.prepare('SELECT hex(id),typeof(id),hex(tenant),typeof(tenant),hex(kind),typeof(kind),revision,delivered FROM outbox ORDER BY revision').all(),
  db.prepare('SELECT hex(id),hex(consumer),hex(receipt_digest),typeof(receipt_digest) FROM delivery_receipts ORDER BY id').all()
 ];
 let calls=0;
 const check=()=>{calls++;return true};
 for(const phase of ['fresh','reserved','delivered']){
  const valid=rows(),priorCalls=calls;
  // Do not modify a referenced primary key after reservation.
  for(const field of phase==='fresh'?['id','tenant','kind']:['tenant','kind']){
   for(const expr of [`${field}||char(0)||'suffix'`,`CAST(${field} AS BLOB)`]){
    db.exec(`UPDATE outbox SET ${field}=${expr} WHERE revision=1`);
    const before=rows();
    assert.deepEqual(reserveDelivery(db,check,event,'worker'),rejected,phase+': '+expr);
    assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected,phase+': '+expr);
    assert.equal(calls,priorCalls);
    assert.deepEqual(rows(),before);
    db.prepare(`UPDATE outbox SET ${field}=? WHERE revision=1`).run(event[field]);
    assert.deepEqual(rows(),valid);
   }
  }
  if(phase==='fresh')assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'reserved'});
  else if(phase==='reserved')assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
  else {
   assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'delivered'});
   assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
  }
 }
 assert.equal(calls,2);
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('byte-identical BLOB receipts cannot authorize finish or replay',t=>{
 const db=fixture(t);
 const rows=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT hex(id),typeof(id),hex(consumer),typeof(consumer),hex(receipt_digest),typeof(receipt_digest) FROM delivery_receipts ORDER BY id').all()];
 let calls=0;
 const check=()=>{calls++;return true};
 assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'reserved'});
 for(const phase of ['reserved','delivered']){
  const valid=rows(),prior=calls;
  db.exec("UPDATE delivery_receipts SET consumer=CAST(consumer AS BLOB) WHERE id='first'");
  const before=rows();
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),rejected);
  assert.equal(calls,prior);
  assert.deepEqual(rows(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  db.exec("UPDATE delivery_receipts SET consumer=CAST(consumer AS TEXT) WHERE id='first'");
  assert.deepEqual(rows(),valid);
  if(phase==='reserved')assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
 }
 const valid=rows();
 db.exec("UPDATE delivery_receipts SET receipt_digest=CAST(receipt_digest AS BLOB) WHERE id='first'");
 const before=rows();
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:false,reason:'receipt_conflict'});
 assert.equal(calls,2);
 assert.deepEqual(rows(),before);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
 db.exec("UPDATE delivery_receipts SET receipt_digest=CAST(receipt_digest AS TEXT) WHERE id='first'");
 assert.deepEqual(rows(),valid);
 assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,3);
});

test('completed receipt replay still requires fresh synchronous verification',async t=>{
 const db=fixture(t);
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
 const tables=()=>['outbox','delivery_receipts'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY id').all());
 const before=tables();
 let calls=0,thenReads=0;
 const refusals=[()=>false,()=>1,()=>({get then(){thenReads++;throw Error('unexpected then')}}),()=>Promise.resolve(true),()=>Promise.reject(Error('unavailable'))];
 for(const decide of refusals){
  const checked=e=>{calls++;assert.ok(Object.isFrozen(e));assert.deepEqual(e,{...event,consumer:'worker',digest});return decide()};
  assert.deepEqual(finishDelivery(db,checked,event,'worker',digest),{ok:false,reason:'unverified'});
  assert.deepEqual(tables(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }
 assert.throws(()=>finishDelivery(db,()=>{calls++;throw Error('verifier offline')},event,'worker',digest),/verifier offline/);
 assert.deepEqual(tables(),before);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
 assert.equal(calls,6);assert.equal(thenReads,0);
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'delivered'});
 assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(tables(),before);
});

test('delivery refuses cross-realm promises without reading their own then property',async t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 let reads=0;
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const expression of ['Promise.resolve(true)','Promise.reject(new Error("foreign rejection"))']){
   for(const shadow of [false,true]){
    const result=runInNewContext(expression);
    assert.equal(result instanceof Promise,false);
    if(shadow)Object.defineProperty(result,'then',{get(){reads++;throw Error('unexpected own then access')}});
    let calls=0;
    assert.deepEqual(finishDelivery(db,()=>{calls++;return result},event,consumer,digest),{ok:false,reason:'unverified'});
    assert.equal(calls,1);
    assert.deepEqual(snapshot(),before);
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
   }
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,0);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
});
