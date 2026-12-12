import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

const event={id:'receipt-crash',tenant:'tenant',kind:'move',revision:1};
const consumer='worker',digest='a'.repeat(64),verify=()=>true;
const marker='crash-phase:receipt-verifier';
if(process.argv[2]==='crash-verifier'){
 const db=new DatabaseSync(process.argv[3]);
 finishDelivery(db,evidence=>{
  assert.deepEqual(evidence,{...event,consumer,digest});
  writeSync(1,marker+'\n');
  process.kill(process.pid,'SIGKILL');
  throw Error('kill returned');
 },event,consumer,digest);
 throw Error('verifier was skipped');
}else{
 for(const mode of ['DELETE','WAL'])for(const completed of [false,true]){
  test(`verifier process death preserves ${mode} ${completed?'completed':'pending'} receipt`,()=>{
   const dir=mkdtempSync(join(tmpdir(),'receipt-verifier-crash-'));
   const path=join(dir,'control.sqlite');
   let db;
   try{
    db=new DatabaseSync(path);
    assert.equal(db.prepare(`PRAGMA journal_mode=${mode}`).get().journal_mode,mode.toLowerCase());
    db.exec('CREATE TABLE outbox(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,delivered INTEGER NOT NULL DEFAULT 0);'+deliverySql);
    db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);
    assert.deepEqual(reserveDelivery(db,verify,event,consumer),{ok:true,state:'reserved'});
    if(completed)assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:false});
    const snapshot=()=>[db.prepare('SELECT * FROM outbox').all(),db.prepare('SELECT * FROM delivery_receipts').all()];
    const before=snapshot();
    const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'crash-verifier',path],{timeout:10000});
    assert.ifError(child.error);
    assert.equal(String(child.stdout).trim(),marker,String(child.stderr));
    if(process.platform==='win32'){
     assert.equal(child.signal,null);assert.equal(child.status,1);
    }else{
     assert.equal(child.signal,'SIGKILL');assert.equal(child.status,null);
    }
    assert.deepEqual(snapshot(),before);
    db.close();db=new DatabaseSync(path);
    assert.deepEqual(snapshot(),before);
    assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:completed});
    assert.deepEqual(finishDelivery(db,verify,event,consumer,digest),{ok:true,replayed:true});
    assert.equal(db.prepare('SELECT delivered FROM outbox').get().delivered,1);
    assert.deepEqual({...db.prepare('SELECT consumer,receipt_digest FROM delivery_receipts').get()},{consumer,receipt_digest:digest});
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   }finally{try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
  });
 }
}
