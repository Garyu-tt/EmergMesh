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


test('invalid receipt digest and verifier arguments are refused before SQL or verification',t=>{
 let accesses=0,calls=0,coercions=0;
 const noSQL=new Proxy({}, {get(){accesses++;throw Error('unexpected SQL access')}});
 const check=()=>{calls++;return true};
 const boxed={toString(){coercions++;return digest}};
 const invalidDigests=[null,undefined,0,boxed,new String(digest),'a'.repeat(63),'a'.repeat(65),
  'A'.repeat(64),'g'.repeat(64),'a'.repeat(63)+'\n','a'.repeat(63)+'\0'];
 for(const bad of invalidDigests)assert.deepEqual(finishDelivery(noSQL,check,event,'worker',bad),rejected);
 for(const bad of [null,undefined,true,{},'verify']){
  assert.deepEqual(reserveDelivery(noSQL,bad,event,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,bad,event,'worker',digest),rejected);
 }
 assert.deepEqual([accesses,calls,coercions],[0,0,0]);
 const db=fixture(t);
 assert.deepEqual(reserveDelivery(db,check,event,'worker'),{ok:true,state:'reserved'});
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 for(const completed of [false,true]){
  const before=snapshot(),priorCalls=calls;
  for(const bad of invalidDigests)assert.deepEqual(finishDelivery(db,check,event,'worker',bad),rejected);
  assert.deepEqual(snapshot(),before);
  assert.equal(calls,priorCalls);
  assert.equal(coercions,0);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(finishDelivery(db,check,event,'worker',digest),{ok:true,replayed:completed});
  assert.equal(calls,priorCalls+1);
 }
});

// Different operations must serialize against the same durable claim, even
// when the reserve caller is not the owner. No transport is involved.
test('independent reserve and finish workers preserve one durable receipt',async t=>{
 const {Worker}=await import('node:worker_threads');
 const {once}=await import('node:events');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'emergmesh-mixed-delivery-'));
 try {
  for(const journal of ['DELETE','WAL'])for(const claimed of [false,true]){
   const path=join(root,`${journal}-${claimed}.sqlite`);
   const db=new DatabaseSync(path);
   const workers=[];
   const consumer='worker',reserver=claimed?'other':consumer;
   try {
    assert.equal(db.prepare(`PRAGMA journal_mode=${journal}`).get().journal_mode,journal.toLowerCase());
    db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
    db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
    if(claimed)assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
    const start=new SharedArrayBuffer(4);
    const code=`const {parentPort,workerData:d}=require('node:worker_threads');
     (async()=>{
      const {DatabaseSync}=await import('node:sqlite');
      const {reserveDelivery,finishDelivery}=await import(d.module);
      const db=new DatabaseSync(d.path);
      let calls=0,result;
      try {
       db.exec('PRAGMA busy_timeout=5000');
       parentPort.postMessage('ready');
       if(Atomics.wait(new Int32Array(d.start),0,0,10000)==='timed-out')throw Error('start timeout');
       const verify=()=>{calls++;return true};
       result=d.mode==='reserve'?reserveDelivery(db,verify,d.event,d.consumer):finishDelivery(db,verify,d.event,d.consumer,d.digest);
      }finally{db.close()}
      parentPort.postMessage({result,calls});
     })().catch(error=>{throw error});`;
    for(const [mode,identity] of [['reserve',reserver],['finish',consumer]]){
     workers.push(new Worker(code,{eval:true,workerData:{mode,consumer:identity,path,start,event,digest,module:new URL('./delivery.mjs',import.meta.url).href}}));
    }
    const ready=await Promise.all(workers.map(w=>once(w,'message')));
    assert.deepEqual(ready,[['ready'],['ready']]);
    const results=Promise.all(workers.map(w=>once(w,'message')));
    Atomics.store(new Int32Array(start),0,1);
    Atomics.notify(new Int32Array(start),0);
    const [[reserve],[finish]]=await results;
    assert.equal(reserve.calls,0);
    const committed=finish.result.ok;
    if(claimed){
     assert.ok(['reconcile','delivered'].includes(reserve.result.state));
     assert.equal(reserve.result.ok,true);
     assert.equal(committed,true);
    }else assert.deepEqual(reserve.result,{ok:true,state:'reserved'});
    assert.deepEqual(finish.result,committed?{ok:true,replayed:false}:rejected);
    assert.equal(finish.calls,committed?1:0);
    const rows=()=>db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts ORDER BY id').all().map(r=>({...r}));
    assert.deepEqual(rows(),[{id:event.id,consumer,receipt_digest:committed?digest:null}]);
    assert.deepEqual(db.prepare('SELECT delivered FROM outbox ORDER BY revision').all().map(r=>r.delivered),[Number(committed),0]);
    assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:committed});
    assert.deepEqual(rows(),[{id:event.id,consumer,receipt_digest:digest}]);
    assert.deepEqual(reserveDelivery(db,verify,event,reserver),{ok:true,state:'delivered'});
    assert.deepEqual(db.prepare('SELECT delivered FROM outbox ORDER BY revision').all().map(r=>r.delivered),[1,0]);
   }finally{
    await Promise.all(workers.map(w=>w.terminate()));
    db.close();
   }
  }
 }finally{rmSync(root,{recursive:true,force:true})}
});
