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

test('delivery revisions are positive safe integers without coercion in every phase',t=>{
 const db=fixture(t),max=Number.MAX_SAFE_INTEGER;
 db.prepare('UPDATE outbox SET revision=? WHERE id=?').run(max,'first');
 const e={...event,revision:max};
 let coerced=0;
 const valueOf=()=>{coerced++;return max};
 const invalid=[undefined,null,false,true,'9007199254740991',BigInt(max),Object(max),{valueOf},NaN,Infinity,-Infinity,-1,-0,0,1.5,max+1];
 const failVerify=()=>{throw Error('unexpected verifier')};
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const refuse=()=>{
  const before=snapshot();
  for(const revision of invalid)for(const target of [noSQL,db]){
   const bad={...e,revision};
   assert.deepEqual(reserveDelivery(target,failVerify,bad,'worker'),rejected);
   assert.deepEqual(finishDelivery(target,failVerify,bad,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
  assert.equal(coerced,0);
 };
 refuse();
 assert.deepEqual(reserveDelivery(db,verify,e,'worker'),{ok:true,state:'reserved'});
 refuse();
 const check=evidence=>{assert.equal(evidence.revision,max);return true};
 assert.deepEqual(finishDelivery(db,check,e,'worker',digest),{ok:true,replayed:false});
 refuse();
 assert.deepEqual(finishDelivery(db,check,e,'worker',digest),{ok:true,replayed:true});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});

test('all delivery fields require enumerable own data descriptors in every phase',t=>{
 const db=fixture(t);
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const failVerify=()=>{throw Error('unexpected verifier')};
 let reads=0;
 const bad=[];
 for(const key of Object.keys(event)){
  for(const proto of [null,Object.prototype]){
   for(const descriptor of [
    {enumerable:true,get(){reads++;return event[key]}},
    {enumerable:true,set(_value){reads++}},
    {enumerable:false,value:event[key]}
   ]){
    const record=Object.assign(Object.create(proto),event);
    Object.defineProperty(record,key,descriptor);
    bad.push(record);
   }
   const missing=Object.assign(Object.create(proto),event);
   delete missing[key];bad.push(missing);
  }
 }
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const refuse=()=>{
  const before=snapshot();
  for(const record of bad)for(const target of [noSQL,db]){
   assert.deepEqual(reserveDelivery(target,failVerify,record,'worker'),rejected);
   assert.deepEqual(finishDelivery(target,failVerify,record,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
  assert.equal(reads,0);
 };
 const valid=Object.freeze(Object.assign(Object.create(null),{revision:1,kind:'move',tenant:'t1',id:'first'}));
 refuse();
 assert.deepEqual(reserveDelivery(db,verify,valid,'worker'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(finishDelivery(db,verify,valid,'worker',digest),{ok:true,replayed:false});
 refuse();
 assert.deepEqual(finishDelivery(db,verify,valid,'worker',digest),{ok:true,replayed:true});
 assert.equal(db.prepare("SELECT delivered FROM outbox WHERE id='second'").get().delivered,0);
});
