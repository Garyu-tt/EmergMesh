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

test('delivery event and claimant identities remain case-sensitive',t=>{
 const db=fixture(t);
 const upper={...event,id:'FIRST',revision:3};
 db.prepare('INSERT INTO outbox VALUES (?,?,?,?,0)').run(upper.id,upper.tenant,upper.kind,upper.revision);
 const wrong=[{...event,id:upper.id},{...event,tenant:'T1'},{...event,kind:'Move'},{...upper,id:event.id}];
 const never=()=>{throw Error('unexpected verifier')};
 for(const e of wrong)assert.deepEqual(reserveDelivery(db,never,e,'Worker'),rejected);
 assert.equal(db.prepare('SELECT count(*) n FROM delivery_receipts').get().n,0);
 assert.deepEqual(reserveDelivery(db,verify,event,'Worker'),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,upper,'worker'),{ok:true,state:'reserved'});
 const snapshot=()=>db.prepare('SELECT o.id,o.delivered,r.consumer,r.receipt_digest FROM outbox o LEFT JOIN delivery_receipts r ON r.id=o.id ORDER BY o.revision').all().map(r=>({...r}));
 const reserved=[{id:'first',delivered:0,consumer:'Worker',receipt_digest:null},
  {id:'second',delivered:0,consumer:null,receipt_digest:null},
  {id:'FIRST',delivered:0,consumer:'worker',receipt_digest:null}];
 for(const e of wrong)assert.deepEqual(finishDelivery(db,never,e,'Worker',digest),rejected);
 assert.deepEqual(finishDelivery(db,never,event,'worker',digest),rejected);
 assert.deepEqual(finishDelivery(db,never,upper,'Worker',digest),rejected);
 assert.deepEqual(snapshot(),reserved);
 const otherDigest='b'.repeat(64);
 let calls=0;
 const exact=(expected,consumer,d)=>e=>{calls++;assert.deepEqual(e,{...expected,consumer,digest:d});return true};
 assert.deepEqual(finishDelivery(db,exact(event,'Worker',digest),event,'Worker',digest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,exact(upper,'worker',otherDigest),upper,'worker',otherDigest),{ok:true,replayed:false});
 assert.deepEqual(finishDelivery(db,never,event,'worker',digest),rejected);
 assert.deepEqual(finishDelivery(db,never,upper,'Worker',otherDigest),rejected);
 assert.equal(calls,2);
 assert.deepEqual(snapshot(),[{...reserved[0],delivered:1,receipt_digest:digest},reserved[1],{...reserved[2],delivered:1,receipt_digest:otherDigest}]);
});
