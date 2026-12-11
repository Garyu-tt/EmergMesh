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

// readOnly:true is not PRAGMA query_only. A read-only connection may enter
// BEGIN IMMEDIATE; prove both durable tables remain unchanged and distinguish
// inspection/replay from an attempted new durable write.
for(const mode of ['delete','wal'])test('read-only delivery does not commit new claims or receipts ('+mode+')',()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-readonly-delivery-'));
 const path=join(dir,'fixture.sqlite');
 const event={id:'first',tenant:'t1',kind:'move',revision:1};
 const second={id:'second',tenant:'t2',kind:'move',revision:2};
 const digest='a'.repeat(64),consumer='worker';
 let writer,reader,calls=0;
 const verify=()=>{calls++;return true};
 const state=db=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const readonly=err=>err.code==='ERR_SQLITE_ERROR'&&(err.errcode&255)===8;
 const check=fn=>{
  const before=state(writer);
  try{fn()}finally{
   assert.equal(reader.isTransaction,false);
   assert.deepEqual(state(reader),before);
   assert.deepEqual(state(writer),before);
  }
 };
 try{
  writer=new DatabaseSync(path);
  assert.equal(writer.prepare('PRAGMA journal_mode='+mode).get().journal_mode,mode);
  writer.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
  writer.exec(deliverySql);
  writer.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  reader=new DatabaseSync(path,{readOnly:true});
  check(()=>assert.throws(()=>reserveDelivery(reader,verify,event,consumer),readonly));
  assert.equal(calls,0);
  assert.deepEqual(reserveDelivery(writer,verify,event,consumer),{ok:true,state:'reserved'});
  assert.deepEqual(reserveDelivery(writer,verify,second,consumer),{ok:true,state:'reserved'});
  check(()=>assert.throws(()=>finishDelivery(reader,verify,event,consumer,digest),readonly));
  assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:false});
  check(()=>assert.throws(()=>finishDelivery(reader,verify,second,consumer,digest),readonly));
  // Explicit query-only policy is stricter than the read-only open flag.
  reader.exec('PRAGMA query_only=ON');
  const beforeCalls=calls;
  check(()=>assert.throws(()=>finishDelivery(reader,verify,event,consumer,digest),readonly));
  assert.equal(calls,beforeCalls);
  reader.close();reader=undefined;
  assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:true});
  assert.deepEqual(finishDelivery(writer,verify,second,consumer,digest),{ok:true,replayed:false});
  const final=state(writer);
  writer.close();writer=undefined;
  reader=new DatabaseSync(path,{readOnly:true});
  assert.deepEqual(state(reader),final);
 }finally{
  try{reader?.close()}finally{try{writer?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
 }
});

for(const phase of ['reserve','finish'])for(const otherClaim of [false,true])test(`rollback-journal reader blocks ${phase} commit without leaking state (other claim=${otherClaim})`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-delivery-reader-'));
 const event={id:'first',tenant:'t1',kind:'move',revision:1},consumer='worker',digest='a'.repeat(64);
 const other={id:'second',tenant:'t2',kind:'move',revision:2};
 let writer,reader,calls=0;
 const verify=()=>{calls++;return true};
 try{
  writer=new DatabaseSync(join(dir,'fixture.sqlite'));
  assert.equal(writer.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
  writer.exec('PRAGMA busy_timeout=0; CREATE TABLE outbox (id TEXT PRIMARY KEY,tenant TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL UNIQUE,delivered INTEGER NOT NULL DEFAULT 0)');
  writer.exec(deliverySql);
  writer.exec("INSERT INTO outbox VALUES ('first','t1','move',1,0),('second','t2','move',2,0)");
  if(otherClaim)assert.deepEqual(reserveDelivery(writer,verify,other,'other-worker'),{ok:true,state:'reserved'});
  if(phase==='finish')assert.deepEqual(reserveDelivery(writer,verify,event,consumer),{ok:true,state:'reserved'});
  reader=new DatabaseSync(join(dir,'fixture.sqlite'),{readOnly:true});
  const snapshot=db=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
  reader.exec('BEGIN');const before=snapshot(reader);
  const attempt=()=>phase==='reserve'?reserveDelivery(writer,verify,event,consumer):finishDelivery(writer,verify,event,consumer,digest);
  for(let retry=1;retry<=3;retry++){
   assert.throws(attempt,e=>e.code==='ERR_SQLITE_ERROR'&&e.errcode===5);
   assert.equal(calls,phase==='finish'?retry:0);
   assert.equal(writer.isTransaction,false);
   assert.deepEqual(snapshot(writer),before);
   assert.deepEqual(snapshot(reader),before);
  }
  reader.exec('ROLLBACK');
  assert.deepEqual(attempt(),phase==='reserve'?{ok:true,state:'reserved'}:{ok:true,replayed:false});
  assert.deepEqual(snapshot(reader),snapshot(writer));
  if(phase==='reserve')assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:false});
  assert.deepEqual(finishDelivery(writer,verify,event,consumer,digest),{ok:true,replayed:true});
  const after=snapshot(reader);
  assert.deepEqual(after[0][1],before[0][1]);
  assert.equal(after[0][0].delivered,1);assert.equal(after[1][0].receipt_digest,digest);
  assert.deepEqual(after[1].filter(row=>row.id==='second'),before[1].filter(row=>row.id==='second'));
  if(otherClaim){
   assert.deepEqual(finishDelivery(writer,verify,other,'other-worker','b'.repeat(64)),{ok:true,replayed:false});
   assert.deepEqual(finishDelivery(writer,verify,other,'other-worker','b'.repeat(64)),{ok:true,replayed:true});
   const final=snapshot(reader);
   assert.deepEqual(final[0][0],after[0][0]);assert.deepEqual(final[1][0],after[1][0]);
   assert.equal(final[0][1].delivered,1);assert.equal(final[1][1].receipt_digest,'b'.repeat(64));
  }
 }finally{try{reader?.close()}finally{try{writer?.close()}finally{rmSync(dir,{recursive:true,force:true})}}}
});
