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

test('R06 WAL reader sees either pending or completed delivery, never mixed evidence',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-delivery-snapshot-'));
 const path=join(dir,'fixture.sqlite');
 const event={id:'first',tenant:'t1',kind:'move',revision:1};
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 const digest='a'.repeat(64),verify=()=>true;
 let db,reader,observer;
 const snapshot=conn=>conn.prepare('SELECT o.id,o.tenant,o.kind,o.revision,o.delivered,r.consumer,r.receipt_digest FROM outbox o JOIN delivery_receipts r ON o.id=r.id ORDER BY o.id').all().map(row=>({...row}));
 const pending=[{...event,delivered:0,consumer:'worker',receipt_digest:null},{...second,delivered:0,consumer:'other',receipt_digest:null}];
 const complete=[{...pending[0],delivered:1,receipt_digest:digest},pending[1]];
 try{
  db=new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  db.exec(deliverySql);
  db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,second,'other'),{ok:true,state:'reserved'});
  reader=new DatabaseSync(path,{readOnly:true});
  observer=new DatabaseSync(path,{readOnly:true});
  let writes=0;
  db.function('observe_pending',()=>{writes++;assert.deepEqual(snapshot(observer),pending);return 0});
  db.exec('CREATE TEMP TRIGGER observe_receipt AFTER UPDATE ON delivery_receipts BEGIN SELECT observe_pending(); END; CREATE TEMP TRIGGER observe_outbox AFTER UPDATE ON outbox BEGIN SELECT observe_pending(); END;');
  reader.exec('BEGIN');
  assert.deepEqual(snapshot(reader),pending);
  let calls=0;
  const check=()=>{calls++;assert.deepEqual(snapshot(reader),pending);return true};
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:false});
  assert.equal(calls,1);
  assert.equal(writes,2);
  assert.deepEqual(snapshot(observer),complete);
  assert.deepEqual(snapshot(db),complete);
  assert.deepEqual(snapshot(reader),pending);
  reader.exec('COMMIT; BEGIN');
  assert.deepEqual(snapshot(reader),complete);
  assert.deepEqual(finishDelivery(db,()=>false,event,'worker',digest),{ok:false,reason:'unverified'});
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
  assert.deepEqual(snapshot(db),complete);
  assert.deepEqual(snapshot(reader),complete);
  assert.equal(writes,2);
  reader.exec('COMMIT');
 }finally{
  try{observer?.close()}finally{try{reader?.close()}finally{try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}}
 }
});
