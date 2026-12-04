import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ControlStore} from './store.mjs';
import {runOutboxBatch} from './outbox-runner.mjs';
const handlers={initial:{n:0},authorize:s=>s.tenant==='lab',transition:s=>({ok:true,n:++s.n})};
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-outbox-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return {source:join(dir,'source.db'),receiver:join(dir,'receiver.db')};
}
function add(store,id){
 const expectedRevision=store.snapshot().revision;
 assert.equal(store.execute({id:'fixture-actor',tenant:'lab'},{id,expectedRevision,kind:'synthetic',args:{}}).ok,true);
}
function receiver(path){
 const db=new DatabaseSync(path);
 db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY,tenant TEXT,kind TEXT,revision INTEGER)');
 return {db,
  reconcile(event){
   const row=db.prepare('SELECT * FROM effects WHERE id=?').get(event.id);
   return row?{...row,status:'applied'}:{...event,status:'not_applied'};
  },
  apply(event){db.prepare('INSERT INTO effects VALUES(?,?,?,?)').run(event.id,event.tenant,event.kind,event.revision);}
 };
}
test('lost reply after durable receiver commit is reconciled after reopening both stores',t=>{
 const p=setup(t);
 let source=new ControlStore(p.source,handlers), dest=receiver(p.receiver);
 try{
  add(source,'first');
  const r=runOutboxBatch(source,{reconcile:dest.reconcile,apply:event=>{dest.apply(event);throw Error('synthetic lost reply')}});
  assert.deepEqual(r,{status:'blocked',reason:'unknown',delivered:0});
  assert.equal(dest.db.prepare('SELECT count(*) n FROM effects').get().n,1);
  assert.equal(source.pending().length,1);
 }finally{try{dest.db.close()}finally{source.close()}}
 source=new ControlStore(p.source,handlers);dest=receiver(p.receiver);
 try{
  let attempts=0;
  const r=runOutboxBatch(source,{reconcile:dest.reconcile,apply:()=>{attempts++}});
  assert.deepEqual(r,{status:'complete',delivered:1});
  assert.equal(attempts,0);
  assert.equal(dest.db.prepare('SELECT count(*) n FROM effects').get().n,1);
  assert.equal(source.pending().length,0);
 }finally{try{dest.db.close()}finally{source.close()}}
});
test('unknown and mismatched evidence stalls the oldest entry without sending later entries',t=>{
 const p=setup(t);
 const source=new ControlStore(p.source,handlers);
 try{
  add(source,'one'); add(source,'two');
  let called=0,looked=[];
  const apply=()=>{called++};
  const r=runOutboxBatch(source,{apply,reconcile:event=>{
   looked.push(event.id);return {...event,tenant:'foreign',status:'not_applied'};
  }});
  assert.deepEqual(r,{status:'blocked',reason:'unknown',delivered:0});
  assert.equal(called,0);assert.deepEqual(looked,['one']);
  assert.equal(source.pending().length,2);
 }finally{source.close()}
});
test('apply without durable proof is not acknowledged',t=>{
 const p=setup(t);const source=new ControlStore(p.source,handlers);
 try{
  add(source,'only');let calls=0;
  const r=runOutboxBatch(source,{reconcile:e=>({...e,status:'not_applied'}),apply:()=>{calls++}});
  assert.deepEqual(r,{status:'blocked',reason:'unknown',delivered:0});
  assert.equal(calls,1);assert.equal(source.pending().length,1);
 }finally{source.close()}
});
test('batches obey the SQL bound and preserve delivery order',t=>{
 const p=setup(t);const source=new ControlStore(p.source,handlers),dest=receiver(p.receiver);
 try{
  add(source,'one');add(source,'two');add(source,'three');
  assert.throws(()=>runOutboxBatch(source,{...dest,limit:33}),/invalid_outbox_batch_limit/);
  assert.equal(source.pending().length,3);
  assert.deepEqual(runOutboxBatch(source,{...dest,limit:2}),{status:'complete',delivered:2});
  assert.deepEqual(source.pending().map(e=>e.id),['three']);
  assert.deepEqual(runOutboxBatch(source,{...dest,limit:2}),{status:'complete',delivered:1});
  assert.deepEqual(dest.db.prepare('SELECT id FROM effects ORDER BY revision').all().map(r=>r.id),['one','two','three']);
 }finally{try{dest.db.close()}finally{source.close()}}
});
