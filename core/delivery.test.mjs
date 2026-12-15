import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';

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

// A reservation check must not replace a pending claim or resurrect a completed
// one. Exercise both serialized orders and a genuine cross-thread race.
for(const consumer of ['worker','other'])for(const order of ['reserve-first','finish-first','race']){
 test(`reservation versus receipt completion: ${consumer} ${order}`,{timeout:15000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'delivery-race-'));
  const path=join(dir,'control.sqlite');
  let db,worker,timer;
  try{
   db=new DatabaseSync(path);
   db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
   db.exec("CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)");
   db.exec(deliverySql);
   db.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
   assert.deepEqual(reserveDelivery(db,verify,event,'worker'),{ok:true,state:'reserved'});
   let calls=0,finished;
   const finish=()=>{
    finished=finishDelivery(db,e=>{calls++;assert.deepEqual(e,{...event,consumer:'worker',digest});return true},event,'worker',digest);
   };
   worker=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');
    (async()=>{
     const {reserveDelivery}=await import(workerData.module);
     const db=new DatabaseSync(workerData.path);
     db.exec('PRAGMA busy_timeout=5000');
     parentPort.once('message',()=>{
      try{parentPort.postMessage(reserveDelivery(db,()=>{throw Error('unexpected verifier')},workerData.event,workerData.consumer))}
      finally{db.close();parentPort.close()}
     });
     parentPort.postMessage('ready');
    })().catch(e=>{throw e});
   `,{eval:true,workerData:{module:new URL('./delivery.mjs',import.meta.url).href,path,event,consumer}});
   const reservation=await new Promise((resolve,reject)=>{
    timer=setTimeout(()=>reject(Error('reservation worker timed out')),10000);
    let ready=false,result;
    worker.on('message',message=>{
     try{
      if(message==='ready'){
       assert.equal(ready,false);ready=true;
       if(order==='finish-first')finish();
       worker.postMessage('go');
       if(order==='race')finish();
      }else{assert.equal(ready,true);assert.equal(result,undefined);result=message}
     }catch(e){reject(e)}
    });
    worker.once('error',reject);
    worker.once('exit',code=>{
     if(code!==0||!ready||result===undefined)reject(Error('reservation worker failed: '+code));
     else resolve(result);
    });
   });
   if(order==='reserve-first')finish();
   assert.deepEqual(finished,{ok:true,replayed:false});
   assert.equal(calls,1);
   assert.equal(reservation.ok,true);
   if(order==='race')assert.ok(['reconcile','delivered'].includes(reservation.state));
   else assert.equal(reservation.state,order==='reserve-first'?'reconcile':'delivered');
   db.close();db=new DatabaseSync(path);
   assert.deepEqual(db.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts ORDER BY id').all().map(r=>[r.id,r.consumer,r.receipt_digest]),[['first','worker',digest]]);
   assert.deepEqual(db.prepare('SELECT id,delivered FROM outbox ORDER BY id').all().map(r=>[r.id,r.delivered]),[['first',1],['second',0]]);
   assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'delivered'});
   assert.deepEqual(finishDelivery(db,verify,event,'worker',digest),{ok:true,replayed:true});
  }finally{
   clearTimeout(timer);
   try{if(worker)await worker.terminate()}finally{if(db?.isOpen)db.close();rmSync(dir,{recursive:true,force:true})}
  }
 });
}
