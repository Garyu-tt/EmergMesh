import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

test('canonical equivalents remain distinct delivery identities and owners',t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0)');
 db.exec(deliverySql);
 const nfc='caf\u00e9',nfd='cafe\u0301';
 assert.notEqual(nfc,nfd);
 assert.equal(nfd.normalize('NFC'),nfc);
 const a={id:nfc,tenant:nfc,kind:nfc,revision:1};
 const b={id:nfd,tenant:nfd,kind:nfd,revision:2};
 const insert=db.prepare('INSERT INTO outbox VALUES (?,?,?,?,0)');
 for(const e of [a,b])insert.run(e.id,e.tenant,e.kind,e.revision);
 const snapshot=()=>['outbox','delivery_receipts'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all());
 const verify=()=>true, digest='a'.repeat(64), otherDigest='b'.repeat(64);
 const rejected={ok:false,reason:'rejected'};
 let calls=0;
 const never=()=>{calls++;throw Error('unexpected verifier')};
 const empty=snapshot();
 for(const key of ['id','tenant','kind']){
  const wrong={...a,[key]:nfd};
  assert.deepEqual(reserveDelivery(db,never,wrong,nfc),rejected);
  assert.deepEqual(snapshot(),empty);
 }
 assert.deepEqual(reserveDelivery(db,verify,a,nfc),{ok:true,state:'reserved'});
 assert.deepEqual(reserveDelivery(db,verify,b,nfd),{ok:true,state:'reserved'});
 const pending=snapshot();
 for(const [event,owner] of [[a,nfd],[b,nfc],[{...a,id:nfd},nfc],[{...a,tenant:nfd},nfc],[{...a,kind:nfd},nfc]]){
  assert.deepEqual(finishDelivery(db,never,event,owner,digest),rejected);
  assert.deepEqual(snapshot(),pending);
 }
 assert.equal(calls,0);
 const complete=(event,consumer,digest,replayed)=>assert.deepEqual(finishDelivery(db,e=>{
  calls++;assert.deepEqual(e,{...event,consumer,digest});return true;
 },event,consumer,digest),{ok:true,replayed});
 complete(a,nfc,digest,false);
 assert.deepEqual(db.prepare('SELECT delivered FROM outbox WHERE id=?').get(b.id).delivered,0);
 assert.equal(db.prepare('SELECT receipt_digest FROM delivery_receipts WHERE id=?').get(b.id).receipt_digest,null);
 complete(b,nfd,otherDigest,false);
 const completed=snapshot();
 complete(a,nfc,digest,true);
 complete(b,nfd,otherDigest,true);
 assert.deepEqual(finishDelivery(db,never,a,nfd,digest),rejected);
 assert.deepEqual(finishDelivery(db,never,b,nfc,otherDigest),rejected);
 assert.equal(calls,4);
 assert.deepEqual(snapshot(),completed);
 db.exec('BEGIN IMMEDIATE; ROLLBACK');
});
