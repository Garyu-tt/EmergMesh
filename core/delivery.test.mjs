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


test('canonically equivalent Unicode delivery identities remain distinct',t=>{
 const db=fixture(t);
 const composed='\u00e9',decomposed='e\u0301';
 assert.notEqual(composed,decomposed);
 assert.equal(decomposed.normalize('NFC'),composed);
 const events=[
  {id:'id-'+composed,tenant:'tenant-'+composed,kind:'kind-'+composed,revision:3},
  {id:'id-'+decomposed,tenant:'tenant-'+decomposed,kind:'kind-'+decomposed,revision:4},
 ];
 const consumers=[`worker-${composed}`,`worker-${decomposed}`];
 const digests=['b'.repeat(64),'c'.repeat(64)];
 const insert=db.prepare('INSERT INTO outbox (id,tenant,kind,revision) VALUES (?,?,?,?)');
 for(const e of events)insert.run(e.id,e.tenant,e.kind,e.revision);
 const seen=[];
 const check=e=>{seen.push(e);return true};
 const receipts=()=>events.map(e=>{
  const row=db.prepare('SELECT o.delivered,r.consumer,r.receipt_digest FROM outbox o LEFT JOIN delivery_receipts r ON o.id=r.id WHERE o.id=?').get(e.id);
  return [row.delivered,row.consumer,row.receipt_digest];
 });
 for(const [i,e] of events.entries()){
  const other=events[1-i];
  for(const key of ['id','tenant','kind']){
   assert.deepEqual(reserveDelivery(db,check,{...e,[key]:other[key]},consumers[i]),rejected);
  }
 }
 assert.deepEqual(receipts(),[[0,null,null],[0,null,null]]);
 for(const [i,e] of events.entries())assert.deepEqual(reserveDelivery(db,check,e,consumers[i]),{ok:true,state:'reserved'});
 const pending=consumers.map(c=>[0,c,null]);
 assert.deepEqual(receipts(),pending);
 for(const [i,e] of events.entries()){
  const other=events[1-i];
  for(const key of ['id','tenant','kind'])assert.deepEqual(finishDelivery(db,check,{...e,[key]:other[key]},consumers[i],digests[i]),rejected);
  assert.deepEqual(finishDelivery(db,check,e,consumers[1-i],digests[i]),rejected);
 }
 assert.deepEqual(seen,[]);
 assert.deepEqual(receipts(),pending);
 for(const [i,e] of events.entries()){
  assert.deepEqual(finishDelivery(db,check,e,consumers[i],digests[i]),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,check,e,consumers[i],digests[i]),{ok:true,replayed:true});
 }
 assert.deepEqual(seen,events.flatMap((e,i)=>Array.from({length:2},()=>({...e,consumer:consumers[i],digest:digests[i]}))));
 assert.deepEqual(receipts(),consumers.map((c,i)=>[1,c,digests[i]]));
 assert.equal(db.prepare("SELECT sum(delivered) AS n FROM outbox WHERE id IN ('first','second')").get().n,0);
});
