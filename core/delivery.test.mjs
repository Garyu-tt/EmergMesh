import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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

test('query-only delivery cannot claim, complete or replay and can retry after writes are enabled',t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 let calls=0;
 const check=()=>{calls++;return true};
 function blocked(action){
  const before=snapshot(),count=calls;
  db.exec('PRAGMA query_only=ON');
  try{
   assert.throws(action,e=>e.code==='ERR_SQLITE_ERROR'&&(e.errcode&255)===8);
   assert.deepEqual(snapshot(),before);
   assert.equal(calls,count);
  }finally{db.exec('PRAGMA query_only=OFF')}
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
 }
 blocked(()=>reserveDelivery(db,check,event,consumer));
 assert.deepEqual(reserveDelivery(db,check,event,consumer),{ok:true,state:'reserved'});
 blocked(()=>reserveDelivery(db,check,event,consumer));
 blocked(()=>finishDelivery(db,check,event,consumer,digest));
 assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:false});
 blocked(()=>reserveDelivery(db,check,event,consumer));
 blocked(()=>finishDelivery(db,check,event,consumer,digest));
 assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:true});
 assert.equal(calls,2);
 assert.deepEqual(db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all().map(x=>[x.id,x.delivered]),[['first',1],['second',0]]);
});

test('read-only database refuses new delivery writes and permits writable retry',()=>{
 const dir=mkdtempSync(join(tmpdir(),'delivery-ro-')),path=join(dir,'delivery.sqlite');
 let db;
 const open=(readOnly=false)=>db=new DatabaseSync(path,{readOnly});
 const close=()=>{db.close();db=undefined};
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const check=()=>true,consumer='worker';
 const readonly=e=>e.code==='ERR_SQLITE_ERROR'&&(e.errcode&255)===8;
 try{
  open();
  db.exec("CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)");
  db.exec(deliverySql);
  db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  const unclaimed=snapshot();close();
  open(true);
  assert.throws(()=>reserveDelivery(db,check,event,consumer),readonly);
  assert.deepEqual(snapshot(),unclaimed);
  db.exec('BEGIN; ROLLBACK');close();
  open();assert.deepEqual(snapshot(),unclaimed);
  assert.deepEqual(reserveDelivery(db,check,event,consumer),{ok:true,state:'reserved'});
  const pending=snapshot();close();
  open(true);
  assert.throws(()=>finishDelivery(db,check,event,consumer,digest),readonly);
  assert.deepEqual(snapshot(),pending);
  db.exec('BEGIN; ROLLBACK');close();
  open();assert.deepEqual(snapshot(),pending);
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:false});
  const completed=snapshot();close();
  open();assert.deepEqual(snapshot(),completed);
  assert.deepEqual(finishDelivery(db,check,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(snapshot(),completed);
  assert.deepEqual(db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all().map(x=>[x.id,x.delivered]),[['first',1],['second',0]]);
  assert.deepEqual(db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts').all().map(x=>[x.id,x.consumer,x.receipt_digest]),[['first',consumer,digest]]);
 }finally{try{if(db)close()}finally{rmSync(dir,{recursive:true,force:true})}}
});
