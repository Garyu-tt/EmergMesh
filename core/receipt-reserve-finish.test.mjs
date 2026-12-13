import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {deliverySql,reserveDelivery,finishDelivery} from './delivery.mjs';

const event={id:'move',tenant:'t1',kind:'move',revision:1};
const digest='a'.repeat(64);
const verify=e=>e.digest===digest;
function open(path){
 const db=new DatabaseSync(path);
 db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
 return db;
}
if(process.argv[2]==='worker'){
 const db=open(process.argv[3]);
 const [mode,consumer]=process.argv.slice(4);
 process.once('message',message=>{
  try{
   assert.equal(message,'go');
   const result=mode==='finish'?finishDelivery(db,verify,event,consumer,digest):reserveDelivery(db,verify,event,consumer);
   process.send(result,()=>process.disconnect());
  }finally{db.close()}
 });
 process.send('ready');
}else{
 for(const consumer of ['owner','other'])test('reservation racing completion: '+consumer,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'receipt-reserve-finish-'));
  const path=join(dir,'control.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=open(path);
  try{
   db.exec('PRAGMA journal_mode=WAL; CREATE TABLE outbox(id TEXT PRIMARY KEY,tenant TEXT,kind TEXT,revision INTEGER,delivered INTEGER); '+deliverySql);
   db.prepare('INSERT INTO outbox VALUES (?,?,?,?,0)').run(event.id,event.tenant,event.kind,event.revision);
   assert.deepEqual(reserveDelivery(db,verify,event,'owner'),{ok:true,state:'reserved'});
  }finally{db.close()}
  const children=[],ready=new Set();
  const jobs=[['finish','owner'],['reserve',consumer]].map(([mode,who],i)=>new Promise((resolve,reject)=>{
   const child=fork(fileURLToPath(import.meta.url),['worker',path,mode,who],{stdio:['ignore','ignore','inherit','ipc']});
   children.push(child);
   let result,error;
   const timer=setTimeout(()=>{error=Error('worker timeout');child.kill()},10000);
   child.on('message',message=>{
    if(message==='ready'){
     ready.add(i);
     if(ready.size===2)for(const c of children)c.send('go',e=>{if(e){error=e;for(const p of children)p.kill()}});
    }else result=message;
   });
   child.on('error',e=>{error=e;for(const p of children)p.kill()});
   child.on('close',(code,signal)=>{
    clearTimeout(timer);
    if(error||code!==0||signal||!result){for(const p of children)p.kill();reject(error||Error('worker failed'))}
    else resolve(result);
   });
  }));
  const settled=await Promise.allSettled(jobs);
  for(const job of settled)if(job.status==='rejected')throw job.reason;
  const [finished,reserved]=settled.map(x=>x.value);
  assert.deepEqual(finished,{ok:true,replayed:false});
  assert.ok(reserved.ok===true&&['reconcile','delivered'].includes(reserved.state));
  const restored=open(path);
  try{
   const claims=()=>restored.prepare('SELECT id,consumer,receipt_digest FROM delivery_receipts').all().map(r=>[r.id,r.consumer,r.receipt_digest]);
   const rows=()=>restored.prepare('SELECT id,tenant,kind,revision,delivered FROM outbox').all().map(r=>[r.id,r.tenant,r.kind,r.revision,r.delivered]);
   assert.deepEqual(claims(),[[event.id,'owner',digest]]);
   assert.deepEqual(rows(),[[event.id,event.tenant,event.kind,event.revision,1]]);
   assert.deepEqual(reserveDelivery(restored,verify,event,consumer),{ok:true,state:'delivered'});
   assert.deepEqual(finishDelivery(restored,verify,event,'other',digest),{ok:false,reason:'rejected'});
   assert.deepEqual(finishDelivery(restored,verify,event,'owner',digest),{ok:true,replayed:true});
   assert.deepEqual(claims(),[[event.id,'owner',digest]]);
   assert.deepEqual(rows(),[[event.id,event.tenant,event.kind,event.revision,1]]);
  }finally{restored.close()}
 });
}
