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

test('delivery requires synchronous true for completion and replay',async t=>{
 const db=fixture(t),consumer='worker';
 let thenReads=0;
 const thenable={get then(){thenReads++;throw Error('unexpected then access')}};
 const callbacks=[()=>false,()=>1,()=>thenable,()=>Promise.resolve(true),()=>Promise.reject(Error('synthetic verifier rejection'))];
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const callback of callbacks){
   let calls=0;
   assert.deepEqual(finishDelivery(db,()=>{calls++;return callback()},event,consumer,digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  // Allow rejected promises to reach the unhandled-rejection checkpoint.
  // node:test fails the test if a rejection escapes the synchronous verifier.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(thenReads,0);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
});

test('delivery refuses native promises without reading their shadowed then',async t=>{
 const db=fixture(t),consumer='worker';
 const snapshot=()=>({outbox:db.prepare('SELECT * FROM outbox ORDER BY id').all(),receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()});
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 let thenReads=0;
 for(const replayed of [false,true]){
  const before=snapshot();
  for(const reject of [false,true]){
   let calls=0;
   assert.deepEqual(finishDelivery(db,()=>{
    calls++;
    const promise=reject?Promise.reject(Error('synthetic verifier rejection')):Promise.resolve(true);
    Object.defineProperty(promise,'then',{get(){thenReads++;throw Error('unexpected then access')}});
    return promise;
   },event,consumer,digest),{ok:false,reason:'unverified'});
   assert.equal(calls,1);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(thenReads,0);
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed});
 }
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

// Intrinsic Promise.prototype.then can still consult the constructor/species.
// Fail closed and preserve the pending or completed receipt even if that throws.
for(const completed of [false,true]){
 test(`promise constructor failure preserves ${completed?'completed':'pending'} delivery`,t=>{
  const db=fixture(t);
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();
  for(const kind of ['constructor','species']){
   const fault=Error(kind);
   const promise=Promise.resolve(true);
   if(kind==='constructor')Object.defineProperty(promise,'constructor',{get(){throw fault}});
   else Object.defineProperty(promise,'constructor',{value:{get [Symbol.species](){throw fault}}});
   // Fulfilled promises isolate the synchronous failure from unhandled rejection policy.
   assert.throws(()=>finishDelivery(db,()=>promise,event,'worker',digest),e=>e===fault);
   assert.deepEqual(snapshot(),before);
   db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed});
  assert.deepEqual(db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all().map(r=>[r.id,r.delivered]),[['first',1],['second',0]]);
  assert.deepEqual(db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts').get(),Object.assign(Object.create(null),{consumer:'worker',receipt_digest:digest}));
 });
}


// A verifier must not acquire a second write transaction on the same connection.
for(const completed of [false,true])for(const nested of ['reserve','finish']){
 test(`reentrant ${nested} cannot change another tenant during ${completed?'replay':'completion'}`,t=>{
  const db=fixture(t),other={id:'second',tenant:'t2',kind:'move',revision:2};
  const consumer='worker',otherConsumer='other-worker',otherDigest='b'.repeat(64);
  assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
  if(nested==='finish')assert.deepEqual(reserveDelivery(db,verify,other,otherConsumer),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();let innerCalls=0,outerCalls=0;
  const inner=()=>{innerCalls++;return true};
  const attempt=()=>nested==='reserve'?reserveDelivery(db,inner,other,otherConsumer):finishDelivery(db,inner,other,otherConsumer,otherDigest);
  const nestedError=/cannot start a transaction within a transaction/i;
  assert.throws(()=>finishDelivery(db,()=>{outerCalls++;return attempt()},event,consumer,digest),nestedError);
  assert.equal(outerCalls,1);assert.equal(innerCalls,0);
  assert.deepEqual(snapshot(),before);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
  // A caught BEGIN failure must not roll back the outer transaction either.
  assert.deepEqual(finishDelivery(db,()=>{
   outerCalls++;assert.throws(attempt,nestedError);
   assert.equal(db.isTransaction,true);
   assert.deepEqual(snapshot(),before);
   return true;
  },event,consumer,digest),{ok:true,replayed:completed});
  assert.equal(outerCalls,2);assert.equal(innerCalls,0);
  assert.equal(db.isTransaction,false);
  const after=snapshot();
  assert.deepEqual(after[0][1],before[0][1]);
  assert.deepEqual(after[1].filter(r=>r.id===other.id),before[1].filter(r=>r.id===other.id));
  if(nested==='reserve')assert.deepEqual(reserveDelivery(db,verify,other,otherConsumer),{ok:true,state:'reserved'});
  assert.deepEqual(finishDelivery(db,verify,other,otherConsumer,otherDigest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 });
}

// Malformed nested requests must be refused without acquiring or releasing the outer transaction.
for(const completed of [false,true])for(const outerAllows of [false,true]){
 test(`malformed nested delivery preserves ${completed?'completed':'pending'} outer transaction (${outerAllows?'allow':'refuse'})`,t=>{
  const db=fixture(t),other={id:'second',tenant:'t2',kind:'move',revision:2},otherDigest='b'.repeat(64);
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();let calls=0,traps=0;
  const inner=()=>{calls++;return true};
  const invalid=new Proxy(other,{ownKeys(){traps++;throw Error('unexpected reflection')}});
  const attempts=[()=>reserveDelivery(db,inner,invalid,'other-worker'),()=>finishDelivery(db,inner,invalid,'other-worker',otherDigest),()=>reserveDelivery(db,inner,other,''),()=>finishDelivery(db,inner,other,'',otherDigest),()=>finishDelivery(db,inner,other,'other-worker','invalid')];
  assert.deepEqual(finishDelivery(db,()=>{
   for(const attempt of attempts){assert.deepEqual(attempt(),rejected);assert.equal(db.isTransaction,true);assert.deepEqual(snapshot(),before);}
   return outerAllows;
  },event,'worker',digest),outerAllows?{ok:true,replayed:completed}:{ok:false,reason:'unverified'});
  assert.equal(calls,0);assert.equal(traps,0);assert.equal(db.isTransaction,false);
  const after=snapshot();assert.deepEqual(after[0][1],before[0][1]);assert.deepEqual(after[1][1],before[1][1]);
  if(!outerAllows)assert.deepEqual(after,before);
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed||outerAllows});
  assert.deepEqual(finishDelivery(db,verify,other,'other-worker',otherDigest),{ok:true,replayed:false});
 });
}

{
const event={id:'first',tenant:'t1',kind:'move',revision:1},other={id:'second',tenant:'t2',kind:'move',revision:2};
const digest='a'.repeat(64),otherDigest='b'.repeat(64),verify=()=>true,rejected={ok:false,reason:'rejected'};
for(const completed of [false,true])for(const allow of [false,true]){
 test(`nested descriptor and verifier refusal (${completed},${allow})`,t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  db.exec(deliverySql);db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,verify,other,'other-worker'),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();let reads=0,calls=0;
  const inner=()=>{calls++;return true};
  const accessor={...other,get id(){reads++;return other.id}};
  const hidden=Object.defineProperty({...other},'id',{enumerable:false});
  const invalidVerifier={get call(){reads++;throw Error('unexpected call lookup')}};
  assert.deepEqual(finishDelivery(db,()=>{
   for(const [record,verifier] of [[accessor,inner],[hidden,inner],[other,invalidVerifier]]){
    assert.deepEqual(reserveDelivery(db,verifier,record,'other-worker'),rejected);
    assert.deepEqual(finishDelivery(db,verifier,record,'other-worker',otherDigest),rejected);
    assert.equal(db.isTransaction,true);assert.deepEqual(snapshot(),before);
   }
   return allow;
  },event,'worker',digest),allow?{ok:true,replayed:completed}:{ok:false,reason:'unverified'});
  assert.equal(reads,0);assert.equal(calls,0);assert.equal(db.isTransaction,false);
  const after=snapshot();
  assert.deepEqual(after[0],before[0].map(row=>Object.assign(Object.create(null),row,row.id===event.id?{delivered:Number(completed||allow)}:{})));
  assert.deepEqual(after[1],before[1].map(row=>Object.assign(Object.create(null),row,row.id===event.id?{receipt_digest:completed||allow?digest:null}:{})));
  assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:completed||allow});
  assert.deepEqual(finishDelivery(db,verify,other,'other-worker',otherDigest),{ok:true,replayed:false});
 });
}
}

