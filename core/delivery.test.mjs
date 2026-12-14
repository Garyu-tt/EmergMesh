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

test('receipt replay verifies attempted digest before revealing match or conflict',t=>{
 const db=fixture(t),consumer='worker',other='b'.repeat(64);
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 const before=snapshot();
 for(const attempted of [digest,other])for(const verified of [false,true]){
  let calls=0;
  const result=finishDelivery(db,e=>{
   calls++;
   assert.deepEqual(e,{...event,consumer,digest:attempted});
   assert.equal(Object.isFrozen(e),true);
   return verified;
  },event,consumer,attempted);
  assert.deepEqual(result,!verified?{ok:false,reason:'unverified'}:attempted===digest?{ok:true,replayed:true}:{ok:false,reason:'receipt_conflict'});
  assert.equal(calls,1);
  assert.deepEqual(snapshot(),before);
  assert.equal(db.isTransaction,false);
 }
});

test('nonboolean replay verification cannot disclose receipt digest match',async t=>{
 const db=fixture(t),consumer='worker',other='b'.repeat(64);
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
 const before=snapshot();
 let reads=0;
 const invalid=[()=>1,()=> 'true',()=>new Boolean(true),()=>({get then(){reads++;throw Error('unexpected then access')}}),()=>Promise.resolve(true),()=>Promise.reject(Error('synthetic rejection'))];
 for(const attempted of [digest,other])for(const make of invalid){
  let calls=0;
  assert.deepEqual(finishDelivery(db,e=>{
   calls++;assert.deepEqual(e,{...event,consumer,digest:attempted});assert.equal(Object.isFrozen(e),true);return make();
  },event,consumer,attempted),{ok:false,reason:'unverified'});
  assert.equal(calls,1);assert.deepEqual(snapshot(),before);assert.equal(db.isTransaction,false);
 }
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(reads,0);
 assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
 assert.deepEqual(finishDelivery(db,verify,event,consumer,other),{ok:false,reason:'receipt_conflict'});
 assert.deepEqual(snapshot(),before);assert.equal(db.isTransaction,false);
});

test('canonically equivalent Unicode identities remain distinct throughout delivery',t=>{
 const db=fixture(t);
 const composed='\u00e9',decomposed='e\u0301';
 const first={id:'id-'+composed,tenant:'tenant-'+composed,kind:'kind-'+composed,revision:3};
 const second={id:'id-'+decomposed,tenant:'tenant-'+decomposed,kind:'kind-'+decomposed,revision:4};
 const owner='worker-'+composed,other='worker-'+decomposed;
 for(const e of [first,second])db.prepare('INSERT INTO outbox VALUES (?,?,?,?,0)').run(e.id,e.tenant,e.kind,e.revision);
 const noVerify=()=>{throw Error('unexpected verifier')};
 const mismatches=['id','tenant','kind'].map(k=>({...first,[k]:second[k]}));
 const snapshot=()=>db.prepare('SELECT o.id,o.delivered,c.consumer,c.receipt_digest FROM outbox o LEFT JOIN delivery_receipts c ON c.id=o.id ORDER BY o.revision').all();
 const initial=snapshot();
 for(const e of mismatches)assert.deepEqual(reserveDelivery(db,noVerify,e,owner),rejected);
 assert.deepEqual(snapshot(),initial);
 assert.deepEqual(reserveDelivery(db,verify,first,owner),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,second,other),{ok:true,state:'reserved'});
 let calls=0;
 const check=e=>{calls++;assert.deepEqual(e,{...first,consumer:owner,digest});return true};
 for(const phase of [false,true]){
  const before=snapshot();
  for(const e of mismatches)assert.deepEqual(finishDelivery(db,noVerify,e,owner,digest),rejected);
  assert.deepEqual(finishDelivery(db,noVerify,first,other,digest),rejected);
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(finishDelivery(db,check,first,owner,digest),{ok:true,replayed:phase});
 }
 assert.equal(calls,2);
 assert.deepEqual(snapshot().slice(2).map(r=>[r.id,r.delivered,r.consumer,r.receipt_digest]),[[first.id,1,owner,digest],[second.id,0,other,null]]);
 assert.deepEqual(finishDelivery(db,verify,second,other,digest),{ok:true,replayed:false});
});

test('delivery revision must be an exact positive safe integer, including at the upper boundary',t=>{
 const db=fixture(t),max=Number.MAX_SAFE_INTEGER;
 const boundary={...event,revision:max};
 db.prepare('UPDATE outbox SET revision=? WHERE id=?').run(max,event.id);
 const malformed=[undefined,null,false,true,'1',String(max),1n,-1,-0,0,1.5,NaN,Infinity,-Infinity,max+1];
 const noSQL=new Proxy({}, {get(){throw Error('unexpected SQL access')}});
 const noVerify=()=>{throw Error('unexpected verifier')};
 const snapshot=()=>[db.prepare('SELECT * FROM outbox ORDER BY id').all(),db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all()];
 const empty=snapshot();
 for(const revision of malformed){
  const input={...boundary,revision};
  assert.deepEqual(reserveDelivery(noSQL,noVerify,input,'worker'),rejected);
  assert.deepEqual(finishDelivery(noSQL,noVerify,input,'worker',digest),rejected);
  assert.deepEqual(reserveDelivery(db,noVerify,input,'worker'),rejected);
 }
 assert.deepEqual(snapshot(),empty);
 assert.deepEqual(reserveDelivery(db,noVerify,boundary,'worker'),{ok:true,state:'reserved'});
 const reserved=snapshot();
 for(const revision of [...malformed,max-1]){
  assert.deepEqual(finishDelivery(db,noVerify,{...boundary,revision},'worker',digest),rejected);
  assert.deepEqual(snapshot(),reserved);
 }
 let calls=0;
 const check=e=>{calls++;assert.deepEqual(e,{...boundary,consumer:'worker',digest});return true};
 assert.deepEqual(finishDelivery(db,check,boundary,'worker',digest),{ok:true,replayed:false});
 const completed=snapshot();
 for(const revision of [...malformed,max-1]){
  assert.deepEqual(finishDelivery(db,noVerify,{...boundary,revision},'worker',digest),rejected);
  assert.deepEqual(snapshot(),completed);
 }
 assert.deepEqual(finishDelivery(db,check,boundary,'worker',digest),{ok:true,replayed:true});
 assert.equal(calls,2);
});
