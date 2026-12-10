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

test('foreign-realm event records obey the explicit prototype boundary in every phase',t=>{
 const db=fixture(t);
 const foreign=runInNewContext('({id:"first",tenant:"t1",kind:"move",revision:1})');
 const neutral=runInNewContext('Object.freeze(Object.assign(Object.create(null),{id:"first",tenant:"t1",kind:"move",revision:1}))');
 assert.notEqual(Object.getPrototypeOf(foreign),Object.prototype);
 assert.equal(Object.getPrototypeOf(neutral),null);
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const noVerify=()=>{throw Error('unexpected verifier')};
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const refuse=()=>{
  const before=snapshot();
  for(const target of [noSQL,db]){
   assert.deepEqual(reserveDelivery(target,noVerify,foreign,'worker'),rejected);
   assert.deepEqual(finishDelivery(target,noVerify,foreign,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
 };
 assert.deepEqual(reserveDelivery(db,verify,{id:'second',tenant:'t2',kind:'move',revision:2},'other'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(reserveDelivery(db,verify,neutral,'worker'),{ok:true,state:'reserved'});
 refuse();
 const check=e=>{assert.deepEqual(e,{...event,consumer:'worker',digest});return true};
 assert.deepEqual(finishDelivery(db,check,neutral,'worker',digest),{ok:true,replayed:false});
 refuse();
 const completed=snapshot();
 assert.deepEqual(finishDelivery(db,check,neutral,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot(),completed);
});

test('foreign null-prototype records still require own enumerable data descriptors',t=>{
 const db=fixture(t);
 const {valid,invalid}=runInNewContext(`(()=>{
  const make=()=>Object.assign(Object.create(null),{id:'first',tenant:'t1',kind:'move',revision:1});
  const getter=Object.defineProperty(make(),'id',{get(){throw Error('unexpected getter')}});
  const hidden=Object.defineProperty(make(),'id',{enumerable:false});
  const symbol=Object.assign(make(),{[Symbol('extra')]:true});
  const proxy=new Proxy(make(),{get(){throw Error('unexpected get')},ownKeys(){throw Error('unexpected ownKeys')},getPrototypeOf(){throw Error('unexpected prototype')},getOwnPropertyDescriptor(){throw Error('unexpected descriptor')}});
  const revoked=Proxy.revocable(make(),{});revoked.revoke();
  return {valid:Object.freeze(make()),invalid:[getter,hidden,symbol,proxy,revoked.proxy]};
 })()`);
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const noVerify=()=>{throw Error('unexpected verifier')};
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const refuse=()=>{
  const before=snapshot();
  for(const input of invalid)for(const target of [noSQL,db]){
   assert.deepEqual(reserveDelivery(target,noVerify,input,'worker'),rejected);
   assert.deepEqual(finishDelivery(target,noVerify,input,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
 };
 assert.deepEqual(reserveDelivery(db,verify,{id:'second',tenant:'t2',kind:'move',revision:2},'other'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(reserveDelivery(db,verify,valid,'worker'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(finishDelivery(db,verify,valid,'worker',digest),{ok:true,replayed:false});
 refuse();
 const completed=snapshot();
 assert.deepEqual(finishDelivery(db,verify,valid,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot(),completed);
});

test('foreign null-prototype records reject invalid identity and revision values before SQL',t=>{
 const db=fixture(t);
 const make=runInNewContext('(fields)=>Object.freeze(Object.assign(Object.create(null),fields))');
 const invalid=[];
 for(const key of ['id','tenant','kind'])for(const value of ['', 'x\0y', '\uD800', '\uDC00', 'x'.repeat(129), 1, null, new String('first')])
  invalid.push(make({...event,[key]:value}));
 for(const revision of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,'1',1n,null])
  invalid.push(make({...event,revision}));
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const noVerify=()=>{throw Error('unexpected verifier')};
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const refuse=()=>{
  const before=snapshot();
  for(const input of invalid)for(const target of [noSQL,db]){
   assert.deepEqual(reserveDelivery(target,noVerify,input,'worker'),rejected);
   assert.deepEqual(finishDelivery(target,noVerify,input,'worker',digest),rejected);
  }
  assert.deepEqual(snapshot(),before);
 };
 const valid=make(event);
 assert.deepEqual(reserveDelivery(db,verify,{id:'second',tenant:'t2',kind:'move',revision:2},'other'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(reserveDelivery(db,verify,valid,'worker'),{ok:true,state:'reserved'});
 refuse();
 assert.deepEqual(finishDelivery(db,verify,valid,'worker',digest),{ok:true,replayed:false});
 refuse();
 const completed=snapshot();
 assert.deepEqual(finishDelivery(db,verify,valid,'worker',digest),{ok:true,replayed:true});
 assert.deepEqual(snapshot(),completed);
});
