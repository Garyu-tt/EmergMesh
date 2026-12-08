import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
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

test('receipt verification owns the write lock and releases it on refusal or completion',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-delivery-lock-'));
 const path=join(dir,'fixture.sqlite');
 let first,second;
 try{
  first=new DatabaseSync(path);
  first.exec('PRAGMA journal_mode=WAL; CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  first.exec(deliverySql);
  first.prepare('INSERT INTO outbox VALUES (?,?,?,?,0)').run(event.id,event.tenant,event.kind,event.revision);
  second=new DatabaseSync(path);
  second.exec('PRAGMA busy_timeout=0');
  assert.deepEqual(reserveDelivery(first,verify,event,'worker'),{ok:true,state:'reserved'});
  const rows=db=>[db.prepare('SELECT receipt_digest FROM delivery_receipts').get().receipt_digest,db.prepare('SELECT delivered FROM outbox').get().delivered];
  let calls=0;
  for(const decision of [false,true]){
   const result=finishDelivery(first,e=>{
    calls++;
    assert.deepEqual(e,{...event,consumer:'worker',digest});
    assert.deepEqual(rows(second),[null,0]);
    assert.throws(()=>finishDelivery(second,()=>{throw Error('unexpected second verifier')},event,'worker',digest),/locked/i);
    return decision;
   },event,'worker',digest);
   assert.deepEqual(result,decision?{ok:true,replayed:false}:{ok:false,reason:'unverified'});
   assert.deepEqual(rows(second),decision?[digest,1]:[null,0]);
   assert.deepEqual(reserveDelivery(second,verify,event,'worker'),{ok:true,state:decision?'delivered':'reconcile'});
  }
  assert.equal(calls,2);
  assert.deepEqual(finishDelivery(second,verify,event,'worker',digest),{ok:true,replayed:true});
  assert.deepEqual(rows(first),[digest,1]);
 }finally{
  try{second?.close()}finally{try{first?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});
