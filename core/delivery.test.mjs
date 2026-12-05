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
 const proxy=new Proxy(event,{get(){reads++;throw Error('unexpected get')},ownKeys(){reads++;throw Error('unexpected ownKeys')},getPrototypeOf(){reads++;throw Error('unexpected getPrototypeOf')},getOwnPropertyDescriptor(){reads++;throw Error('unexpected descriptor')}});
 const hidden=Object.defineProperty({...event},'id',{enumerable:false});
 const symbol={...event,[Symbol('extra')]:true};
 const revoked=Proxy.revocable(event,{});revoked.revoke();
 return {records:[null,[],Object.create(event),{...event,extra:1},{...event,revision:0},{...event,tenant:''},{...event,id:'x'.repeat(129)},accessor,proxy,hidden,symbol,revoked.proxy],reads:()=>reads};
}

test('malformed delivery records are rejected before any SQL or caller getter',()=>{
 const {records,reads}=invalidRecords();
 let sqlAccesses=0,verifierCalls=0;
 const noSQL=new Proxy({}, {get(){sqlAccesses++;throw Error('unexpected SQL access')}});
 const never=()=>{verifierCalls++;throw Error('unexpected verifier')};
 for(const input of records){
  assert.deepEqual(reserveDelivery(noSQL,never,input,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,never,input,'worker',digest),rejected);
 }
 assert.equal(sqlAccesses,0);
 assert.equal(verifierCalls,0);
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

test('delivery identities reject lossy SQLite text before SQL and preserve valid Unicode',t=>{
 let sqlAccesses=0,unexpectedVerifications=0;
 const noSQL=new Proxy({}, {get(){sqlAccesses++;throw Error('unexpected SQL access')}});
 const never=()=>{unexpectedVerifications++;throw Error('unexpected verifier')};
 for(const bad of ['a\0b','\ud800','\udc00','x'.repeat(129),'😀'.repeat(65)]){
  for(const key of ['id','tenant','kind']){
   const malformed={...event,[key]:bad};
   assert.deepEqual(reserveDelivery(noSQL,never,malformed,'worker'),rejected);
   assert.deepEqual(finishDelivery(noSQL,never,malformed,'worker',digest),rejected);
  }
  assert.deepEqual(reserveDelivery(noSQL,never,event,bad),rejected);
  assert.deepEqual(finishDelivery(noSQL,never,event,bad,digest),rejected);
 }
 assert.equal(sqlAccesses,0);
 assert.equal(unexpectedVerifications,0);
 const db=fixture(t),id='😀'.repeat(64),consumer='é'.repeat(128);
 const unicode={id,tenant:'租户',kind:'move',revision:3};
 db.prepare('INSERT INTO outbox (id,tenant,kind,revision) VALUES (?,?,?,?)').run(id,unicode.tenant,unicode.kind,unicode.revision);
 assert.deepEqual(reserveDelivery(db,verify,unicode,consumer),{ok:true,state:'reserved'});
 const seen=[];
 const check=e=>{seen.push(e);return true};
 assert.deepEqual(finishDelivery(db,check,unicode,consumer,digest),{ok:true,replayed:false});
 assert.deepEqual(seen,[{...unicode,consumer,digest}]);
 assert.deepEqual({...db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts').get()},{id,consumer,receipt_digest:digest});
 assert.deepEqual(finishDelivery(db,check,unicode,consumer,digest),{ok:true,replayed:true});
 assert.deepEqual(seen,[{...unicode,consumer,digest},{...unicode,consumer,digest}]);
});
