import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {ControlStore} from './store.mjs';

const actor={id:'race-admin',tenant:'race-tenant',allowed:true};
const handlers={
 initial:{workspaces:{w:{tenant:'race-tenant',owner:'n1',epoch:1,active:true}}},
 authorize:(s,r,state)=>s.allowed===true&&state.workspaces[r.args?.workspace]?.tenant===s.tenant,
 transition:(state,kind,args)=>{
  const w=state.workspaces[args.workspace];
  if(!w?.active||w.epoch!==args.epoch)return {ok:false};
  if(kind==='move'){w.owner=args.target;w.epoch++;return {ok:true,owner:w.owner,epoch:w.epoch};}
  if(kind==='freeze'){w.active=false;return {ok:true};}
  return {ok:false};
 }
};
const req=(id,kind='move',target='n2')=>({id,kind,expectedRevision:0,args:{workspace:'w',epoch:1,target,fenced:true}});
const here=fileURLToPath(import.meta.url);

function startChild(path,caseId,request){
 const child=fork(here,['race-child',path,caseId,JSON.stringify(request)],{stdio:['ignore','pipe','pipe','ipc'],execArgv:[]});
 const waitFor=type=>new Promise((resolve,reject)=>{
  const deadline=setTimeout(()=>reject(new Error('child_timeout:'+caseId+':'+type)),10000);
  const check=message=>{
   if(message?.type!==type)return;
   clearTimeout(deadline);child.off('message',check);resolve(message);
  };
  child.on('message',check);
 });
 return {child,ready:waitFor('ready'),result:waitFor('result')};
}

function counts(path){
 const db=new DatabaseSync(path);
 try{
  return {
   revision:db.prepare('SELECT revision FROM control_state WHERE id=1').get().revision,
   operations:db.prepare('SELECT count(*) AS n FROM operations').get().n,
   outbox:db.prepare('SELECT count(*) AS n FROM outbox').get().n
  };
 }finally{db.close()}
}

if(process.argv[2]==='race-child'){
 const path=process.argv[3],caseId=process.argv[4],serialized=process.argv[5];
 const store=new ControlStore(path,handlers);
 process.send({type:'ready',caseId,pid:process.pid});
 process.on('message',message=>{
  if(message?.type!=='release'||message.caseId!==caseId)return;
  let payload;
  try{payload={outcome:store.execute(actor,JSON.parse(serialized))};}
  catch(error){payload={error:String(error)};}
  finally{store.close();}
  process.send({type:'result',caseId,pid:process.pid,...payload},()=>process.disconnect());
 });
}else{
 async function race(requests){
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-process-race-'));
  const path=join(dir,'control.sqlite');
  const setup=new ControlStore(path,handlers);setup.close();
  const children=requests.map((request,index)=>startChild(path,String(index),request));
  try{
   await Promise.all(children.map(entry=>entry.ready));
   for(let index=0;index<children.length;index++)
    children[index].child.send({type:'release',caseId:String(index)});
   const results=await Promise.all(children.map(entry=>entry.result));
   for(const result of results)assert.equal(result.error,undefined,result.error);
   return {results,final:counts(path)};
  }finally{
   for(const entry of children)
    if(entry.child.exitCode===null)entry.child.kill();
   rmSync(dir,{recursive:true,force:true});
  }
 }
 test('separate processes serialize distinct commands at one expected revision',async()=>{
  const result=await race([req('move-a','move','n2'),req('freeze-b','freeze','n1')]);
  const successes=result.results.filter(x=>x.outcome.ok===true);
  const conflicts=result.results.filter(x=>x.outcome.reason==='revision_conflict');
  assert.equal(successes.length,1);
  assert.equal(conflicts.length,1);
  assert.deepEqual(result.final,{revision:1,operations:1,outbox:1});
 });
 test('separate processes replay one command identity without duplicate durable records',async()=>{
  const result=await race([req('same-command'),req('same-command')]);
  assert.equal(result.results.filter(x=>x.outcome.ok===true&&!x.outcome.replayed).length,1);
  assert.equal(result.results.filter(x=>x.outcome.ok===true&&x.outcome.replayed===true).length,1);
  assert.deepEqual(result.final,{revision:1,operations:1,outbox:1});
 });
 test('separate processes reject one command identity with different payloads',async()=>{
  const result=await race([req('conflicting-command','move','node-a'),
                           req('conflicting-command','move','node-b')]);
  assert.equal(result.results.filter(x=>x.outcome.ok===true&&!x.outcome.replayed).length,1);
  assert.equal(result.results.filter(x=>x.outcome.reason==='id_conflict').length,1);
  assert.deepEqual(result.final,{revision:1,operations:1,outbox:1});
 });
}
