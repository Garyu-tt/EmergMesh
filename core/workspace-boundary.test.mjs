import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openWorkspaceBoundary} from './workspace-boundary.mjs';

const east=Symbol(), west=Symbol(), readOnly=Symbol(), unscoped=Symbol(), operator=Symbol();
const initial={workspaces:{
 'desk-a':{tenant:'east',version:0,active:true,internal:'not projected'},
 'desk-b':{tenant:'west',version:0,active:true,internal:'not projected'}
}};
const identity = (id,tenant,capabilities,workspaces)=>({id,tenant,capabilities,workspaces});
function verifyIdentity(context){
 const full=['workspace.read','workspace.freeze'];
 return new Map([
  [east,identity('actor','east',full,['desk-a','desk-b'])],
  [west,identity('actor','west',full,['desk-b'])],
  [operator,identity('other','east',full,['desk-a'])],
  [readOnly,identity('actor','east',['workspace.read'],['desk-a'])],
  [unscoped,identity('operator','east',full,[])]
 ]).get(context);
}
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-boundary-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return join(dir,'control.sqlite');
}
const open=(path, options={})=>openWorkspaceBoundary(path,{initial,verifyIdentity,...options});
const read=(workspace='desk-a')=>JSON.stringify({version:1,action:'read',workspace});
const command=(workspace='desk-a',operation='request-1',expectedVersion=0)=>
 JSON.stringify({version:1,action:'freeze',workspace,operation,expectedVersion});

test('only a verified context plus matching tenant, capability and workspace receives a scoped result',t=>{
 const b=open(fixture(t));
 try{
  assert.deepEqual(b.dispatch(east,read()),{ok:true,workspace:'desk-a',active:true,version:0});
  assert.deepEqual(b.dispatch(west,read('desk-b')),{ok:true,workspace:'desk-b',active:true,version:0});
  for(const [context,input] of [[east,read('desk-b')],[east,read('missing')],[west,read()],
   [unscoped,read()],[readOnly,command()],[{id:'actor',tenant:'east'},read()]]){
   assert.deepEqual(b.dispatch(context,input),{ok:false,reason:'denied'});
  }
 }finally{b.close()}
});
test('strict bounded v1 admission, no identity or executable data in the request',t=>{
 const b=open(fixture(t));
 try{
  for(const text of ['{',' '.repeat(1025),{},'null','[]',
   JSON.stringify({version:2,action:'read',workspace:'desk-a'}),
   JSON.stringify({version:1,action:'read',workspace:'desk-a',tenant:'east'}),
   JSON.stringify({version:1,action:'freeze',workspace:'desk-a',operation:'x',expectedVersion:-1}),
   JSON.stringify({version:1,action:'delete',workspace:'desk-a'})]){
   assert.deepEqual(b.dispatch(east,text),{ok:false,reason:'invalid_request'});
  }
  assert.equal(b.dispatch(east,read()).active,true);
 }finally{b.close()}
});
test('persist scoped freeze and replay exactly once after reopening/capability change',t=>{
 const path=fixture(t);const one=open(path);
 try{
  assert.deepEqual(one.dispatch(east,command()),{ok:true,workspace:'desk-a',active:false,version:1,replayed:false});
 }finally{one.close()}
 const two=open(path);
 try{
  assert.equal(two.dispatch(east,command()).replayed,true);
  assert.equal(two.dispatch(readOnly,command()).reason,'denied');
  assert.equal(two.dispatch(operator,command()).reason,'precondition');
  assert.equal(two.dispatch(east,command('desk-a','another')).reason,'precondition');
  assert.equal(two.dispatch(east,read()).version,1);
 }finally{two.close()}
});
test('a shared operation label across tenants is not shared authority or concurrency state',t=>{
 const b=open(fixture(t));
 try{
  assert.equal(b.dispatch(east,command()).version,1);
  assert.equal(b.dispatch(west,read('desk-b')).version,0);
  assert.equal(b.dispatch(west,command('desk-b')).version,1);
  assert.equal(b.dispatch(east,command('desk-a','request-1',1)).reason,'id_conflict');
  assert.equal(b.dispatch(east,command('desk-b')).reason,'denied');
 }finally{b.close()}
});
test('identity verifier is required and its failures never admit a command',t=>{
 const path=fixture(t);
 assert.throws(()=>openWorkspaceBoundary(path,{initial}),/trusted_identity_required/);
 const b=open(path,{verifyIdentity:()=>{throw Error('offline verifier unavailable')}});
 try{assert.deepEqual(b.dispatch(east,command()),{ok:false,reason:'denied'})}finally{b.close()}
});

test('workspace version precondition is enforced across two independent handles',t=>{
 const path=fixture(t); const first=open(path), second=open(path);
 try{
  assert.equal(first.dispatch(east,command('desk-a','invalid-version',1)).reason,'precondition');
  assert.equal(second.dispatch(east,read()).version,0);
  assert.equal(second.dispatch(east,command()).version,1);
  assert.equal(first.dispatch(east,command('desk-a','second-writer',0)).reason,'precondition');
  assert.equal(first.dispatch(east,command()).replayed,true);
 }finally{try{second.close()}finally{first.close()}}
});
