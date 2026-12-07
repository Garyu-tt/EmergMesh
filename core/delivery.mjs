import {isPromise,isProxy} from 'node:util/types';
// Internal control-plane authority. No transport or adapter is invoked here.
export const deliverySql=`CREATE TABLE delivery_receipts (id TEXT NOT NULL PRIMARY KEY REFERENCES outbox(id), consumer TEXT NOT NULL, receipt_digest TEXT CHECK(receipt_digest IS NULL OR (length(receipt_digest)=64 AND receipt_digest NOT GLOB '*[^0-9a-f]*')))`;
// SQLite TEXT identities must round-trip through the Node binding: NUL can
// truncate reads, and lone UTF-16 surrogates are replaced during UTF-8 encoding.
export const isStoredIdentity=x=>typeof x==='string'&&x.length>0&&!x.includes('\0')&&x.isWellFormed();
// Shared by the journal producer and the delivery consumer.
export const isDeliveryId=x=>isStoredIdentity(x)&&x.length<=128;
const rejected=(reason='rejected')=>({ok:false,reason});
// Accept SQLite's null-prototype rows and ordinary data records only. Never
// read accessor properties or reflect on proxies supplied by the caller.
function decodeEvent(input){
 if(!input||typeof input!=='object'||isProxy(input))return null;
 const proto=Object.getPrototypeOf(input);
 if(proto!==null&&proto!==Object.prototype)return null;
 const keys=Reflect.ownKeys(input);
 const expected=['id','tenant','kind','revision'];
 if(keys.length!==expected.length||!expected.every(k=>keys.includes(k)))return null;
 const e=Object.create(null);
 for(const k of expected){
  const d=Object.getOwnPropertyDescriptor(input,k);
  if(!d||!d.enumerable||!Object.hasOwn(d,'value'))return null;
  e[k]=d.value;
 }
 return isDeliveryId(e.id)&&isDeliveryId(e.tenant)&&isDeliveryId(e.kind)&&Number.isSafeInteger(e.revision)&&e.revision>0?e:null;
}
function eventRow(db,e){
 return db.prepare('SELECT id,tenant,kind,revision,delivered FROM outbox WHERE id=? AND tenant=? AND kind=? AND revision=?')
  .get(e.id,e.tenant,e.kind,e.revision);
}
function write(db,fn){
 db.exec('BEGIN IMMEDIATE');
 try{const result=fn();db.exec('COMMIT');return result}
 catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
}
export function reserveDelivery(db,verify,event,consumer){
 if(typeof verify!=='function'||!isDeliveryId(consumer))return rejected();
 const snapshot=decodeEvent(event);
 if(!snapshot)return rejected();
 return write(db,()=>{
  const e=eventRow(db,snapshot);
  if(!e)return rejected();
  // A pre-existing claim is only a successful state when both durable halves agree.
  const existing=db.prepare("SELECT consumer,receipt_digest,typeof(consumer)='text' AND instr(consumer,char(0))=0 AS consumer_exact,typeof(receipt_digest)='text' AND instr(receipt_digest,char(0))=0 AS digest_exact FROM delivery_receipts WHERE id=?").get(e.id);
  if(e.delivered!==0&&e.delivered!==1)throw Error('outbox_receipt_invariant');
  if(existing&&(!existing.consumer_exact||!isDeliveryId(existing.consumer)))throw Error('outbox_receipt_invariant');
  if(e.delivered===1){
   if(!existing?.digest_exact||!/^[a-f0-9]{64}$/.test(existing.receipt_digest))throw Error('outbox_receipt_invariant');
   return {ok:true,state:'delivered'};
  }
  if(existing){
   if(existing.receipt_digest!==null)throw Error('outbox_receipt_invariant');
   return {ok:true,state:'reconcile'};
  }
  if(db.prepare('INSERT INTO delivery_receipts (id,consumer) VALUES (?,?)').run(e.id,consumer).changes!==1)
   throw Error('outbox_receipt_invariant');
  const stored=eventRow(db,snapshot);
  const claim=db.prepare('SELECT 1 AS ok FROM delivery_receipts WHERE id=? AND consumer=? AND receipt_digest IS NULL').get(e.id,consumer);
  if(stored?.delivered!==0||!claim)throw Error('outbox_receipt_invariant');
  return {ok:true,state:'reserved'};
 });
}
export function finishDelivery(db,verify,event,consumer,digest){
 if(typeof verify!=='function'||!isDeliveryId(consumer)||typeof digest!=='string'||digest.length!==64||!/^[a-f0-9]{64}$/.test(digest))
  return rejected();
 const snapshot=decodeEvent(event);
 if(!snapshot)return rejected();
 return write(db,()=>{
  const e=eventRow(db,snapshot);
  if(!e)return rejected();
  // Match durable identities in SQLite, not NUL-truncated JS TEXT reads.
  const c=db.prepare('SELECT receipt_digest, receipt_digest=? AS matches FROM delivery_receipts WHERE id=? AND consumer=?').get(digest,e.id,consumer);
  if(!c)return rejected();
  const evidence=Object.freeze({id:e.id,tenant:e.tenant,kind:e.kind,revision:e.revision,consumer,digest});
  const verified=verify(evidence);
  if(isPromise(verified))Promise.prototype.then.call(verified,undefined,()=>{});
  if(verified!==true)return rejected('unverified');
  if(e.delivered===1)return c.matches===1?{ok:true,replayed:true}:rejected('receipt_conflict');
  if(c.receipt_digest!==null)throw Error('outbox_receipt_invariant');
  if(db.prepare('UPDATE delivery_receipts SET receipt_digest=? WHERE id=? AND receipt_digest IS NULL').run(digest,e.id).changes!==1)
   throw Error('outbox_receipt_invariant');
  if(db.prepare('UPDATE outbox SET delivered=1 WHERE id=? AND delivered=0').run(e.id).changes!==1)
   throw Error('outbox_receipt_invariant');
  // Check both persisted halves after the last write, not just row counts.
  const stored=eventRow(db,snapshot);
  const receipt=db.prepare('SELECT 1 AS ok FROM delivery_receipts WHERE id=? AND consumer=? AND receipt_digest=?').get(e.id,consumer,digest);
  if(stored?.delivered!==1||!receipt)throw Error('outbox_receipt_invariant');
  return {ok:true,replayed:false};
 });
}