{
const first={id:'first',tenant:'t1',kind:'move',revision:1},second={id:'second',tenant:'t2',kind:'move',revision:2};
const d1='a'.repeat(64),d2='b'.repeat(64),yes=()=>true;
for(const completed of [false,true])for(const allow of [false,true]){
 test(`nested malformed event shape preserves transaction (${completed},${allow})`,t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  db.exec(deliverySql);db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  assert.deepEqual(reserveDelivery(db,yes,first,'w1'),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(db,yes,second,'w2'),{ok:true,state:'reserved'});
  if(completed)assert.deepEqual(finishDelivery(db,yes,first,'w1',d1),{ok:true,replayed:false});
  const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
  const before=snapshot();let calls=0,coercions=0;
  const inner=()=>{calls++;return true};
  const bad=[{...second,[Symbol('extra')]:1},Object.assign(Object.create({}),second),{...second,revision:0},{...second,revision:1.5},{...second,revision:Number.MAX_SAFE_INTEGER+1},{...second,revision:{valueOf(){coercions++;return 2}}}];
  assert.deepEqual(finishDelivery(db,()=>{
   for(const event of bad){
    assert.deepEqual(reserveDelivery(db,inner,event,'w2'),{ok:false,reason:'rejected'});
    assert.deepEqual(finishDelivery(db,inner,event,'w2',d2),{ok:false,reason:'rejected'});
    assert.equal(db.isTransaction,true);assert.deepEqual(snapshot(),before);
   }
   return allow;
  },first,'w1',d1),allow?{ok:true,replayed:completed}:{ok:false,reason:'unverified'});
  assert.equal(calls,0);assert.equal(coercions,0);assert.equal(db.isTransaction,false);
  const after=snapshot();
  assert.deepEqual(after[0],before[0].map(row=>Object.assign(Object.create(null),row,row.id===first.id?{delivered:Number(completed||allow)}:{})));
  assert.deepEqual(after[1],before[1].map(row=>Object.assign(Object.create(null),row,row.id===first.id?{receipt_digest:completed||allow?d1:null}:{})));
  assert.deepEqual(finishDelivery(db,yes,first,'w1',d1),{ok:true,replayed:completed||allow});
  assert.deepEqual(finishDelivery(db,yes,second,'w2',d2),{ok:true,replayed:false});
 });
}
}
